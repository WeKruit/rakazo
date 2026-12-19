import { createHash, randomUUID } from "node:crypto";
import type { Actor, RunTrigger } from "@rakazo/contracts";
import { RECRUITING_ROUND_MAX_PEOPLE } from "@rakazo/contracts";
import { roleRequestState, saveRecruitingCalibrationRound } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { recruiterScreenLanguage } from "../../recruiter-language.js";
import { persistMessageInTransaction } from "../../agent-session/run-projection.js";
import { recruitingRoundDelivery } from "../../turn-end-guard.js";

/**
 * Posts in the role's chat, as a list, the verified people of a request whose target is already met
 * and whom no list has shown yet. User decision 12-10 17:09 (card): people found after the target
 * are posted by the system itself, not at the role's discretion; the role only adds a line when its
 * notice wakes it (rounds AA–AD: the role kept such batches in Results "to avoid exceeding the
 * request"). Before the target the role posts each batch itself. The list goes through the same
 * round record, list text and message as the role's own calibration_round, in a run of the role's
 * conversation. Called after every save (search completion, quick search, language check) and as
 * the role's turn ends, so a batch saved while the role's run was queued is posted at its end.
 */
export async function postPeopleBeyondTarget(deps: PostDeps, scope: PostScope, wait = POST_RETRY_MS) {
  // One list holds at most RECRUITING_ROUND_MAX_PEOPLE people, so every person waiting is posted
  // now, list after list, before the caller wakes the role (prod Creatify 12-18: one list of 50 per
  // save left 117 counted people out of the chat after the search ended, and the role, reading
  // while the lists landed, said 83 were posted when 183 were). Each list re-reads the request, so
  // it stops when nobody is left or the room before the review is full. Returns how many were posted.
  let posted = 0;
  for (let list = 0; list < MAX_LISTS_PER_CALL; list += 1) {
    const people = await postWithRetry(deps, scope, wait);
    if (!people) break;
    posted += people;
  }
  return posted;
}

async function postWithRetry(deps: PostDeps, scope: PostScope, wait: number) {
  // A failed post never fails the save that called it. It is tried again at once: the role's run it
  // used can end between being read and the save (round AK 12-10: "Resource not found" on the last
  // save of a search, with no later save or turn end, left two verified people unposted).
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await postOnce(deps, scope);
    } catch (error) {
      if (attempt >= POST_ATTEMPTS) {
        getLogger().warn("recruiting.beyond_target.skipped", { threadId: scope.threadId, attempt, error: String(error) });
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

const POST_ATTEMPTS = 3;
/** A deadlock bound, not a cap on people: 40 lists of 50 is 2,000 people from one save. */
const MAX_LISTS_PER_CALL = 40;
const POST_RETRY_MS = 1_000;

type PostDeps = { prisma: PrismaClient; notify?: ThreadEvents["notify"] };
type PostScope = Pick<Actor, "userId" | "spaceId"> & { threadId: string; botId: string };

async function postOnce(deps: PostDeps, scope: PostScope): Promise<number> {
  const { prisma } = deps;
  const thread = await prisma.thread.findFirst({
    where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
    select: { activeRecruitingRoleId: true },
  });
  const roleId = thread?.activeRecruitingRoleId;
  if (!roleId) return 0;
  const [state, role] = await Promise.all([
    roleRequestState(prisma, scope, roleId),
    prisma.recruitingRole.findFirst({ where: { id: roleId }, select: { revision: true } }),
  ]);
  // The calibration_round gate's rule (listRoom): before the review of the first ten, only what fills
  // them is listed; the role's turn after the review posts the rest (it used to try, be refused and
  // log, or post all of them as the sample).
  if (
    !state?.requestId ||
    state.remaining !== 0 ||
    state.listRoomBeforeReview === 0 ||
    !state.qualifyingNotShownInChat.length ||
    !role
  )
    return 0;
  const input = {
    operation: "calibration_round" as const,
    expectedRoleRevision: role.revision,
    candidateKeys: state.qualifyingNotShownInChat
      .slice(0, state.listRoomBeforeReview ?? RECRUITING_ROUND_MAX_PEOPLE)
      .map((person) => person.candidateKey),
    requestId: state.requestId,
  };
  const actor = { spaceId: scope.spaceId, userId: scope.userId } as Actor;
  // The list is a message of the role's conversation, so it belongs to the role's run: the one
  // running now (a turn ending posts before it settles), the one paused on the recruiter's card, or
  // one opened for this post alone. Only one run per agent is active; a run that is queued leaves
  // this to its turn. A card can wait for hours, so its run posts too (round AZ backend 12-11: 35
  // people saved while the role's card waited reached the chat only after the answer).
  const active = await prisma.run.findFirst({
    where: {
      threadId: scope.threadId,
      botId: scope.botId,
      status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
    },
    select: { id: true, status: true, spaceId: true, threadId: true, botId: true },
  });
  if (active && !["running", "waiting_input", "waiting_takeover"].includes(active.status)) return 0;
  const run =
    active ??
    (await prisma.run
      .create({
        data: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botId,
          threadId: scope.threadId,
          status: "running",
          trigger: "recruiting_research" satisfies RunTrigger,
        },
        select: { id: true, status: true, spaceId: true, threadId: true, botId: true },
      })
      // The role's own run opened in between; its turn end posts them.
      .catch(() => null));
  if (!run) return 0;
  const own = !active;
  let eventSeq: number | undefined;
  let effectId: string | undefined;
  let posted = 0;
  try {
    const idempotencyKey = `recruiting-beyond-target:${run.id}:${createHash("sha256")
      .update(input.candidateKeys.join("\n"))
      .digest("hex")}`;
    // A post of the same people in the same run happens once: a completed or running one is left
    // alone, and a failed one is tried again under its own record (12-16: a refused post stayed
    // executing and every retry hit the unique key).
    const prior = await prisma.externalEffect.findUnique({
      where: { idempotencyKey },
      select: { id: true, status: true },
    });
    if (prior && prior.status !== "failed") return 0;
    const effect = prior
      ? await prisma.externalEffect.update({
          where: { id: prior.id },
          data: { status: "executing" },
          select: { id: true },
        })
      : await prisma.externalEffect.create({
          data: {
            id: randomUUID(),
            idempotencyKey,
            spaceId: scope.spaceId,
            runId: run.id,
            kind: "recruiting_research",
            status: "executing",
            request: input,
          },
          select: { id: true },
        });
    effectId = effect.id;
    const chinese =
      (await recruiterScreenLanguage(prisma, scope).catch(() => undefined)) === "zh";
    await saveRecruitingCalibrationRound(
      prisma,
      actor,
      { runId: run.id, effectId: effect.id, effectRequest: input },
      input,
      async (round) => ({
        text: (
          await recruitingRoundDelivery(prisma, {
            roleTitle: round.roleTitle,
            round: round.round,
            chinese,
            qualifications: round.qualifications,
            threadId: scope.threadId,
            spaceId: scope.spaceId,
            roleId: round.roleId,
            candidateKeys: round.candidateKeys,
          })
        ).text,
      }),
      async (tx, round, prepared) => {
        const posted = await persistMessageInTransaction(
          tx,
          run,
          "bot",
          [{ kind: "text", text: prepared.text, recruitingRoundList: { roundId: effect.id } }],
          undefined,
          `recruiting-round-list:${effect.id}`,
        );
        eventSeq = posted.eventSeq;
        return {
          shownToRecruiter: {
            messageId: posted.message.id,
            threadId: scope.threadId,
            roleId: round.roleId,
            listed: round.candidateKeys.length,
          },
        };
      },
    );
    getLogger().info("recruiting.beyond_target.posted", { roleId, people: input.candidateKeys.length });
    posted = input.candidateKeys.length;
  } catch (error) {
    // Another list took these people first, or the role changed: they stay in Results and the
    // next save tries again.
    getLogger().warn("recruiting.beyond_target.skipped", { roleId, error: String(error) });
    if (effectId)
      await prisma.externalEffect
        .update({ where: { id: effectId }, data: { status: "failed", result: { error: String(error) } } })
        .catch(() => undefined);
  } finally {
    if (own)
      await prisma.run.update({
        where: { id: run.id },
        data: { status: "completed", completedAt: new Date() },
      });
  }
  if (eventSeq !== undefined)
    await deps.notify?.(scope.threadId, eventSeq).catch(() => undefined);
  return posted;
}

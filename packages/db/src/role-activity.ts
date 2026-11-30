import type { Actor } from "@rakazo/contracts";
import type { ConversationWork } from "./background-work.js";
import { conversationWorkFor } from "./background-work.js";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { campaignSendReceipt } from "./mail-replies.js";
import { recruiterDecision, resultsMark } from "./recruiting-search-quality.js";

// What each role is doing and what changed in it, as counts read from its records (P9: no stage
// is derived, nothing reads words). The run facts and the role link read this one source, so
// the main chat, the role link and the role's own chat say the same thing (E16, E17).

type ActivityDb = Pick<
  PrismaClient,
  "$queryRaw" | "run" | "thread" | "externalEffect" | "sessionInput" | keyof ShownDb
>;

type ShownDb = Pick<PrismaClient, "recruitingCandidate" | "recruitingCalibrationRound">;

/**
 * P5's one count, for several roles at once: the people rounds have listed for the recruiter,
 * without those marked "not a fit" on Results. With `upTo`, the same count over the rounds
 * listed by then, so "shown since" is a difference of this one number, never a second count.
 */
export async function roleShownCounts(
  prisma: ShownDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  roleIds: readonly string[],
  upTo?: Date,
): Promise<Map<string, number>> {
  const counts = new Map(roleIds.map((id) => [id, 0]));
  if (!roleIds.length) return counts;
  const owned = { userId: actor.userId, spaceId: actor.spaceId };
  const [rounds, candidates] = await Promise.all([
    prisma.recruitingCalibrationRound.findMany({
      where: {
        roleId: { in: [...roleIds] },
        role: owned,
        status: "shown",
        ...(upTo ? { createdAt: { lte: upTo } } : {}),
      },
      select: { roleId: true, candidateKeys: true },
    }),
    prisma.recruitingCandidate.findMany({
      where: {
        roleId: { in: [...roleIds] },
        role: owned,
        OR: [{ verdict: { not: Prisma.AnyNull } }, { consideration: { not: Prisma.AnyNull } }],
      },
      select: { roleId: true, candidateKey: true, verdict: true, consideration: true },
    }),
  ]);
  const notAFit = new Set(
    candidates.flatMap((candidate) => {
      const fit = (candidate.verdict as { fit?: unknown } | null)?.fit;
      const mark = resultsMark(
        recruiterDecision(candidate.consideration, actor),
        fit === "not_fit",
      );
      return mark === "not a fit" ? [`${candidate.roleId}\u0000${candidate.candidateKey}`] : [];
    }),
  );
  const shown = new Map<string, Set<string>>();
  for (const round of rounds) {
    const people = shown.get(round.roleId) ?? new Set<string>();
    for (const key of round.candidateKeys) people.add(key);
    shown.set(round.roleId, people);
  }
  for (const [roleId, people] of shown)
    counts.set(roleId, [...people].filter((key) => !notAFit.has(`${roleId}\u0000${key}`)).length);
  return counts;
}

/** P5's one count for one role; see `roleShownCounts`. */
export async function roleShownCount(
  prisma: ShownDb,
  role: { roleId: string; userId: string; spaceId: string },
  upTo?: Date,
): Promise<number> {
  return (await roleShownCounts(prisma, role, [role.roleId], upTo)).get(role.roleId) ?? 0;
}

/** The people search running for a conversation, from the one work read, if any. */
export function roleSearch(
  work: ConversationWork | undefined,
): { startedAt: string | null; estimateMs: number | null } | null {
  const search = work?.background.find((task) => task.kind === "agent_run");
  return search
    ? { startedAt: search.startedAt ?? null, estimateMs: search.estimateMs ?? null }
    : null;
}

export interface RoleActivity {
  roleId: string;
  title: string;
  threadId: string;
  /** P5's one count, now. */
  shown: number;
  /** A people search is running for the role: when it started and its estimate, if any. */
  search: { startedAt: string | null; estimateMs: number | null } | null;
  /** A turn in the role's conversation is paused on the recruiter's answer or approval. */
  waitingOnRecruiter: boolean;
  /** Changes since `since`, when it was given. */
  since?: { at: string; shown: number; emailsSent: number; repliesReceived: number };
}

/** People a completed outside send went to: one per Gmail send, the receipt's list for a campaign. */
function sentTo(kind: string, request: unknown, result: unknown): number {
  if (kind.endsWith("activate_campaign"))
    return campaignSendReceipt(result)?.recipients.length ?? 0;
  const to = (request as { to?: unknown } | null)?.to;
  return Array.isArray(to) ? to.length : 1;
}

/** The outside sends whose completion is an email leaving (the card-confirmed kinds). */
const SENT_KIND_ENDINGS = [
  "send_message",
  "reply",
  "forward",
  "reply_to_email",
  "activate_campaign",
];

async function sinceFacts(
  prisma: ActivityDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  role: { roleId: string; threadId: string },
  since: Date,
  shownNow: number,
): Promise<NonNullable<RoleActivity["since"]>> {
  const [shownThen, sends, checkins] = await Promise.all([
    roleShownCount(prisma, { ...role, ...actor }, since),
    prisma.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        status: "completed",
        updatedAt: { gt: since },
        run: { threadId: role.threadId, userId: actor.userId },
        OR: SENT_KIND_ENDINGS.map((ending) => ({ kind: { endsWith: ending } })),
      },
      select: { kind: true, request: true, result: true },
    }),
    // Candidate replies reach the role's session as check-in inputs naming each reply once.
    prisma.sessionInput.findMany({
      where: {
        trigger: "recruiting_checkin",
        createdAt: { gt: since },
        session: { threadId: role.threadId, userId: actor.userId, spaceId: actor.spaceId },
      },
      select: { payload: true },
    }),
  ]);
  const replies = new Set(
    checkins.flatMap((input) => {
      const ids = (input.payload as { checkinReplyIds?: unknown } | null)?.checkinReplyIds;
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    }),
  );
  return {
    at: since.toISOString(),
    shown: Math.max(0, shownNow - shownThen),
    emailsSent: sends.reduce((sum, send) => sum + sentTo(send.kind, send.request, send.result), 0),
    repliesReceived: replies.size,
  };
}

/**
 * The open roles' activity for this user: the role of one conversation when `threadId` is a
 * role's conversation, else every open role (at most `limit`, newest first).
 */
export async function readRoleActivity(
  prisma: ActivityDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { threadId?: string; since?: Date; limit?: number },
): Promise<RoleActivity[]> {
  const own = input.threadId
    ? await prisma.thread.findFirst({
        where: { id: input.threadId, spaceId: actor.spaceId, userId: actor.userId },
        select: { activeRecruitingRoleId: true },
      })
    : null;
  const threads = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRole: { archivedAt: null, userId: actor.userId, spaceId: actor.spaceId },
      ...(own?.activeRecruitingRoleId
        ? { activeRecruitingRoleId: own.activeRecruitingRoleId }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    distinct: ["activeRecruitingRoleId"],
    take: own?.activeRecruitingRoleId ? 1 : (input.limit ?? 20),
    select: { id: true, activeRecruitingRole: { select: { id: true, title: true } } },
  });
  const [work, counts] = await Promise.all([
    conversationWorkFor(
      prisma,
      threads.map((thread) => thread.id),
    ),
    roleShownCounts(
      prisma,
      actor,
      threads.flatMap((thread) => thread.activeRecruitingRole?.id ?? []),
    ),
  ]);
  return Promise.all(
    threads.flatMap((thread) => {
      const role = thread.activeRecruitingRole;
      if (!role) return [];
      return [
        (async (): Promise<RoleActivity> => {
          const shown = counts.get(role.id) ?? 0;
          const conversation = work.get(thread.id);
          return {
            roleId: role.id,
            title: role.title,
            threadId: thread.id,
            shown,
            search: roleSearch(conversation),
            waitingOnRecruiter: conversation?.waitingInput ?? false,
            ...(input.since
              ? {
                  since: await sinceFacts(
                    prisma,
                    actor,
                    { roleId: role.id, threadId: thread.id },
                    input.since,
                    shown,
                  ),
                }
              : {}),
          };
        })(),
      ];
    }),
  );
}

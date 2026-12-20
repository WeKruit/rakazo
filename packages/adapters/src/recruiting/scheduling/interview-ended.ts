import type { Actor, MessageBlock, RecruitingInterviewOutcomeRecord } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { EndedInterview } from "@rakazo/domain/interviews"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { createThreadMessageInTransaction } from "@rakazo/db"
import { appendEventInTransaction } from "@rakazo/domain/conversations"
import { endedInterviewsWithoutOutcome, interviewEndedWakeKey } from "@rakazo/domain/interviews";
import { getLogger } from "@rakazo/logging";
import { conversationBots } from "../../recruiting-checkin.js";
import { wakeRoleOnPageEdit } from "../roles/page-edit-wake.js";

/** Interviews that ended longer ago than this are not asked about (the first sweep after a deploy). */
const LOOKBACK_MS = 24 * 60 * 60_000;
const BATCH = 50;

/**
 * Post-interview question, run by the job reconciler: each saved interview with a known candidate
 * that has ended without a recorded outcome gets one outcome card in its role's conversation. The
 * card's form writes the Interview page's record; the wake key, as the message's client nonce,
 * keeps it to one card per interview across sweeps and restarts.
 */
export async function askEndedInterviewOutcomes(deps: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify">;
  now: Date;
}): Promise<number> {
  const ended = await endedInterviewsWithoutOutcome(deps.prisma, {
    since: new Date(deps.now.getTime() - LOOKBACK_MS),
    now: deps.now,
    limit: BATCH,
  });
  let asked = 0;
  for (const interview of ended) {
    const bots = await conversationBots(deps.prisma, interview);
    if (!bots) continue;
    const eventSeq = await postOutcomeCard(deps.prisma, interview, bots.speaker);
    if (eventSeq === null) continue;
    await deps.events.notify(interview.threadId, eventSeq).catch((error) => {
      getLogger().error("interview outcome card notification", error);
    });
    getLogger().info("recruiting.interview_ended.asked", {
      "recruiting.role_id": interview.roleId,
      round: interview.round,
    });
    asked++;
  }
  return asked;
}

async function postOutcomeCard(
  prisma: PrismaClient,
  interview: EndedInterview,
  botId: string,
): Promise<number | null> {
  const blocks: MessageBlock[] = [
    {
      kind: "interview_outcome",
      roleId: interview.roleId,
      eventId: interview.eventId,
      title: interview.title ?? "Interview",
      start: interview.start,
      end: interview.end,
      round: interview.round,
    },
  ];
  try {
    return await prisma.$transaction(async (tx) => {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: interview.threadId,
        role: "bot",
        botId,
        blocks,
        clientNonce: interviewEndedWakeKey(interview.roleId, interview.eventId),
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: interview.spaceId,
        threadId: interview.threadId,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "bot", blocks, runIds: [] },
      });
      return event.seq;
    });
  } catch (error) {
    // Another sweep posted it first (unique client nonce per conversation).
    if ((error as { code?: string }).code === "P2002") return null;
    throw error;
  }
}

/**
 * After the recruiter records an interview's outcome (its card or the Interview page), the role's
 * conversation hears it once through the role page's edit wake (wakeRoleOnPageEdit), so the role
 * can take up the next step.
 */
export async function announceInterviewOutcome(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "wakeSessions"> },
  actor: Actor,
  record: RecruitingInterviewOutcomeRecord,
  before: RecruitingInterviewOutcomeRecord | null,
): Promise<void> {
  const [thread, saved] = await Promise.all([
    deps.prisma.thread.findFirst({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        activeRecruitingRoleId: record.roleId,
      },
      select: { id: true },
    }),
    deps.prisma.recruitingInterviewEvent.findFirst({
      where: {
        roleId: record.roleId,
        eventId: record.eventId,
        userId: actor.userId,
        spaceId: actor.spaceId,
      },
      select: { event: true },
    }),
  ]);
  if (!thread) return;
  const title = (saved?.event as { title?: string | null } | null)?.title ?? "Interview";
  await wakeRoleOnPageEdit(deps, actor, thread.id, {
    subject: `outcome of the interview "${title}" (event id: ${record.eventId})`,
    key: `interview-outcome:${record.roleId}:${record.eventId}:${record.recordedAt}`,
    before: before ? outcomeText(before) : "",
    after: outcomeText(record),
  });
}

const outcomeText = (record: RecruitingInterviewOutcomeRecord) =>
  [
    `Round ${record.round}${record.candidateKey ? `, candidate ${record.candidateKey}` : ""}`,
    `Outcome: ${record.outcome}`,
    record.feedback ? `Feedback: ${record.feedback}` : "",
    record.nextStep ? `Next step: ${record.nextStep}` : "",
  ]
    .filter(Boolean)
    .join("\n");

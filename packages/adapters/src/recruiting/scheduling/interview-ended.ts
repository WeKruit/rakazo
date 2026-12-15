import type { RunTrigger } from "@rakazo/contracts";
import type { EndedInterview, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  endedInterviewsWithoutOutcome,
  interviewEndedWakeKey,
  submitConversationWakeOnce,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { conversationBots } from "../../recruiting-checkin.js";

/** Interviews that ended longer ago than this are not announced (the first sweep after a deploy). */
const LOOKBACK_MS = 24 * 60 * 60_000;
const BATCH = 50;

/**
 * The hook's message to the role's conversation: facts only. What to do with an ended interview
 * (ask the recruiter how it went and the next step) is the interview skill's.
 */
export function interviewEndedPrompt(interview: EndedInterview): string {
  return [
    "Hook: an interview on this role's calendar has ended and no outcome is recorded for it. Nobody asked for this message; you are writing first.",
    "",
    `- "${interview.title ?? "Interview"}", ${interview.start} to ${interview.end}, round ${interview.round} with ${interview.candidateKey ? `candidate ${interview.candidateKey}` : `${interview.candidateEmail} (not saved in this role)`} (event id: ${interview.eventId})`,
    interview.attendees.length ? `  Guests: ${interview.attendees.join(", ")}` : "",
  ]
    .filter((line, index) => line !== "" || index === 1)
    .join("\n");
}

/**
 * Post-interview hook, run by the job reconciler: each saved interview with a known candidate that has
 * ended without a recorded outcome reaches its role's conversation once, as a follow-up input
 * (the Agent SDK's streaming input: a live session reads it next, an idle one starts a turn).
 * The wake key keeps it to one notice per interview across sweeps and restarts.
 */
export async function wakeEndedInterviews(deps: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "wakeSessions">;
  now: Date;
}): Promise<number> {
  const ended = await endedInterviewsWithoutOutcome(deps.prisma, {
    since: new Date(deps.now.getTime() - LOOKBACK_MS),
    now: deps.now,
    limit: BATCH,
  });
  const sessions: string[] = [];
  for (const interview of ended) {
    const thread = await deps.prisma.thread.findFirst({
      where: {
        id: interview.threadId,
        spaceId: interview.spaceId,
        userId: interview.userId,
        activeRecruitingRoleId: interview.roleId,
        archivedAt: null,
      },
      select: { id: true, groupId: true, botId: true },
    });
    if (!thread) continue;
    const bots = await conversationBots(deps.prisma, thread);
    if (!bots) continue;
    const sessionId = await deps.prisma.$transaction(async (tx) => {
      const submitted = await submitConversationWakeOnce(
        tx,
        {
          spaceId: interview.spaceId,
          userId: interview.userId,
          threadId: thread.id,
          botId: bots.speaker,
        },
        {
          kind: "followUp",
          trigger: "tool_background" satisfies RunTrigger,
          payload: {
            text: interviewEndedPrompt(interview),
            internal: true,
            wakeKey: interviewEndedWakeKey(interview.roleId, interview.eventId),
          },
        },
      );
      return submitted?.sessionId ?? null;
    });
    if (!sessionId) continue;
    getLogger().info("recruiting.interview_ended.woken", {
      "recruiting.role_id": interview.roleId,
      sessionId,
      round: interview.round,
    });
    sessions.push(sessionId);
  }
  if (sessions.length) await deps.events.wakeSessions([...new Set(sessions)]);
  return sessions.length;
}

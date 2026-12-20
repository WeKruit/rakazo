import type { PrismaClient } from "@rakazo/db"
import type { EndedInterview } from "@rakazo/domain/interviews"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { interviewsStartingBetween } from "@rakazo/domain/interviews";
import { getLogger } from "@rakazo/logging";
import { wakeRoleLead } from "../roles/page-edit-wake.js";

const HOUR = 60 * 60_000;
const BATCH = 50;

/**
 * The two notices before an interview (user 2026-12-16: a day-before reminder to the candidate
 * and interviewers, and the interviewer's brief an hour before). Each window starts where a sweep
 * every few minutes reliably sees it and ends before the next notice, so an interview booked
 * inside a window still gets that notice once, and one booked later than it gets none.
 */
const NOTICES = [
  { kind: "day-before", from: 20 * HOUR, to: 24 * HOUR, says: "starts in about a day" },
  { kind: "hour-before", from: 0.5 * HOUR, to: 1.25 * HOUR, says: "starts in about an hour" },
] as const;

/** One notice per interview, kind and start time: a moved interview is noticed again. */
export const upcomingInterviewWakeKey = (kind: string, interview: Pick<EndedInterview, "roleId" | "eventId" | "start">) =>
  `interview-upcoming:${kind}:${interview.roleId}:${interview.eventId}:${interview.start}`;

/**
 * Run by the job reconciler: tells each role's lead, once, that one of its saved interviews with
 * a known candidate is a day or an hour away. The wake states the interview's facts only; what to
 * prepare for the recruiter's approval lives in the scheduling skill.
 */
export async function wakeUpcomingInterviews(deps: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "wakeSessions">;
  now: Date;
}): Promise<number> {
  let woken = 0;
  for (const notice of NOTICES) {
    const interviews = await interviewsStartingBetween(deps.prisma, {
      from: new Date(deps.now.getTime() + notice.from),
      to: new Date(deps.now.getTime() + notice.to),
      limit: BATCH,
    });
    for (const interview of interviews) {
      const sent = await wakeRoleLead(deps, interview, interview.threadId, {
        wakeKey: upcomingInterviewWakeKey(notice.kind, interview),
        text: [
          `An interview in this role ${notice.says} (${notice.kind} notice).`,
          `Interview: ${interview.title ?? "Interview"} (event id: ${interview.eventId}), round ${interview.round}`,
          `Start: ${interview.start}`,
          `End: ${interview.end}`,
          `Candidate: ${[interview.candidateKey, interview.candidateEmail].filter(Boolean).join(", ")}`,
          `Guests: ${interview.attendees.join(", ") || "none listed"}`,
        ].join("\n"),
      });
      if (!sent) continue;
      getLogger().info("recruiting.interview_upcoming.woken", {
        "recruiting.role_id": interview.roleId,
        kind: notice.kind,
      });
      woken++;
    }
  }
  return woken;
}

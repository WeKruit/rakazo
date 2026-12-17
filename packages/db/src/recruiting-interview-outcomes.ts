import type {
  Actor,
  RecordRecruitingInterviewOutcomeInput,
  RecruitingInterviewOutcome,
  RecruitingInterviewOutcomeRecord,
} from "@rakazo/contracts";
import { RecruitingInterviewOutcomeSchema } from "@rakazo/contracts";
import type { InterviewRoundEvent } from "@rakazo/core";
import { interviewRounds } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { interviewBookingOwners } from "./recruiting-interviews.js";
import { IsolationError } from "./scope.js";

type Scope = Pick<Actor, "userId" | "spaceId">;

type Row = {
  roleId: string;
  eventId: string;
  candidateKey: string | null;
  round: number;
  outcome: string;
  feedback: string | null;
  nextStep: string | null;
  recordedBy: string;
  updatedAt: Date;
};

const view = (row: Row): RecruitingInterviewOutcomeRecord => ({
  roleId: row.roleId,
  eventId: row.eventId,
  candidateKey: row.candidateKey,
  round: row.round,
  outcome: RecruitingInterviewOutcomeSchema.parse(row.outcome),
  feedback: row.feedback,
  nextStep: row.nextStep,
  recordedBy: row.recordedBy === "agent" ? "agent" : "recruiter",
  recordedAt: row.updatedAt.toISOString(),
});

/** A role's saved interviews (the Interview page's rows), as their rounds are counted from. */
async function savedRoleEvents(
  prisma: Pick<PrismaClient, "recruitingInterviewEvent" | "$queryRaw">,
  scope: Scope,
  roleIds: readonly string[],
): Promise<Map<string, InterviewRoundEvent[]>> {
  const rows = await prisma.recruitingInterviewEvent.findMany({
    where: { roleId: { in: [...roleIds] }, userId: scope.userId, spaceId: scope.spaceId },
    select: { roleId: true, event: true },
  });
  const owners = await interviewBookingOwners(prisma, scope, rows.map(r => (r.event as InterviewRoundEvent).id));
  const byRole = new Map<string, InterviewRoundEvent[]>();
  for (const row of rows) {
    const owner = owners.get((row.event as InterviewRoundEvent).id);
    if (owner && owner !== row.roleId) continue;
    const list = byRole.get(row.roleId) ?? [];
    list.push(row.event as InterviewRoundEvent);
    byRole.set(row.roleId, list);
  }
  return byRole;
}

/**
 * Records what came of one of a role's interviews: the Interview page and the role agent call
 * this same write. The candidate and the counted round come from the role's saved interviews; a
 * round given here replaces the count. Recording again replaces the earlier record.
 */
export async function recordRecruitingInterviewOutcome(
  prisma: PrismaClient,
  actor: Scope,
  input: RecordRecruitingInterviewOutcomeInput,
  by: { recordedBy: "recruiter" | "agent"; sourceMessageId?: string | null },
): Promise<RecruitingInterviewOutcomeRecord> {
  const role = await prisma.recruitingRole.findFirst({
    where: { id: input.roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!role) throw new IsolationError();
  const events = (await savedRoleEvents(prisma, actor, [role.id])).get(role.id) ?? [];
  const event = events.find((item) => item.id === input.eventId);
  if (!event) throw new IsolationError("This interview is not one of this role's interviews.");
  const round = input.round ?? interviewRounds(events).get(event.id) ?? 1;
  const data = {
    userId: actor.userId,
    spaceId: actor.spaceId,
    candidateKey: event.candidateKey ?? null,
    round,
    outcome: input.outcome satisfies RecruitingInterviewOutcome,
    feedback: input.feedback?.trim() || null,
    nextStep: input.nextStep?.trim() || null,
    recordedBy: by.recordedBy,
    sourceMessageId: by.sourceMessageId ?? null,
  };
  const row = await prisma.recruitingInterviewOutcome.upsert({
    where: { roleId_eventId: { roleId: role.id, eventId: input.eventId } },
    create: { roleId: role.id, eventId: input.eventId, ...data },
    update: data,
  });
  return view(row);
}

/** The recorded outcomes of the listed roles' interviews, in one statement. */
export async function readRecruitingInterviewOutcomes(
  prisma: Pick<PrismaClient, "recruitingInterviewOutcome">,
  actor: Scope,
  roleIds: readonly string[],
): Promise<RecruitingInterviewOutcomeRecord[]> {
  if (!roleIds.length) return [];
  const rows = await prisma.recruitingInterviewOutcome.findMany({
    where: { roleId: { in: [...roleIds] }, userId: actor.userId, spaceId: actor.spaceId },
    orderBy: [{ roleId: "asc" }, { eventId: "asc" }],
  });
  return rows.map(view);
}

/** One ended interview that has no recorded outcome, with what the role's conversation needs. */
export type EndedInterview = {
  userId: string;
  spaceId: string;
  roleId: string;
  threadId: string;
  /** The role conversation's group and bot, to find who speaks in it. */
  groupId: string | null;
  botId: string | null;
  eventId: string;
  /** The role's saved candidate, when the interview is with one. */
  candidateKey: string | null;
  /** The address the role's booking invited the candidate by. */
  candidateEmail: string | null;
  round: number;
  title: string | null;
  start: string;
  end: string;
  attendees: string[];
};

/** The wake key of the post-interview notice for one interview (one notice per interview). */
export const interviewEndedWakeKey = (roleId: string, eventId: string) =>
  `interview-ended:${roleId}:${eventId}`;

/**
 * Interviews with a known candidate (saved, or invited by address) that ended between `since` and `now`, were not cancelled,
 * have no recorded outcome and were not announced yet, across accounts, oldest first: the
 * post-interview hook's input.
 */
export async function endedInterviewsWithoutOutcome(
  prisma: PrismaClient,
  window: { since: Date; now: Date; limit: number },
): Promise<EndedInterview[]> {
  const due = await prisma.$queryRaw<SavedInterviewRow[]>`
    SELECT e."userId", e."spaceId", e."roleId", r."threadId", t."groupId", t."botId", e."eventId", e.event
    FROM recruiting_interview_events e
    JOIN recruiting_interview_reads r ON r."roleId" = e."roleId"
      AND r."userId" = e."userId" AND r."spaceId" = e."spaceId"
    JOIN recruiting_roles role ON role.id = e."roleId" AND role."archivedAt" IS NULL
    -- The conversation must still be this role's.
    JOIN threads t ON t.id = r."threadId" AND t."spaceId" = e."spaceId"
      AND t."userId" = e."userId" AND t."activeRecruitingRoleId" = e."roleId"
    LEFT JOIN recruiting_interview_outcomes o ON o."roleId" = e."roleId" AND o."eventId" = e."eventId"
    WHERE o."roleId" IS NULL
      -- Asked once: the outcome card (interview-ended.ts) carries this key as its client nonce.
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        WHERE m."threadId" = r."threadId"
          AND m."clientNonce" = 'interview-ended:' || e."roleId" || ':' || e."eventId"
      )
      AND e.event->>'kind' = 'event'
      -- A calendar event, not the interview plan it was booked from (saved as "plan:<id>" until
      -- the read matches the booking): one interview is asked about once.
      AND e."eventId" NOT LIKE 'plan:%'
      AND (e.event->>'candidateKey' IS NOT NULL OR e.event->>'candidateEmail' IS NOT NULL)
      AND COALESCE(e.event->>'status', '') NOT IN ('cancelled', 'failed')
      AND e.event->>'end' IS NOT NULL
      AND (e.event->>'end')::timestamptz > ${window.since}
      AND (e.event->>'end')::timestamptz <= ${window.now}
    ORDER BY (e.event->>'end')::timestamptz, e."eventId"
    LIMIT ${window.limit}`;
  return withRounds(prisma, due);
}

type SavedInterviewRow = {
  userId: string;
  spaceId: string;
  roleId: string;
  threadId: string;
  groupId: string | null;
  botId: string | null;
  eventId: string;
  event: InterviewRoundEvent & { end: string; title: string | null; attendees: string[] };
};

/** Saved interview rows as interviews, each with its round among the role's saved interviews. */
async function withRounds(prisma: PrismaClient, due: SavedInterviewRow[]): Promise<EndedInterview[]> {
  if (!due.length) return [];
  const events = new Map<string, Map<string, InterviewRoundEvent[]>>();
  for (const row of due) {
    const key = `${row.spaceId}:${row.userId}`;
    if (!events.has(key)) {
      const roleIds = [
        ...new Set(due.filter((d) => `${d.spaceId}:${d.userId}` === key).map((d) => d.roleId)),
      ];
      events.set(key, await savedRoleEvents(prisma, row, roleIds));
    }
  }
  return due.flatMap((row) => {
    const roleEvents = events.get(`${row.spaceId}:${row.userId}`)?.get(row.roleId);
    if (!roleEvents?.some(event => event.id === row.eventId)) return [];
    return {
      userId: row.userId,
      spaceId: row.spaceId,
      roleId: row.roleId,
      threadId: row.threadId,
      groupId: row.groupId,
      botId: row.botId,
      eventId: row.eventId,
      candidateKey: row.event.candidateKey ?? null,
      candidateEmail: row.event.candidateEmail ?? null,
      round: interviewRounds(roleEvents).get(row.eventId) ?? 1,
      title: row.event.title,
      start: row.event.start,
      end: row.event.end,
      attendees: row.event.attendees ?? [],
    };
  });
}

/**
 * Interviews with a known candidate (saved, or invited by address) that start after `from` and at
 * or before `to`, were not cancelled, and still belong to their role's conversation, across
 * accounts, soonest first: the input of the reminders before an interview.
 */
export async function interviewsStartingBetween(
  prisma: PrismaClient,
  window: { from: Date; to: Date; limit: number },
): Promise<EndedInterview[]> {
  const due = await prisma.$queryRaw<SavedInterviewRow[]>`
    SELECT e."userId", e."spaceId", e."roleId", r."threadId", t."groupId", t."botId", e."eventId", e.event
    FROM recruiting_interview_events e
    JOIN recruiting_interview_reads r ON r."roleId" = e."roleId"
      AND r."userId" = e."userId" AND r."spaceId" = e."spaceId"
    JOIN recruiting_roles role ON role.id = e."roleId" AND role."archivedAt" IS NULL
    JOIN threads t ON t.id = r."threadId" AND t."spaceId" = e."spaceId"
      AND t."userId" = e."userId" AND t."activeRecruitingRoleId" = e."roleId"
    WHERE e.event->>'kind' = 'event'
      -- Only the calendar event: its plan row ("plan:<id>") would notice the same interview twice.
      AND e."eventId" NOT LIKE 'plan:%'
      AND (e.event->>'candidateKey' IS NOT NULL OR e.event->>'candidateEmail' IS NOT NULL)
      AND COALESCE(e.event->>'status', '') NOT IN ('cancelled', 'failed')
      AND e.event->>'start' IS NOT NULL
      AND (e.event->>'start')::timestamptz > ${window.from}
      AND (e.event->>'start')::timestamptz <= ${window.to}
    ORDER BY (e.event->>'start')::timestamptz, e."eventId"
    LIMIT ${window.limit}`;
  return withRounds(prisma, due);
}

/**
 * A guest on one of this role's booked interviews, as the role's saved Interview read lists it:
 * the calendar invited that address, so the role may email them about that interview (user
 * 2026-12-16: interviewer reminders and briefs go from the sending mailbox, only to guests
 * already on the role's booked interview, each on its own send card).
 */
export async function roleInterviewGuest(
  prisma: Pick<PrismaClient, "$queryRaw">,
  runId: string,
  email: string,
): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found
    FROM runs r
    JOIN threads t ON t.id = r."threadId"
    JOIN recruiting_interview_events e ON e."roleId" = t."activeRecruitingRoleId"
      AND e."spaceId" = t."spaceId" AND e."userId" = t."userId"
    WHERE r.id = ${runId}
      AND COALESCE(e.event->>'status', '') NOT IN ('cancelled', 'failed')
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(e.event->'attendees') = 'array' THEN e.event->'attendees' ELSE '[]'::jsonb END
        ) guest
        WHERE lower(guest) = lower(${email.trim()})
      )
    LIMIT 1`;
  return rows.length > 0;
}

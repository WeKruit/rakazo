import { createHash } from "node:crypto";
import { RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import { z } from "zod";
import type {
  BackgroundJob,
  BackgroundJobHandlers,
  BackgroundJobName,
  BackgroundJobPayloads,
} from "./types.js";

export { discoveryWarmJob, sessionDriveJob, userMessageFlagJob } from "@rakazo/domain/jobs/requests";

export const RECHECK_JOB_BATCH = 200;

const payloadSchemas = {
  "routine.wakeup": z.object({
    routineId: z.string().min(1),
    scheduledFor: z.string().datetime({ offset: true }),
  }),
  "computer.update": z.object({ updateId: z.string().min(1) }),
  "computer.sleep": z.object({ computerId: z.string().min(1) }),
  "computer.control-expire": z.object({
    computerId: z.string().min(1),
    leaseId: z.string().min(1),
  }),
  "skill.teaching-expire": z.object({ skillId: z.string().min(1) }),
  "messaging.deliver": z.object({ runId: z.string().min(1).optional() }),
  "cloud_agent.poll": z.object({ agentId: z.string().min(1) }),
  "recruiting_checkin.start": z.object({ threadId: z.string().min(1) }),
  "recruiting_profile.project": z.strictObject({ pageEffectId: z.string().min(1) }),
  "recruiting_inbox.sent": z.strictObject({
    threadId: z.string().min(1),
    campaignId: z.string().min(1),
    emailId: z.string().min(1),
    email: z
      .strictObject({
        workspace: z.string().min(1),
        eaccount: z.string().min(1),
        to: z.string().min(1),
        subject: z.string(),
        text: z.string().optional(),
        html: z.string().optional(),
        sentAt: z.string().min(1),
      })
      .optional(),
  }),
  "recruiting_interviews.refresh": z.strictObject({ threadId: z.string().min(1) }),
  "recruiting_contacts.build": z.strictObject({
    userId: z.string().min(1),
    spaceId: z.string().min(1),
  }),
  "recruiting_inbox.project": z.union([
    z.strictObject({ effectId: z.string().min(1) }),
    z.strictObject({
      observation: z.strictObject({
        threadId: z.string().min(1),
        roleId: z.string().min(1),
        sourceId: z.string().min(1),
        sourceRevision: z.number().int().nonnegative(),
        botId: z.string().min(1),
        campaignId: z.string().min(1),
        observedAt: z.iso.datetime({ offset: true }),
        emails: RecruitingCorrespondenceSchema.shape.emails.min(1).max(100),
      }),
    }),
  ]),
  "recruiting_companies.read": z.strictObject({}),
  "recruiting_quick_search.run": z.object({
    threadId: z.string().min(1),
    botId: z.string().min(1),
    creationEffectId: z.string().min(1),
  }),
  "recruiting_supplied_people.grade": z.object({
    threadId: z.string().min(1),
    botId: z.string().min(1),
    effectId: z.string().min(1),
  }),
  "recruiting_recheck.rejudge": z.object({
    threadId: z.string().min(1),
    botId: z.string().min(1),
    runId: z.string().min(1),
    invocationId: z.string().min(1).optional(),
    automatic: z.literal(true).optional(),
    roleId: z.string().min(1),
    requirementsRevision: z.number().int().positive(),
    candidateKeys: z.array(z.string().min(1)).min(1).max(RECHECK_JOB_BATCH),
    /** Only the role's nice-to-haves are read; the grade and hard findings stay (P2). */
    preferencesOnly: z.literal(true).optional(),
  }),
  "recruiting_agent_run.wait": z.object({
    threadId: z.string().min(1),
    botId: z.string().min(1),
    agentRunId: z.string().min(1),
  }),
  "sending_mailbox.wait": z.object({
    runId: z.string().min(1),
    roleId: z.string().min(1).nullable(),
    sourceMessageId: z.string().min(1).nullable(),
    threadId: z.string().min(1),
    botId: z.string().min(1),
    serverId: z.string().min(1),
    since: z.iso.datetime({ offset: true }),
    originThreadId: z.string().min(1).optional(),
    originBotId: z.string().min(1).optional(),
  }).and(z.union([
    z.object({ email: z.email(), freeOrder: z.never().optional() }),
    z.object({
      email: z.never().optional(),
      freeOrder: z.object({
        userId: z.string().min(1),
        createdAt: z.iso.datetime({ offset: true }),
      }),
    }),
  ])),
  "email_lookup.wait": z.object({
    roleId: z.string().min(1).optional(),
    threadId: z.string().min(1),
    botId: z.string().min(1),
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    effectId: z.string().min(1),
    since: z.iso.datetime({ offset: true }),
  }),
  "mailbox.order": z.object({ userId: z.string().min(1) }),
  "recruiting_outreach.sync": z.object({
    userId: z.string().min(1),
    spaceId: z.string().min(1),
    roleCampaignId: z.string().min(1),
  }),
  "thread.reply_check": z.object({ threadId: z.string().min(1) }),
  "user_message.flag": z.object({ messageId: z.string().min(1) }),
  "admin_flag.missing_company_info": z.object({
    spaceId: z.string().min(1),
    userId: z.string().min(1),
    threadId: z.string().min(1),
    roleId: z.string().min(1),
    roleTitle: z.string().optional(),
    company: z.string().nullable().optional(),
    missing: z.array(z.string()).min(1),
  }),
  "notification.retry": z.object({
    runId: z.string().min(1),
    message: z.object({
      kind: z.enum(["completion", "failure", "help", "takeover"]),
      title: z.string(),
      body: z.string(),
      botId: z.string().min(1),
      threadId: z.string().min(1),
      groupId: z.string().min(1).optional(),
    }),
  }),
  "poll.close": z.object({ messageId: z.string().min(1), pollId: z.string().min(1) }),
  "discovery.warm": z.object({ botId: z.string().min(1) }),
  "session.drive": z.object({
    sessionId: z.string().min(1),
    approvalEffectId: z.string().min(1).optional(),
  }),
  "session.cutover": z.strictObject({}),
} satisfies { [Name in BackgroundJobName]: z.ZodType<BackgroundJobPayloads[Name]> };

export function parseBackgroundJob(name: string, payload: unknown): BackgroundJob {
  if (!(name in payloadSchemas)) throw new Error(`Unknown background job: ${name}`);
  const typedName = name as BackgroundJobName;
  const parsed = payloadSchemas[typedName].parse(payload);
  return { name: typedName, payload: parsed } as BackgroundJob;
}

export async function dispatchBackgroundJob(
  handlers: BackgroundJobHandlers,
  name: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<void> {
  const job = parseBackgroundJob(name, payload);
  const handler = handlers[job.name] as (
    payload: typeof job.payload,
    signal: AbortSignal,
  ) => Promise<void>;
  await handler(job.payload, signal);
}

export function runJobKey(runId: string): string {
  return `run:${runId}`;
}

export function recruitingCandidateProfilesJob(pageEffectId: string): BackgroundJob {
  return {
    name: "recruiting_profile.project",
    payload: { pageEffectId },
    replaceKey: `recruiting_profile.project:${pageEffectId}`,
    keepExisting: true,
  };
}

/** Save one announced sent email to its role's mail, once per conversation and email. */
export function recruitingSentEmailJob(
  payload: BackgroundJobPayloads["recruiting_inbox.sent"],
): BackgroundJob {
  return {
    name: "recruiting_inbox.sent",
    payload,
    replaceKey: `recruiting_inbox.sent:${payload.threadId}:${payload.emailId}`,
    keepExisting: true,
  };
}

/**
 * Save a role's Interview read again shortly after a calendar write from its conversation, so the
 * saved interviews (the reminder and ended-interview sweeps read them) follow a booking, move or
 * cancellation without waiting for a page load. The wait lets the write's receipt complete; a
 * later write replaces a waiting refresh.
 */
export function recruitingInterviewsRefreshJob(threadId: string): BackgroundJob {
  return {
    name: "recruiting_interviews.refresh",
    payload: { threadId },
    availableAt: new Date(Date.now() + 15_000),
    replaceKey: `recruiting_interviews.refresh:${threadId}`,
  };
}

export function routineJobKey(routineId: string): string {
  return `routine:${routineId}`;
}

export function computerSleepJobKey(computerId: string): string {
  return `computer.sleep:${computerId}`;
}

export function computerControlExpireJobKey(computerId: string, leaseId?: string): string {
  return leaseId
    ? `computer.control-expire:${computerId}:${leaseId}`
    : `computer.control-expire:${computerId}`;
}

export function skillTeachingExpireJobKey(skillId: string): string {
  return `skill.teaching-expire:${skillId}`;
}

export function approvalVerificationJob(
  sessionId: string,
  approvalEffectId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "session.drive",
    payload: { sessionId, approvalEffectId },
    availableAt,
    replaceKey: `approval-verification:${approvalEffectId}:${availableAt.getTime()}`,
    keepExisting: true,
  };
}

/**
 * One company-read job at a time; asking again while one waits leaves it as it is. It starts a
 * minute later, after the save that asked for it has committed its new companies (stage 12-14: a
 * job that ran at once missed the companies of the save still in progress).
 */
export function recruitingCompaniesReadJob(now = Date.now()): BackgroundJob {
  return {
    name: "recruiting_companies.read",
    payload: {},
    availableAt: new Date(now + 60_000),
    replaceKey: "recruiting_companies.read",
    keepExisting: true,
  };
}

export function sessionCutoverJob(): BackgroundJob {
  return { name: "session.cutover", payload: {}, replaceKey: "session.cutover" };
}

export function routineWakeupJob(routineId: string, scheduledFor: Date): BackgroundJob {
  return {
    name: "routine.wakeup",
    payload: { routineId, scheduledFor: scheduledFor.toISOString() },
    availableAt: scheduledFor,
    replaceKey: routineJobKey(routineId),
  };
}

export function computerSleepJob(computerId: string, availableAt: Date): BackgroundJob {
  return {
    name: "computer.sleep",
    payload: { computerId },
    availableAt,
    replaceKey: computerSleepJobKey(computerId),
  };
}

export function computerControlExpireJob(
  computerId: string,
  leaseId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "computer.control-expire",
    payload: { computerId, leaseId },
    availableAt,
    replaceKey: computerControlExpireJobKey(computerId, leaseId),
  };
}

export function skillTeachingExpireJob(skillId: string, availableAt: Date): BackgroundJob {
  return {
    name: "skill.teaching-expire",
    payload: { skillId },
    availableAt,
    replaceKey: skillTeachingExpireJobKey(skillId),
  };
}

export function messagingDeliverJob(runId?: string, availableAt?: Date): BackgroundJob {
  return {
    name: "messaging.deliver",
    payload: runId ? { runId } : {},
    replaceKey: `messaging.deliver:${runId ?? "drain"}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

export function cloudAgentPollJobKey(agentId: string): string {
  return `cloud_agent.poll:${agentId}`;
}

export function cloudAgentPollJob(
  payload: BackgroundJobPayloads["cloud_agent.poll"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "cloud_agent.poll",
    payload,
    replaceKey: cloudAgentPollJobKey(payload.agentId),
    ...(availableAt ? { availableAt } : {}),
  };
}

/** Reply check-ins that may run at once; recruiters' turns keep the other worker slots. */
export const RECRUITING_CHECKIN_QUEUES = 2;

/**
 * One pending reply check-in per conversation, in one of the check-in queues: a sweep and any
 * number of mail notices for the same conversation add up to one job.
 */
export function recruitingCheckinStartJob(
  payload: BackgroundJobPayloads["recruiting_checkin.start"],
  availableAt?: Date,
): BackgroundJob {
  let hash = 0;
  for (const char of payload.threadId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return {
    name: "recruiting_checkin.start",
    payload,
    // A new notice or scheduled sweep must bring a failed, backed-off read forward.
    replaceKey: `recruiting_checkin.start:${payload.threadId}`,
    queue: `recruiting_checkin:${hash % RECRUITING_CHECKIN_QUEUES}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

/** One quick people search per started discovery, beside the deep search. */
export function recruitingQuickSearchJob(
  payload: BackgroundJobPayloads["recruiting_quick_search.run"],
): BackgroundJob {
  return {
    name: "recruiting_quick_search.run",
    payload,
    replaceKey: `recruiting_quick_search.run:${payload.creationEffectId}`,
    keepExisting: true,
  };
}

/** One read and grade per save of recruiter-supplied people. */
export function recruitingSuppliedPeopleJob(
  payload: BackgroundJobPayloads["recruiting_supplied_people.grade"],
): BackgroundJob {
  return {
    name: "recruiting_supplied_people.grade",
    payload,
    replaceKey: `recruiting_supplied_people.grade:${payload.effectId}`,
    keepExisting: true,
  };
}

/**
 * One re-read per re-check request: role, requirements version, asking call and set of people.
 * A request for a batch that is already running replaces it with a new row, so the batch's key
 * also picks one of the re-check queues, and the new row waits for the running one there.
 */
export function recruitingRecheckRejudgeJob(
  payload: BackgroundJobPayloads["recruiting_recheck.rejudge"],
): BackgroundJob {
  const people = [...payload.candidateKeys].sort().join(",");
  const replaceKey = `recruiting_recheck.rejudge:${payload.roleId}:${payload.requirementsRevision}:${payload.preferencesOnly ? "preferences:" : ""}${createHash("sha256").update(`${payload.invocationId ?? ""}|${people}`).digest("hex").slice(0, 32)}`;
  // One byte bounds the queue count while allowing unrelated batches to use the full worker pool.
  const slot = createHash("sha256").update(replaceKey).digest()[0]!;
  return {
    name: "recruiting_recheck.rejudge",
    payload,
    replaceKey,
    keepExisting: true,
    queue: `recruiting_recheck:${slot}`,
  };
}

/** One pending follow-up per people-search agent run; a newer check replaces a waiting one. */
export function recruitingAgentRunWaitJob(
  payload: BackgroundJobPayloads["recruiting_agent_run.wait"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "recruiting_agent_run.wait",
    payload,
    replaceKey: `recruiting_agent_run.wait:${payload.agentRunId}`,
    availableAt,
  };
}

/** One wait per stored lookup. A later arm keeps the waiting one, and the wake key admits it once. */
export function emailLookupWaitJob(
  payload: BackgroundJobPayloads["email_lookup.wait"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "email_lookup.wait",
    payload,
    replaceKey: `email_lookup.wait:${payload.effectId}`,
    keepExisting: true,
    availableAt,
  };
}

/** A stopped run must not absorb a later request for the same mailbox. */
export function sendingMailboxWaitJob(
  payload: BackgroundJobPayloads["sending_mailbox.wait"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "sending_mailbox.wait",
    payload,
    replaceKey: payload.freeOrder
      ? `sending_mailbox.wait:${payload.threadId}:free:${payload.roleId}:${payload.runId}:${payload.freeOrder.createdAt}`
      : `sending_mailbox.wait:${payload.originThreadId ?? payload.threadId}:${payload.runId}:${payload.email.trim().toLowerCase()}`,
    keepExisting: true,
    availableAt,
  };
}

/**
 * One background read of a role campaign's people per campaign. A send or a reply runs it now
 * (replacing a later pass); the pass that re-arms itself while the campaign sends leaves a waiting
 * job alone.
 */
export function outreachSyncJob(
  payload: BackgroundJobPayloads["recruiting_outreach.sync"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "recruiting_outreach.sync",
    payload,
    replaceKey: `recruiting_outreach.sync:${payload.roleCampaignId}`,
    keepExisting: availableAt !== undefined,
    ...(availableAt ? { availableAt } : {}),
  };
}

/**
 * The team's flag for company facts a role's emails need and nobody found, raised by the worker
 * (admin_flags is server-only); one per role and set of missing items.
 */
export function missingCompanyInfoJob(
  payload: BackgroundJobPayloads["admin_flag.missing_company_info"],
): BackgroundJob {
  const missing = [...new Set(payload.missing.map((item) => item.trim()).filter(Boolean))].sort();
  return {
    name: "admin_flag.missing_company_info",
    payload: { ...payload, missing },
    replaceKey: `admin_flag.missing_company_info:${payload.roleId}:${missing.join("|")}`,
    keepExisting: true,
  };
}

/**
 * One order job per account: it places the orders the account paid for and adopts the delivered
 * mailboxes. A payment runs it now, replacing a later delivery check; a delivery check leaves a
 * job that is already waiting alone.
 */
export function mailboxOrderJob(userId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "mailbox.order",
    payload: { userId },
    replaceKey: `mailbox.order:${userId}`,
    keepExisting: Boolean(availableAt),
    ...(availableAt ? { availableAt } : {}),
  };
}

/** Retries one run notification a few times; a newer one of the same kind replaces it. */
export const NOTIFICATION_RETRY_ATTEMPTS = 5;

export function notificationRetryJob(
  payload: BackgroundJobPayloads["notification.retry"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "notification.retry",
    payload,
    replaceKey: `notification.retry:${payload.runId}:${payload.message.kind}`,
    availableAt,
    maxAttempts: NOTIFICATION_RETRY_ATTEMPTS,
  };
}

/** One pending close per poll; an early close replaces the deadline job. */
export function pollCloseJob(
  payload: BackgroundJobPayloads["poll.close"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "poll.close",
    payload,
    replaceKey: `poll.close:${payload.pollId}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

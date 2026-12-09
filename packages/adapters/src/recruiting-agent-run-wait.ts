import type { ArtifactStore, BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import { recruitingAgentRunWaitJob } from "@rakazo/adapter-kit";
import {
  type MessageBlock,
  type RecruitingRequestProgress,
  type RecruitingSearchReadIssue,
  type RunTrigger,
  recruitingSearchBudgetStatus,
} from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEvent,
  appendEventInTransaction,
  continueRoleDiscovery,
  nativeRecruiterDeliveryKey,
  nextTerminalDeliveryKey,
  Prisma,
  RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX,
  RECRUITING_SEARCH_WAIT_MS,
  roleRequestFacts,
  roleSourceNonce,
  submitConversationWakeOnce,
  uncollectedRecruitingSearches,
  wakeUnsubmittedRecruitingSearches,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { ExaRunBinding } from "./recruiting/search/exa-evidence.js";
import { observeRecruitingTerminal } from "./recruiting/search/observed-terminal.js";
import {
  callPeopleSearchRun,
  lookupPeopleSearchCreations,
  type PeopleSearchPreview,
  peopleSearchRunEnded,
  type readPeopleSearchEvents,
} from "./recruiting/search/people-search-runs.js";
import { mcpObject } from "./recruiting/search/research.js";
import { settleRecruitingSearchReceipt } from "./recruiting/search/terminal-collection.js";
import {
  countdownReportDue,
  finishWorkEstimate,
  readWorkEstimate,
  runningSearchEstimates,
  workEstimateCancelled,
} from "./work-estimate.js";

/**
 * A people-search agent run starts and answers at once with its id (people-search-runs.ts), then
 * keeps working at the provider, often past the turn that started it. This job follows it in code,
 * as the provider's SDK polls a run until it ends, with no model involved; when the run ends, the
 * agent that started it hears so once, as a follow-up in its own session (Claude Code background
 * task plus completion notice; Pi `followUp`), and its agent_run call with the runId collects the
 * people (saved to Results as usual). No session waits on the search meanwhile, so the
 * recruiter's messages are read at once and no worker slot is held.
 */
export { RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX };
/** How often a running search is read at the provider (its guide polls every 4 seconds). */
export const RECRUITING_AGENT_RUN_POLL_MS = 5_000;
/** The next look at a collected search waiting on language checks: 2 minutes, doubling, at most 30. */
const DELIVERY_CHECK_FIRST_MS = 120_000;
const DELIVERY_CHECK_MAX_MS = 1_800_000;
type DeliveryCheck = { at: string; attempts: number };
const STILL_RUNNING = new Set(["running", "pending", "queued", "in_progress"]);

/** The agent run a wake was started for, read back from its run nonce. */
export function agentRunWaitTarget(clientNonce: string | null): string | undefined {
  if (!clientNonce?.startsWith(RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX)) return undefined;
  const id = clientNonce.slice(RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX.length).split(":")[0];
  return id?.startsWith("agent_run_") ? id : undefined;
}

/** The agent run a provider result describes while it is still working, if it is one. */
export function runningAgentRunId(result: unknown): string | undefined {
  const body = mcpObject(result);
  return typeof body?.id === "string" &&
    body.id.startsWith("agent_run_") &&
    typeof body.status === "string" &&
    STILL_RUNNING.has(body.status)
    ? body.id
    : undefined;
}

/**
 * What this search did, at completion. The role's count and the people behind it are not repeated
 * here: they come from one live read, recruiting_candidates request_state (big-ask plays 12-08:
 * per-notice snapshots of the count disagreed with later reads and with each other).
 */
export function completedSearchFacts(
  rows: readonly { candidateKey: string; alreadyInPool: boolean }[],
  progress: RecruitingRequestProgress,
  savedProfiles: ReadonlySet<string> = new Set(),
) {
  const people = new Map(rows.map(row => [row.candidateKey, row]));
  const added = [...people.values()].filter(row => !row.alreadyInPool);
  return { added: added.length, alreadySaved: people.size - added.length,
    roleShortlisted: progress.shortlistedCount, budgetStatus: recruitingSearchBudgetStatus(progress.searchBudget),
    addedPeople: added.map(person => ({ candidateKey: person.candidateKey,
      fullProfileSaved: savedProfiles.has(person.candidateKey) })) };
}

export function recruitingCompletionMessage(
  completion: ReturnType<typeof completedSearchFacts> | undefined,
  fulfilledInResults: boolean,
  asked: string,
) {
  // Facts only: how to present a returned batch lives in the role's skills.
  const next = fulfilledInResults ? "The requested number is met in Results." : "";
  const saved = completion ? `Committed Results: ${JSON.stringify(completion)}. This search added ${completion.added} people to Results, all available to open now. roleShortlisted is the role’s actual shortlist. Ending an authorized run does not imply a spent ceiling. ` : "";
  return `${saved}The role's current count and the people it covers are in recruiting_candidates request_state. Use the recruiter's own language in the original message below for any reply. Follow that request for any other deliverable. ${next}

${asked}`;
}

/** The recruiter's own words for a request, as delivered to the role. */
export async function recruiterRequestText(tx: Prisma.TransactionClient, threadId: string, requestId: string) {
  const request = await tx.message.findFirst({
    where: {
      threadId,
      role: "user",
      botId: null,
      externalTranscriptFor: null,
      OR: [
        { id: requestId },
        { clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(requestId)) },
      ],
    },
    select: { blocks: true },
  });
  return ((request?.blocks ?? []) as MessageBlock[]).flatMap(block =>
    block.kind === "text" ? [block.text] : []).join("\n");
}

export function recruitingAgentRunEndedPrompt(agentRunId: string, status: string): string {
  // Facts only, like a background-task notification: what to do with it is the skill's.
  return `Your people-search agent run ${agentRunId} has ended at the provider with status ${status}. Nobody asked for this message: it is a notice about your own work.`;
}

/** A saved provider answer: the executor keeps it whole or under providerResult. */
function providerResult(saved: unknown): unknown {
  return saved !== null && typeof saved === "object" && "providerResult" in saved
    ? (saved as { providerResult: unknown }).providerResult
    : saved;
}

/** Whether the bot still belongs to the conversation. */
export async function memberOf(
  prisma: PrismaClient,
  thread: { botId: string | null; groupId: string | null },
  botId: string,
): Promise<boolean> {
  if (!thread.groupId) return thread.botId === botId;
  const member = await prisma.chatGroupMember.findFirst({
    where: { groupId: thread.groupId, botId, bot: { archivedAt: null } },
    select: { botId: true },
  });
  return Boolean(member);
}

async function lockSearchRole(
  tx: Prisma.TransactionClient,
  thread: { id: string; userId: string; spaceId: string },
  roleId: string,
) {
  const locked = await tx.$queryRaw<
    Array<{ id: string }>
  >`SELECT r.id FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId" AND t."activeRecruitingRoleId"=r.id
      WHERE r.id=${roleId} AND t.id=${thread.id} AND t."userId"=${thread.userId}
        AND t."spaceId"=${thread.spaceId} AND r."archivedAt" IS NULL FOR NO KEY UPDATE OF r,t`;
  return locked.length > 0;
}

/** The request's existing creation receipt owns both the native event cursor and its preview.
 * A concurrent observer can advance it just once; a stopped or replaced request cannot. */
async function observeSearchProgress(
  prisma: PrismaClient,
  thread: { id: string; userId: string; spaceId: string },
  botId: string,
  bound: ExaRunBinding,
  readEvents: typeof readPeopleSearchEvents,
) {
  const original = await prisma.externalEffect.findFirst({
    where: {
      idempotencyKey: bound.creationKey,
      spaceId: thread.spaceId,
      recruitingExaSource: true,
      run: { threadId: thread.id, userId: thread.userId, botId },
    },
    select: { id: true, result: true },
  });
  if (!original) return;
  const saved = (original.result as { recruitingSearchPreview?: PeopleSearchPreview } | null)
    ?.recruitingSearchPreview;
  // Older active receipts have only a count. Rebuild their identities from this same stored run.
  const previous = saved && Array.isArray(saved.eventIds) ? saved : null;
  const next = await readEvents(bound.runId, previous);
  if (!next) return;
  // One compare-and-set statement, no role or conversation lock: the preview is progress only,
  // the update names the active request and the previous preview, and the change event is one
  // statement of its own (stage round K 12-09: this 5 s observer held the role row while waiting
  // for the conversation row, and every recruiting tool's role guard queued behind it, up to 12 s).
  const changed =
    await prisma.$executeRaw`UPDATE external_effects e SET result=jsonb_set(e.result,'{recruitingSearchPreview}',${JSON.stringify(next)}::jsonb)
    FROM recruiting_search_requests q, recruiting_roles r, threads t
    WHERE e.id=${original.id} AND e."spaceId"=${thread.spaceId} AND e.status='completed'
      AND r.id=${bound.roleId} AND r."archivedAt" IS NULL AND t.id=${thread.id}
      AND t."activeRecruitingRoleId"=r.id AND r."sourceThreadId"=t.id
      AND t."userId"=${thread.userId} AND t."spaceId"=${thread.spaceId}
      AND q."roleId"=r.id AND q."sourceMessageId"=${bound.requestId}
      AND q."activeSearchKey"=e."idempotencyKey" AND q."stoppedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM recruiting_search_requests newer
        WHERE newer."roleId"=q."roleId" AND newer."sourceSeq">q."sourceSeq")
      AND e.result #>> '{recruitingSearchBinding,runId}'=${bound.runId}
      AND NOT (e.result ? 'recruitingTerminalEffectId')
      AND (e.result -> 'recruitingSearchPreview') IS NOT DISTINCT FROM ${saved ? JSON.stringify(saved) : null}::jsonb`;
  if (
    changed &&
    (next.sources !== (previous?.sources ?? 0) || (next.started && !previous?.started))
  ) {
    return appendEvent(prisma, {
      spaceId: thread.spaceId,
      threadId: thread.id,
      botId,
      type: "recruiting.changed",
      payload: { roleId: bound.roleId },
    });
  }
}

type ReadObservation = {
  lastStatus: string;
  lastConfirmedAt: string;
  checkedAt: string;
  attempts?: number;
  issue?: RecruitingSearchReadIssue;
};

const readIssueDescription = {
  access: "Service access to the original search needs to be restored by the operator.",
  unknown_run:
    "The service could not locate the original search. The operator can verify its reference.",
  unrecognized:
    "The service response could not verify the original search. The operator can check the receipt.",
  rate_limited: "The service is limiting status checks.",
  temporary: "The original search status is temporarily unavailable.",
} satisfies Record<RecruitingSearchReadIssue["reason"], string>;

function failedObservation(
  body: Record<string, unknown> | undefined,
  transportFailure: boolean,
  previous: ReadObservation | undefined,
  lastStatus: string,
  lastConfirmedAt: string,
  now: number,
): ReadObservation {
  const http = typeof body?.status === "number" ? body.status : undefined;
  const reason: RecruitingSearchReadIssue["reason"] =
    body?.credentialMissing === true || http === 401 || http === 403
      ? "access"
      : http === 404 || http === 410
        ? "unknown_run"
        : http === 429
          ? "rate_limited"
          : transportFailure || http === 408 || (http !== undefined && http >= 500)
            ? "temporary"
            : "unrecognized";
  const attempts = previous?.issue?.reason === reason ? (previous.attempts ?? 0) + 1 : 1;
  const firstDelay = reason === "temporary" ? 15_000 : reason === "rate_limited" ? 60_000 : 900_000;
  let retryAt = now + Math.min(3_600_000, firstDelay * 2 ** Math.min(attempts - 1, 8));
  if (typeof body?.retryAfter === "string") {
    const value = body.retryAfter.trim();
    const requested = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
    if (Number.isFinite(new Date(requested).getTime())) retryAt = Math.max(retryAt, requested);
  }
  return {
    lastStatus,
    lastConfirmedAt,
    checkedAt: new Date(now).toISOString(),
    attempts,
    issue: { reason, lastStatus, lastConfirmedAt, retryAt: new Date(retryAt).toISOString() },
  };
}

/** The creation receipt owns the last read. Concurrent jobs cannot count the same
 * failure twice or announce an old read after a stop, replacement or terminal receipt. */
async function recordSearchRead(
  prisma: PrismaClient,
  key: { spaceId: string; userId: string; threadId: string; botId: string },
  bound: ExaRunBinding,
  previous: ReadObservation | undefined,
  next: ReadObservation,
  ended: boolean,
): Promise<{ saved: true; seq?: number; sessionId?: string } | undefined> {
  // Each poll records its read with one compare-and-set statement and no lock; only a read that
  // changes what the role was told takes the role and conversation for its notice.
  if (!(await uncollectedRecruitingSearches(prisma, 1, bound.creationKey)).length) return;
  const changed = await prisma.$executeRaw`UPDATE external_effects e SET result=jsonb_set(result,
      '{recruitingSearchRead}', ${JSON.stringify(next)}::jsonb)
      FROM runs r WHERE e."idempotencyKey"=${bound.creationKey} AND e."runId"=r.id
        AND e."spaceId"=${key.spaceId} AND r."threadId"=${key.threadId} AND r."botId"=${key.botId}
        AND r."userId"=${key.userId} AND e."recruitingExaSource" AND e.status='completed'
        AND e.result#>>'{recruitingSearchBinding,runId}'=${bound.runId}
        AND NOT e.result ? 'recruitingTerminalEffectId' AND NOT e.result ? 'recruitingCollectionEffectId'
        AND (e.result->'recruitingSearchRead') IS NOT DISTINCT FROM ${previous ? JSON.stringify(previous) : null}::jsonb`;
  if (!changed) return;
  if (previous?.issue?.reason === next.issue?.reason || ended) return { saved: true };
  return prisma.$transaction(async (tx) => {
    if (!(await lockSearchRole(tx, { ...key, id: key.threadId }, bound.roleId))) return;
    if (!(await uncollectedRecruitingSearches(tx, 1, bound.creationKey)).length) return;
    const event = await appendEventInTransaction(tx, {
      ...key,
      type: "recruiting.changed",
      payload: { roleId: bound.roleId },
    });
    const text = next.issue
      ? `${readIssueDescription[next.issue.reason]} Its last confirmed status was ${next.lastStatus}. The next automatic check of the same search is scheduled for ${next.issue.retryAt}.`
      : `Status checks resumed on the original search. Its confirmed status is ${next.lastStatus}.`;
    const submitted = await submitConversationWakeOnce(tx, key, {
      kind: "followUp",
      trigger: "recruiting_research" satisfies RunTrigger,
      payload: {
        text: `${text} The role's current count is in recruiting_candidates request_state. Update the recruiter on this existing request.`,
        internal: true,
        wakeKey: `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${bound.runId}:read:${next.checkedAt}:${next.issue?.reason ?? "recovered"}`,
        ...(bound.requestId ? { recruitingRequestId: bound.requestId } : {}),
      },
    });
    return { saved: true, seq: event.seq, sessionId: submitted?.sessionId };
  });
}

export async function waitForRecruitingAgentRun(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    events: Pick<ThreadEvents, "wakeSessions">;
    artifacts?: ArtifactStore;
    /** Reads the run once at the provider. */
    readRun?: (agentRunId: string) => Promise<unknown>;
    readEvents?: typeof readPeopleSearchEvents;
    notify?: ThreadEvents["notify"];
    /**
     * Waits out the poll interval inside the job, so the next read starts on time: a job queued
     * for later starts only at the worker's next idle poll, up to 10 s after it was due (stage
     * 12-08: a finished search was read 16 s late). Without it the next read is queued for later.
     */
    pace?: (ms: number) => Promise<void>;
  },
  payload: BackgroundJobPayloads["recruiting_agent_run.wait"],
  now = Date.now(),
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("recruiting.agent_run_wait.skipped", { ...payload, reason });
  const thread = await deps.prisma.thread.findUnique({
    where: { id: payload.threadId },
    select: { id: true, spaceId: true, userId: true, botId: true, groupId: true },
  });
  if (!thread) return skipped("no thread");
  // The recruiter stopped this search: nobody follows it any more.
  if (await workEstimateCancelled(deps.prisma, thread.spaceId, payload.agentRunId))
    return skipped("stopped");
  if (!(await memberOf(deps.prisma, thread, payload.botId))) {
    await finishWorkEstimate(deps.prisma, thread.spaceId, payload.agentRunId);
    return skipped("not a member");
  }
  // The provider's answers to this conversation's agent_run calls, newest first: the newest
  // says whether the agent already collected the run.
  const effects = await deps.prisma.externalEffect.findMany({
    where: {
      spaceId: thread.spaceId,
      status: "completed",
      AND: [
        {
          OR: [
            { createdAt: { gte: new Date(now - RECRUITING_SEARCH_WAIT_MS) } },
            { result: { path: ["recruitingSearchBinding", "runId"], equals: payload.agentRunId } },
          ],
        },
      ],
      run: { threadId: thread.id, userId: thread.userId, botId: payload.botId },
      OR: [["2", "route"], ["3"]].map((path) => ({
        request: { path: [...path, "toolName"], equals: "agent_run" },
      })),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      result: true,
      idempotencyKey: true,
      recruitingExaSource: true,
      updatedAt: true,
    },
  });
  const latest = effects.find(
    (effect) => mcpObject(providerResult(effect.result))?.id === payload.agentRunId,
  );
  if (!latest) {
    await finishWorkEstimate(deps.prisma, thread.spaceId, payload.agentRunId);
    return skipped("no answer");
  }
  const saved = providerResult(latest.result);
  const binding = ExaRunBinding.safeParse(
    (saved as { recruitingSearchBinding?: unknown } | null)?.recruitingSearchBinding,
  ).data;
  const terminal = peopleSearchRunEnded(mcpObject(saved)?.status);
  const bound = binding?.runId === payload.agentRunId ? binding : undefined;
  const discovery = bound?.requestId && !bound.candidateKeys.length ? bound : undefined;
  const creation =
    bound &&
    effects.find(
      (effect) => effect.recruitingExaSource && effect.idempotencyKey === bound.creationKey,
    );
  // A collected search whose people still await a language check is looked at again at its own
  // time, like a read issue's retryAt, instead of on every sweep (stage round M 12-09: 755
  // re-collections in 40 minutes, p50 7 s each).
  const deliveryCheck = (creation?.result as { recruitingDeliveryCheck?: DeliveryCheck } | null)
    ?.recruitingDeliveryCheck;
  if (terminal && deliveryCheck && Date.parse(deliveryCheck.at) > now) {
    await deps.jobs.enqueue(recruitingAgentRunWaitJob(payload, new Date(deliveryCheck.at)));
    return skipped("delivery check scheduled");
  }
  // Every bound run, a discovery search or a re-check of named people, is collected by this job
  // once it ends; a re-check is not a discovery, so it must not wait for its stored status.
  const outstanding = bound
    ? (await uncollectedRecruitingSearches(deps.prisma, 1, bound.creationKey)).length > 0
    : false;
  if (discovery && !outstanding) return skipped("stopped or collected");
  const recoverTerminal = terminal && outstanding;
  if (!runningAgentRunId(saved) && !recoverTerminal) {
    await finishWorkEstimate(deps.prisma, thread.spaceId, payload.agentRunId);
    return skipped("finished");
  }
  const readRun =
    deps.readRun ?? ((agentRunId: string) => callPeopleSearchRun({ runId: agentRunId }));
  const previous = (creation?.result as { recruitingSearchRead?: ReadObservation } | null)
    ?.recruitingSearchRead;
  const again = (when = now + RECRUITING_AGENT_RUN_POLL_MS) =>
    deps.jobs.enqueue(recruitingAgentRunWaitJob(payload, new Date(when)));
  if (!recoverTerminal && previous?.issue && Date.parse(previous.issue.retryAt) > now) {
    await again(Date.parse(previous.issue.retryAt));
    return;
  }
  const read = recoverTerminal
    ? saved
    : await readRun(payload.agentRunId).catch((error: unknown) => {
        getLogger().warn("recruiting.agent_run_wait.read_failed", {
          ...payload,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
  const body = mcpObject(read);
  const status = typeof body?.status === "string" ? body.status : undefined;
  const valid =
    status &&
    body?.id === payload.agentRunId &&
    (STILL_RUNNING.has(status) || peopleSearchRunEnded(status));
  const ended = Boolean(valid && peopleSearchRunEnded(status));
  const key = {
    spaceId: thread.spaceId,
    userId: thread.userId,
    threadId: thread.id,
    botId: payload.botId,
  };
  if (creation && bound && !recoverTerminal) {
    const lastStatus =
      previous?.lastStatus ?? String(mcpObject(providerResult(creation.result))?.status);
    const checkedAt = new Date(now).toISOString();
    const observation: ReadObservation = valid
      ? { lastStatus: status, lastConfirmedAt: checkedAt, checkedAt }
      : failedObservation(
          (read as { isError?: boolean } | null)?.isError ? body : undefined,
          read === undefined,
          previous,
          lastStatus,
          previous?.lastConfirmedAt ?? creation.updatedAt.toISOString(),
          now,
        );
    const notice = await recordSearchRead(deps.prisma, key, bound, previous, observation, ended);
    if (!notice && !ended) return skipped("superseded read");
    if (notice?.seq !== undefined) await deps.notify?.(thread.id, notice.seq);
    if (notice?.sessionId) await deps.events.wakeSessions([notice.sessionId]);
    if (observation.issue) {
      await again(Date.parse(observation.issue.retryAt));
      return;
    }
  }
  if (!valid) {
    if (read !== undefined)
      getLogger().warn("recruiting.agent_run_wait.read_refused", { ...payload });
    await again();
    return;
  }
  let overdue: { id: string; due: number; deadline: string } | undefined;
  if (!ended) {
    await again();
    if (discovery && deps.readEvents) {
      try {
        const event = await observeSearchProgress(
          deps.prisma,
          thread,
          payload.botId,
          discovery,
          deps.readEvents,
        );
        if (event) await deps.notify?.(thread.id, event.seq);
      } catch (error) {
        getLogger().warn("recruiting.agent_run_wait.preview_unavailable", {
          agentRunId: payload.agentRunId,
          error: String(error),
        });
      }
    }
    // The read queued above stays as the fallback if this process stops while pacing.
    const readOnTime = async () => {
      if (!deps.pace) return;
      await deps.pace(Math.max(0, now + RECRUITING_AGENT_RUN_POLL_MS - Date.now()));
      await again(Date.now());
    };
    const estimate = await readWorkEstimate(deps.prisma, thread.spaceId, payload.agentRunId);
    if (!estimate?.estimateMs || estimate.reported) return readOnTime();
    const due = countdownReportDue(estimate, now);
    if (!due) return readOnTime();
    overdue = {
      id: estimate.id,
      due,
      deadline: new Date(Date.parse(estimate.startedAt) + estimate.estimateMs).toISOString(),
    };
  }
  const prefix = `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${payload.agentRunId}:`;
  const observed =
    ended && bound && outstanding && deps.artifacts
      ? await observeRecruitingTerminal(
          deps.prisma,
          { kind: "worker", artifacts: deps.artifacts, jobs: deps.jobs },
          key,
          bound.creationKey,
          payload.agentRunId,
          read,
        )
      : undefined;
  const originalKey =
    prefix + (recoverTerminal && !observed ? `collect:${latest.id}` : ended ? "ended" : "overdue");
  const text = overdue
    ? `The original estimate for your people search ${payload.agentRunId} expired at ${overdue.deadline}. At ${new Date(now).toISOString()} the provider still reported ${status}. No new ETA was supplied. This is a progress observation about your work; a later completion supersedes it.`
    : recruitingAgentRunEndedPrompt(payload.agentRunId, status);
  let skipReason = "already woken";
  /** Told, nothing verified waiting, but some people still await a language check. */
  let evidenceOut = false;
  const sessionId = await deps.prisma.$transaction(async (tx) => {
    // Stop can commit while the provider's GET is in flight. The thread row lock serializes this
    // notice with it, and with the recruiter's own messages, so it is taken only for the short
    // tail: the role's request facts are read first (round I 12-09: a recruiter's message waited
    // 11 s behind a completion that held the lock while it computed them).
    let locked = false;
    const lockThread = async () => {
      if (locked) return true;
      locked = true;
      await tx.thread.updateMany({
        where: { id: thread.id, spaceId: thread.spaceId },
        data: { nextEventSeq: { increment: 0 } },
      });
      if (
        bound &&
        (discovery || observed) &&
        !(await uncollectedRecruitingSearches(tx, 1, bound.creationKey)).length
      )
        return false;
      const roleId = discovery?.roleId ?? bound?.roleId;
      const requestId = discovery?.requestId ?? bound?.requestId;
      if (
        (discovery || observed) &&
        roleId &&
        requestId &&
        (await tx.recruitingSearchRequest.count({
          where: { roleId, sourceMessageId: requestId, stoppedAt: { not: null } },
        }))
      ) {
        skipReason = "request stopped or replaced";
        return false;
      }
      return true;
    };
    if (overdue && !(await lockThread())) return null;
    if (overdue) {
      if (
        await tx.sessionInput.findFirst({
          where: {
            session: { threadId: thread.id, botId: payload.botId },
            payload: { path: ["wakeKey"], equals: `${prefix}ended` },
          },
          select: { id: true },
        })
      )
        return null;
      // A parked approval keeps its place. The next poll can report if the search is
      // still running after the decision; a completed search gets only its final notice.
      if (
        await tx.run.findFirst({
          where: { threadId: thread.id, botId: payload.botId, status: "waiting_input" },
          select: { id: true },
        })
      )
        return null;
      const updated = await tx.externalEffect.updateMany({
        where: { id: overdue.id, status: "running" },
        data: { result: { reported: overdue.due } },
      });
      if (!updated.count) return null;
    }
    let fulfilledInResults = false;
    // A delivered notice is offered again only while verified people from the role's searches
    // remain unshown in its chat (big-ask play 12-08: completed notices about pending people were
    // re-sent every two minutes until the target was met, and the role answered each "nothing new").
    let verifiedUnshown = false;
    // People whose language check is still out can become verified later; nothing announces that,
    // so only a search without them is finished for good once its notice has nothing new.
    let awaitingEvidence = true;
    let deliveryText = text;
    let completion: ReturnType<typeof completedSearchFacts> | undefined;
    if (observed && discovery?.requestId && status === "completed") {
      const role = { ...key, roleId: discovery.roleId };
      const facts = (await roleRequestFacts(tx, role, [role.roleId])).get(role.roleId);
      if (!facts || facts.progress.requestId !== discovery.requestId || facts.progress.stopped) {
        skipReason = "request stopped or replaced";
        return null;
      }
      fulfilledInResults = facts.calibrated && facts.progress.remaining === 0;
      verifiedUnshown = facts.qualifiedAwaiting.size > 0;
      awaitingEvidence = facts.awaitingLanguageChecks > 0;
      const asked = await recruiterRequestText(tx, thread.id, discovery.requestId);
      if (observed.rows) {
        // Whether each person's full profile is already saved (the search's own page saves them),
        // so the role does not tell the recruiter a profile is missing (ref-18).
        const saved = await tx.recruitingSavedProfile.findMany({
          where: { spaceId: key.spaceId, ownerUserId: key.userId,
            personKey: { in: observed.rows.map((row) => row.candidateKey) } },
          select: { personKey: true },
        });
        completion = completedSearchFacts(observed.rows, facts.progress,
          new Set(saved.map((row) => row.personKey)));
      }
      deliveryText = recruitingCompletionMessage(completion, fulfilledInResults, asked);
      if (
        !fulfilledInResults &&
        !completion?.added &&
        !facts.progress.searchDelivery &&
        !facts.progress.activeSearchRunId
      ) {
        // The source is collected and has no publishable people. The open request can continue
        // through its ordinary discovery gate, including its calibration and budget checks.
        if (!(await lockThread())) return null;
        return continueRoleDiscovery(
          tx,
          role,
          "collected:" + discovery.creationKey,
          discovery.requestId,
        );
      }
    } else if (observed && bound?.requestId && bound.candidateKeys.length && status === "completed") {
      // A collected re-check carries the same request facts as a collected discovery: the count
      // under the current requirements and the recruiter's original message.
      const facts = (await roleRequestFacts(tx, key, [bound.roleId]))
        .get(bound.roleId);
      if (facts)
        deliveryText = `${text} Re-checked people, as saved in Results: ${JSON.stringify(
          bound.candidateKeys.map((candidateKey) => ({
            candidateKey,
            qualification: facts.candidates.get(candidateKey)?.state ?? "unknown",
            unconfirmedRequirements: facts.openRequirements.get(candidateKey) ?? [],
          })),
        )}. ${recruitingCompletionMessage(
          undefined,
          facts.calibrated && facts.progress.remaining === 0,
          await recruiterRequestText(tx, thread.id, bound.requestId),
        )}`;
    }
    if ((discovery || observed) && !(await lockThread())) return null;
    const wakeKey =
      observed && bound
        ? await nextTerminalDeliveryKey(
            tx,
            key,
            originalKey,
            new Date(now),
            new Date(bound.createdAt),
            !fulfilledInResults && verifiedUnshown,
          )
        : originalKey;
    if (wakeKey === undefined) {
      skipReason = "no eligible terminal redelivery";
      return null;
    }
    const submitted =
      wakeKey === null
        ? null
        : await submitConversationWakeOnce(tx, key, {
            kind: "followUp",
            trigger: "recruiting_research" satisfies RunTrigger,
            payload: {
              text: deliveryText,
              internal: true,
              wakeKey,
              ...(observed ? { recruitingTerminalKey: originalKey } : {}),
              ...(completion ? { recruitingSearchCompletion: completion } : {}),
              ...(binding?.requestId ? { recruitingRequestId: binding.requestId } : {}),
            },
          });
    if (submitted && observed && bound && deliveryCheck)
      await tx.$executeRaw`UPDATE external_effects SET result=result - 'recruitingDeliveryCheck'
        WHERE "idempotencyKey"=${bound.creationKey} AND "spaceId"=${key.spaceId}`;
    if (observed && discovery && (status === "cancelled" || status === "failed"))
      await settleRecruitingSearchReceipt(tx, key, discovery, observed.effectId, false);
    // The role holds this notice already: acknowledged, or its input is already queued.
    const told = wakeKey === null || !submitted;
    if (told && !verifiedUnshown && awaitingEvidence && observed && discovery) evidenceOut = true;
    if (told && !verifiedUnshown && !awaitingEvidence && observed && discovery) {
      // The role was told, nothing verified is waiting for its chat and no evidence is still out:
      // this search is finished and leaves the sweep (stage round M 12-09: such searches were
      // collected again on every pass, 755 jobs in 40 minutes, holding conversation rows).
      await tx.$executeRaw`UPDATE external_effects SET result=result || '{"recruitingDeliverySettled":true}'::jsonb
        WHERE "idempotencyKey"=${discovery.creationKey} AND "spaceId"=${key.spaceId}`;
    }
    if ((submitted || wakeKey === null) && fulfilledInResults && observed && discovery) {
      await settleRecruitingSearchReceipt(tx, key, discovery, observed.effectId, true);
      await tx.$executeRaw`UPDATE external_effects SET result=result || '{"recruitingTargetMetInResults":true}'::jsonb
        WHERE "idempotencyKey"=${discovery.creationKey} AND result->>'recruitingCollectionEffectId'=${observed.effectId}`;
    }
    return submitted?.sessionId ?? null;
  });
  if (!sessionId) {
    // A language check result announces nothing, so a search waiting on one is looked at again.
    if (evidenceOut && bound) {
      const attempts = (deliveryCheck?.attempts ?? 0) + 1;
      const next: DeliveryCheck = {
        at: new Date(
          now + Math.min(DELIVERY_CHECK_MAX_MS, DELIVERY_CHECK_FIRST_MS * 2 ** (attempts - 1)),
        ).toISOString(),
        attempts,
      };
      await deps.prisma.$executeRaw`UPDATE external_effects
        SET result=jsonb_set(result,'{recruitingDeliveryCheck}',${JSON.stringify(next)}::jsonb)
        WHERE "idempotencyKey"=${bound.creationKey} AND "spaceId"=${thread.spaceId}`;
      await deps.jobs.enqueue(recruitingAgentRunWaitJob(payload, new Date(next.at)));
    }
    return skipped(skipReason);
  }
  getLogger().info("recruiting.agent_run_wait.woken", { ...payload, status, sessionId });
  // The session sweep drives a session whose input was not taken after a lost wake.
  await deps.events.wakeSessions([sessionId]);
}

/** After a lost POST response only the provider's exact server-issued dispatch token may finish
 * the native effect. An unidentifiable run remains uncertain and cannot admit another creation. */
export async function reconcileRecruitingSearchDispatches(
  prisma: PrismaClient,
  now: Date,
  batchSize: number,
  lookup = lookupPeopleSearchCreations,
) {
  const pending = await prisma.$queryRaw<
    Array<{ id: string; token: string; binding: unknown }>
  >(Prisma.sql`
    SELECT id, result #>> '{pendingRecruitingSearch,token}' AS token,
           result #> '{pendingRecruitingSearch,binding}' AS binding
    FROM external_effects WHERE status IN ('executing','uncertain') AND result ? 'pendingRecruitingSearch'
      AND COALESCE(result->>'recruitingDispatchCheckedAt','') < ${new Date(now.getTime() - 120_000).toISOString()}
      AND "updatedAt" < ${new Date(now.getTime() - 120_000)}
    ORDER BY "updatedAt",id LIMIT ${batchSize}`);
  const valid = pending.flatMap((row) => {
    const binding = ExaRunBinding.omit({ runId: true }).safeParse(row.binding).data;
    return binding && row.token ? [{ ...row, binding }] : [];
  });
  if (!valid.length) return;
  // A dead worker cannot establish whether its POST landed. Even if the provider list is
  // unavailable, role progress must report that uncertainty until a receipt resolves it.
  await prisma.externalEffect.updateMany({
    where: { id: { in: valid.map((row) => row.id) }, status: "executing" },
    data: { status: "uncertain" },
  });
  const earliest = Math.min(...valid.map((row) => Date.parse(row.binding.createdAt)));
  const found = await lookup(
    valid.map((row) => row.token),
    new Date(earliest - 300_000),
  );
  for (const row of valid) {
    const run = found.get(row.token);
    if (!run) {
      await prisma.$executeRaw`UPDATE external_effects SET status='uncertain',
        result=result || jsonb_build_object('recruitingDispatchCheckedAt', ${now.toISOString()}::text),
        "updatedAt"=CURRENT_TIMESTAMP WHERE id=${row.id} AND status IN ('executing','uncertain')
        AND result #>> '{pendingRecruitingSearch,token}'=${row.token}`;
      continue;
    }
    const receipt = {
      content: [{ type: "text", text: JSON.stringify(run) }],
      isError: false,
      recruitingSearchBinding: { ...row.binding, runId: run.id },
    };
    await prisma.$executeRaw`UPDATE external_effects SET status='completed', result=${JSON.stringify(receipt)}::jsonb,
      "updatedAt"=CURRENT_TIMESTAMP WHERE id=${row.id} AND status IN ('executing','uncertain')
      AND result #>> '{pendingRecruitingSearch,token}'=${row.token}`;
  }
}

/** Re-arms the follow-up of every search still running, from the reconciler. Idempotent. */
export async function rearmRecruitingAgentRunWaits(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  now: Date,
  batchSize: number,
): Promise<number> {
  await wakeUnsubmittedRecruitingSearches(deps.prisma, now, batchSize);
  await reconcileRecruitingSearchDispatches(deps.prisma, now, batchSize).catch((error) =>
    getLogger().warn("search dispatch reconciliation failed", { error: String(error) }),
  );
  const [estimates, receipts] = await Promise.all([
    runningSearchEstimates(deps.prisma, now, batchSize),
    uncollectedRecruitingSearches(deps.prisma, batchSize, undefined, now),
  ]);
  const waiting = new Map([...estimates, ...receipts].map((item) => [item.agentRunId, item]));
  for (const payload of waiting.values())
    await deps.jobs
      .enqueue({ ...recruitingAgentRunWaitJob(payload, now), keepExisting: true })
      .catch((error) => {
        getLogger().warn("search follow-up not re-armed", { error: String(error) });
      });
  return waiting.size;
}

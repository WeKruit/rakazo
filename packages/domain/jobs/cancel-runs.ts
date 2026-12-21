import { ACTIVE_RUN_STATUSES, AUTOMATION_RUN_TRIGGERS, ONCE_ROUTINE_CRON } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { submitSessionInput } from "../conversations/conversation-session.js";
import { nativeRecruiterNoncePrefix } from "@rakazo/db";
import { stopRoleDiscovery } from "../search/recruiting-request-progress.js";

/**
 * A request another conversation sent: its block names the conversation it returns to (a
 * request message holds that one block).
 */
export const DELEGATED_FROM_ANOTHER_CONVERSATION = {
  blocks: { path: ["0", "returnThreadId"], string_starts_with: "" },
} satisfies Prisma.MessageWhereInput;

/** The run row's mark for a turn the person stopped (Stop with no run named). */
export const STOPPED_TURN = "turn_stopped";

export function threadStopRunWhere(
  threadId: string,
  runId?: string,
  scope: "turn" | "all" = "turn",
): Prisma.RunWhereInput {
  return {
    threadId,
    ...(runId !== undefined
      ? { id: runId }
      : scope === "turn"
        ? {
            OR: [
              {
                trigger: { notIn: [...AUTOMATION_RUN_TRIGGERS] },
                NOT: {
                  sourceMessage: { is: { blocks: { array_contains: [{ kind: "handoff" }] } } },
                },
              },
              // Work handed over from the recruiter's own conversation is their turn too.
              {
                trigger: "bot_message",
                sourceMessage: {
                  is: {
                    OR: [
                      DELEGATED_FROM_ANOTHER_CONVERSATION,
                      { role: "user", threadId, clientNonce: { startsWith: nativeRecruiterNoncePrefix } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    status: { in: [...ACTIVE_RUN_STATUSES] },
  };
}

/**
 * Stop the live runs that are operations of an agent session: each run gets a `stop` input that
 * names it, which its session's owner turns into an abort of exactly that operation (or ends the
 * row when no lane runs it); the run ends through its own projection. Returns the sessions to
 * wake after commit and the runs that belong to no session.
 */
export async function submitStopInputsInTransaction(
  tx: Pick<Prisma.TransactionClient, "conversationSession" | "$queryRaw" | "$executeRaw">,
  runs: ReadonlyArray<{ id: string; threadId: string; botId: string }>,
  trigger: string,
): Promise<{ sessionIds: string[]; unowned: string[] }> {
  if (runs.length === 0) return { sessionIds: [], unowned: [] };
  const sessions = await tx.conversationSession.findMany({
    where: { OR: runs.map((run) => ({ threadId: run.threadId, botId: run.botId })) },
    select: { id: true, threadId: true, botId: true },
  });
  const sessionOf = (run: { threadId: string; botId: string }) =>
    sessions.find((session) => session.threadId === run.threadId && session.botId === run.botId);
  const stopped = new Set<string>();
  const unowned: string[] = [];
  for (const run of runs) {
    const session = sessionOf(run);
    if (!session) {
      unowned.push(run.id);
      continue;
    }
    stopped.add(session.id);
    await submitSessionInput(tx, {
      sessionId: session.id,
      kind: "stop",
      trigger,
      payload: { text: "", runId: run.id },
    });
  }
  return { sessionIds: [...stopped], unowned };
}

/** The caller selects authorized runs and owns the surrounding transaction and cleanup. */
export async function cancelRunsInTransaction(
  tx: Pick<Prisma.TransactionClient, "run">,
  runs: ReadonlyArray<{ id: string }>,
  cancelledAt: Date,
): Promise<void> {
  if (runs.length === 0) return;
  const runIds = runs.map((run) => run.id);
  await tx.run.updateMany({
    where: { id: { in: runIds } },
    data: { status: "cancelled", completedAt: cancelledAt },
  });
}

const SEARCH_ESTIMATE_PREFIX = "work_estimate:";

/**
 * Marks the people searches still running for these runs as cancelled, so nobody collects them,
 * and returns their provider run ids: the caller cancels them at the provider once this commits.
 */
export async function cancelRunningSearchesInTransaction(
  tx: Pick<Prisma.TransactionClient, "externalEffect">,
  spaceId: string,
  run: Prisma.RunWhereInput,
): Promise<string[]> {
  const rows = await tx.externalEffect.updateManyAndReturn({
    where: { kind: "work_estimate", status: "running", spaceId, run: { is: run } },
    data: { status: "cancelled" },
    select: { idempotencyKey: true },
  });
  return rows.flatMap(({ idempotencyKey }) => {
    const id = idempotencyKey?.startsWith(SEARCH_ESTIMATE_PREFIX)
      ? idempotencyKey.slice(SEARCH_ESTIMATE_PREFIX.length)
      : "";
    return id.startsWith("agent_run_") ? [id] : [];
  });
}

/**
 * Stopping a whole conversation also ends what would continue it later: a people search's
 * follow-ups, one-shot reminders and cloud agents. The stop button and the agent's own stop
 * share it; the caller cancels the runs, holds the thread lock and cancels the returned searches
 * at the provider after commit.
 */
export async function endThreadWorkInTransaction(
  tx: Pick<
    Prisma.TransactionClient,
    "externalEffect" | "run" | "routine" | "cloudAgent" | "$queryRaw"
  >,
  scope: {
    spaceId: string;
    userId: string;
    threadId: string;
    /** The agent's stop ends the work, not a reminder the person set. */
    keepReminders?: boolean;
  },
): Promise<{ searches: string[] }> {
  const boundSearches = await stopRoleDiscovery(tx, scope);
  const searches = await cancelRunningSearchesInTransaction(tx, scope.spaceId, {
    threadId: scope.threadId,
    userId: scope.userId,
  });
  // Pending one-shot reminders are disarmed, not deleted.
  if (!scope.keepReminders)
    await tx.routine.updateMany({
      where: { threadId: scope.threadId, active: true, crons: { equals: [ONCE_ROUTINE_CRON] } },
      data: { active: false, nextRunAt: null },
    });
  await tx.cloudAgent.updateMany({
    where: {
      threadId: scope.threadId,
      spaceId: scope.spaceId,
      userId: scope.userId,
      status: "running",
    },
    data: { cancelRequested: true, version: { increment: 1 }, nextPollAt: new Date() },
  });
  return { searches: [...new Set([...boundSearches.searches, ...searches])] };
}

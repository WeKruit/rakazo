import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { type Prisma, type PrismaClient } from "@rakazo/db"
import { cancelRunningSearchesInTransaction, endThreadWorkInTransaction, stopRunsInTransaction, threadStopRunWhere } from "@rakazo/domain/jobs"
import { type ThreadEvents } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { SESSION_HOST_TIMING } from "@rakazo/agent/runtime/session-host";
import {
  cancelPeopleSearchRuns,
  type PeopleSearchCancelOutcome,
} from "@rakazo/providers/exa";

type Deps = { prisma: PrismaClient; events: Pick<ThreadEvents, "wakeSessions" | "notify"> };

/**
 * Stops every live run `where` selects through the stop button's path, conversation by
 * conversation: a session's run gets its `stop` input and its owner aborts it, so the call in
 * flight ends and its spend is recorded; only a run no session owns is cancelled here.
 *
 * `untilEnded` is for a caller that deletes the sessions next (deleting a bot, its group or the
 * conversation's history): it waits until the stopped runs have ended, for at most two session
 * lease renewals (a live owner hears a stop whose notify was lost within one), and logs the runs
 * still live when that runs out. Returns the ids of the runs it stopped.
 */
export async function stopRuns(
  deps: Deps,
  where: Prisma.RunWhereInput,
  by: { spaceId: string; userId: string },
  options: { untilEnded?: boolean } = {},
): Promise<string[]> {
  const live = {
    ...where,
    status: { in: [...ACTIVE_RUN_STATUSES] },
  } satisfies Prisma.RunWhereInput;
  const runs = await deps.prisma.run.findMany({
    where: live,
    select: { id: true, threadId: true },
  });
  for (const threadId of new Set(runs.map((run) => run.threadId)))
    await stopIn(deps, threadId, (tx) =>
      stopRunsInTransaction(
        tx,
        { ...live, threadId },
        { spaceId: by.spaceId, stoppedByUserId: by.userId, error: null },
      ),
    );
  const runIds = runs.map((run) => run.id);
  if (options.untilEnded && runIds.length) await untilRunsEnded(deps.prisma, runIds);
  return runIds;
}

const RUN_END_POLL_MS = 100;

/**
 * Waits until the messages a bot's sessions hold have started their runs, so a stop that follows
 * reaches them: a message joins the session's outbox first, and its run row is written when the
 * session's owner starts that run. Bounded by two session lease renewals, as `untilEnded`.
 */
export async function untilInputsStarted(prisma: PrismaClient, botId: string): Promise<void> {
  const deadline = Date.now() + 2 * SESSION_HOST_TIMING.renewMs;
  const since = new Date(Date.now() - 2 * SESSION_HOST_TIMING.renewMs);
  const waiting = async () => {
    const inputs = await prisma.sessionInput.findMany({
      where: {
        session: { botId },
        kind: { not: "stop" },
        OR: [{ deliveredAt: null }, { deliveredAt: { gte: since }, operationId: { not: null } }],
      },
      select: { deliveredAt: true, operationId: true },
    });
    if (inputs.some((input) => !input.deliveredAt)) return true;
    const runIds = [...new Set(inputs.flatMap((input) => input.operationId ?? []))];
    if (!runIds.length) return false;
    return (await prisma.run.count({ where: { id: { in: runIds } } })) < runIds.length;
  };
  while ((await waiting()) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, RUN_END_POLL_MS));
}

async function untilRunsEnded(prisma: PrismaClient, runIds: string[]) {
  const deadline = Date.now() + 2 * SESSION_HOST_TIMING.renewMs;
  const stillLive = () =>
    prisma.run.findMany({
      where: { id: { in: runIds }, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true },
    });
  let live = await stillLive();
  while (live.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RUN_END_POLL_MS));
    live = await stillLive();
  }
  if (live.length) getLogger().warn("stop.runs_still_live", { runIds: live.map((run) => run.id) });
}

/**
 * The agent's stop, the way Claude Code's TaskStop and Pi's abort end a task and the work it
 * started: the model hears the person ask to stop and calls this; code never reads the words.
 * It ends this conversation's other turns and the searches still running for it, the same as the
 * stop button, and the jobs this conversation gave out with the jobs they gave in turn (Workloop
 * job_cancel cancels a job's subtree). Work the recruiter started themselves in another
 * conversation is not a job of this one and keeps running (branch play s151: "别搜了" was answered
 * and the role's search kept reporting).
 */
export async function stopConversationWork(
  deps: Deps,
  run: { id: string; spaceId: string; userId: string; threadId: string },
) {
  const jobs = await openJobTree(deps.prisma, run.threadId);
  const own = await stopIn(deps, run.threadId, async (tx) => {
    const stops = await stopRunsInTransaction(
      tx,
      { ...threadStopRunWhere(run.threadId, undefined, "all"), id: { not: run.id } },
      { spaceId: run.spaceId, stoppedByUserId: run.userId, error: null },
    );
    const ended = await endThreadWorkInTransaction(tx, {
      spaceId: run.spaceId,
      userId: run.userId,
      threadId: run.threadId,
      keepReminders: true,
    });
    return { ...stops, searches: [...stops.searches, ...ended.searches] };
  });
  const outcomes = [own];
  const byThread = new Map<string, string[]>();
  for (const job of jobs)
    if (job.childThreadId !== run.threadId)
      byThread.set(job.childThreadId, [
        ...(byThread.get(job.childThreadId) ?? []),
        ...job.messageIds,
      ]);
  for (const [threadId, messageIds] of byThread)
    outcomes.push(
      await stopIn(deps, threadId, async (tx) => {
        const jobRuns = { threadId, sourceMessageId: { in: messageIds } };
        const stops = await stopRunsInTransaction(
          tx,
          { ...jobRuns, status: { in: ["queued", "leased", "running", "waiting_input"] } },
          { spaceId: run.spaceId, stoppedByUserId: run.userId, error: null },
        );
        // The searches those turns started are not collected any more.
        const searches = await cancelRunningSearchesInTransaction(tx, run.spaceId, jobRuns);
        return { ...stops, searches: [...stops.searches, ...searches] };
      }),
    );
  if (jobs.length)
    await deps.prisma.childJob.updateMany({
      where: { id: { in: jobs.map((job) => job.id) }, endedAt: null },
      data: { endedAt: new Date(), status: "stopped" },
    });
  return {
    stoppedTurns: outcomes.reduce((total, result) => total + result.stoppedTurns, 0),
    stoppedJobs: jobs.map((job) => job.id),
    providerCancellation: {
      ended: outcomes.flatMap((result) => result.providerCancellation.ended),
      failed: outcomes.flatMap((result) => result.providerCancellation.failed),
    },
  };
}

/** The open jobs this conversation gave, and the open jobs given under them. */
async function openJobTree(prisma: Deps["prisma"], threadId: string) {
  const select = { id: true, childThreadId: true, messageIds: true } as const;
  const found = await prisma.childJob.findMany({
    where: { parentThreadId: threadId, endedAt: null },
    select,
  });
  let frontier = found.map((job) => job.id);
  while (frontier.length) {
    const next = await prisma.childJob.findMany({
      where: {
        parentJobId: { in: frontier },
        endedAt: null,
        id: { notIn: found.map((job) => job.id) },
      },
      select,
    });
    found.push(...next);
    frontier = next.map((job) => job.id);
  }
  return found;
}

async function stopIn(
  deps: Deps,
  threadId: string,
  stop: (tx: Parameters<Parameters<Deps["prisma"]["$transaction"]>[0]>[0]) => Promise<{
    live: unknown[];
    eventSeq: number | null;
    sessionIds: string[];
    searches: string[];
  }>,
): Promise<{ stoppedTurns: number; providerCancellation: PeopleSearchCancelOutcome }> {
  const stopped = await deps.prisma.$transaction(async (tx) => {
    // Serialize thread writers while allowing history commits to verify their thread foreign key.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
    return stop(tx);
  });
  await deps.events.wakeSessions(stopped.sessionIds);
  const providerCancellation = await cancelPeopleSearchRuns(stopped.searches);
  if (stopped.eventSeq !== null)
    await deps.events.notify(threadId, stopped.eventSeq).catch((error) => {
      getLogger().error("stop work realtime notification", error);
    });
  return { stoppedTurns: stopped.live.length, providerCancellation };
}

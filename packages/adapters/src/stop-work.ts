import {
  cancelRunningSearchesInTransaction,
  endThreadWorkInTransaction,
  stopRunsInTransaction,
  threadStopRunWhere,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ExecutorDeps } from "./executor.js";
import { cancelPeopleSearchRuns } from "./people-search-cancel.js";

type Deps = Pick<ExecutorDeps, "prisma" | "events">;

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
): Promise<{ stoppedTurns: number; stoppedJobs: string[] }> {
  const jobs = await openJobTree(deps.prisma, run.threadId);
  let stoppedTurns = 0;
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
  stoppedTurns += own;
  const byThread = new Map<string, string[]>();
  for (const job of jobs)
    if (job.childThreadId !== run.threadId)
      byThread.set(job.childThreadId, [
        ...(byThread.get(job.childThreadId) ?? []),
        ...job.messageIds,
      ]);
  for (const [threadId, messageIds] of byThread)
    stoppedTurns += await stopIn(deps, threadId, async (tx) => {
      const jobRuns = { threadId, sourceMessageId: { in: messageIds } };
      const stops = await stopRunsInTransaction(
        tx,
        { ...jobRuns, status: { in: ["queued", "leased", "running", "waiting_input"] } },
        { spaceId: run.spaceId, stoppedByUserId: run.userId, error: null },
      );
      // The searches those turns started are not collected any more.
      const searches = await cancelRunningSearchesInTransaction(tx, run.spaceId, jobRuns);
      return { ...stops, searches: [...stops.searches, ...searches] };
    });
  if (jobs.length)
    await deps.prisma.childJob.updateMany({
      where: { id: { in: jobs.map((job) => job.id) }, endedAt: null },
      data: { endedAt: new Date(), status: "stopped" },
    });
  return { stoppedTurns, stoppedJobs: jobs.map((job) => job.id) };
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
  stop: (
    tx: Parameters<Parameters<Deps["prisma"]["$transaction"]>[0]>[0],
  ) => Promise<{
    live: unknown[];
    eventSeq: number | null;
    sessionIds: string[];
    searches: string[];
  }>,
): Promise<number> {
  const stopped = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    return stop(tx);
  });
  await deps.events.wakeSessions(stopped.sessionIds);
  // Ended here, the searches stop spending at the provider too.
  await cancelPeopleSearchRuns(stopped.searches);
  if (stopped.eventSeq !== null)
    await deps.events.notify(threadId, stopped.eventSeq).catch((error) => {
      getLogger().error("stop work realtime notification", error);
    });
  return stopped.live.length;
}

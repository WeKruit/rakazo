import {
  cancelRunningSearchesInTransaction,
  cancelRunsInTransaction,
  submitStopInputsInTransaction,
} from "./cancel-runs.js";
import type { Prisma } from "./client.js";
import { appendEventInTransaction } from "./events.js";

/**
 * Stop: the one path for the stop button and the agent's own stop. A run of an agent session
 * gets a `stop` input, and its session's owner aborts it (its projection writes the row). Only a
 * run that no session owns is cancelled here, with `error`, one `run.cancelled` event each and
 * its progress rows purged. The caller holds the thread lock and wakes `sessionIds` after commit.
 */
export async function stopRunsInTransaction(
  tx: Prisma.TransactionClient,
  where: Prisma.RunWhereInput,
  input: { spaceId: string; stoppedByUserId: string; error: string | null },
) {
  const live = await tx.run.findMany({ where, select: { id: true, threadId: true, botId: true } });
  // The searches these runs left running at the provider end with them.
  const searches = live.length
    ? await cancelRunningSearchesInTransaction(tx, input.spaceId, {
        id: { in: live.map((run) => run.id) },
      })
    : [];
  const stops = await submitStopInputsInTransaction(tx, live, "stop");
  const now = new Date();
  const cancelled = await tx.run.updateManyAndReturn({
    where: { ...where, id: { in: stops.unowned } },
    data: { status: "cancelled", completedAt: now, error: input.error },
    select: { id: true, threadId: true, botId: true, taskId: true },
  });
  await cancelRunsInTransaction(tx, cancelled, now);
  // The fresh seq keeps max(seq) above every deleted progress row, so a client whose cursor
  // pointed at one never discards later refreshes as stale.
  let eventSeq: number | null = null;
  for (const run of cancelled)
    eventSeq = (
      await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        type: "run.cancelled",
        runId: run.id,
        payload: { stoppedByUserId: input.stoppedByUserId },
      })
    ).seq;
  if (cancelled.length)
    await tx.event.deleteMany({
      where: { type: "thread.progress", runId: { in: cancelled.map((run) => run.id) } },
    });
  const unowned = new Set(stops.unowned);
  return {
    live,
    /** Live runs a session owns: their stop is the session's to carry out. */
    owned: live.filter((run) => !unowned.has(run.id)),
    cancelled,
    sessionIds: stops.sessionIds,
    eventSeq,
    /** Provider run ids of the people searches this stop ended; cancel them after commit. */
    searches,
  };
}

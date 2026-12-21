import type { ProductEvent, SidebarBotState } from "@rakazo/contracts";
import { abortableDelay } from "./async.js";
import { eventNeedsSnapshotRead, isRunBoundaryEvent } from "./thread-reducer.js";

type ThreadHead = { threadId: string; cursor: number };

/** No frame at all for this long means the stream is half-open; the server beats far faster. */
export const IDLE_TIMEOUT_MS = 45_000;

/** Recover a durable event stream while its caller owns snapshot commits and UI effects. */
export async function runThreadSubscription(options: {
  signal: AbortSignal;
  loadInitial: () => Promise<ThreadHead | null>;
  loadHead: () => Promise<ThreadHead | null>;
  refresh: () => Promise<unknown>;
  currentSnapshot: () => ThreadHead | null;
  subscribe: (cursor: number) => Promise<AsyncIterable<ProductEvent>>;
  beforeEvent?: (event: ProductEvent) => void;
  applyEvent: (event: ProductEvent) => void;
  /**
   * sync.snapshotStale is set only on a run boundary (end or input pause) when an event since
   * the last read was not folded into the snapshot. Otherwise the event log already produced
   * the state a full threads.get would return, and the caller can skip that read.
   */
  onEvent: (event: ProductEvent, initial: ThreadHead, sync?: { snapshotStale: boolean }) => void;
}): Promise<void> {
  const { signal } = options;
  const wait = async (ms: number) => {
    await abortableDelay(ms, signal);
    return !signal.aborted;
  };
  let initial = await options.loadInitial().catch(() => null);
  if (signal.aborted) return;
  let headRetryMs = 250;
  while (!initial && !signal.aborted) {
    initial = await options.loadHead().catch(() => null);
    if (initial) break;
    if (!(await wait(headRetryMs))) return;
    headRetryMs = Math.min(headRetryMs * 2, 5_000);
  }
  if (!initial || signal.aborted) return;
  const head = initial;
  let cursor = head.cursor;
  let unfolded = false;
  let snapshotReady = options.currentSnapshot()?.threadId === head.threadId;
  const pendingSnapshotEvents: { event: ProductEvent; liveText: boolean }[] = [];
  if (!snapshotReady) {
    void (async () => {
      let snapshotRetryMs = 250;
      while (!snapshotReady && !signal.aborted) {
        if (!(await wait(snapshotRetryMs))) return;
        await options.refresh().catch(() => null);
        if (signal.aborted) return;
        const committed = options.currentSnapshot();
        if (committed?.threadId === head.threadId) {
          snapshotReady = true;
          for (const { event, liveText } of pendingSnapshotEvents.splice(0)) {
            if (event.seq > committed.cursor || (liveText && event.seq === committed.cursor))
              options.applyEvent(event);
          }
          return;
        }
        snapshotRetryMs = Math.min(snapshotRetryMs * 2, 5_000);
      }
    })();
  }
  let retryMs = 250;
  while (!signal.aborted) {
    try {
      const events = await options.subscribe(cursor);
      const iterator = events[Symbol.asyncIterator]();
      try {
        let pending: Promise<IteratorResult<ProductEvent>> | undefined;
        while (!signal.aborted) {
          pending ??= iterator.next();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const next = await Promise.race([
            pending,
            new Promise<"idle">((resolve) => {
              timer = setTimeout(() => resolve("idle"), IDLE_TIMEOUT_MS);
            }),
          ]).finally(() => clearTimeout(timer));
          // Abandon the iterator, not the caller's signal, so the loop below re-subscribes.
          if (next === "idle" || next.done) break;
          pending = undefined;
          const event = next.value;
          retryMs = 250;
          // Heartbeats only prove the socket is alive; they carry no state and no cursor.
          if (event.type === "heartbeat" || event.threadId !== head.threadId) continue;
          const previousCursor = cursor;
          cursor = Math.max(cursor, event.seq);
          options.beforeEvent?.(event);
          if (snapshotReady && options.currentSnapshot()?.threadId === event.threadId) {
            options.applyEvent(event);
          } else if (!snapshotReady) {
            // Push-only previews reuse the cursor. A progress event that advances it
            // was stored durably and a snapshot at that cursor already includes it.
            const liveText =
              event.seq === previousCursor &&
              event.type === "thread.progress" &&
              event.payload.streaming === true;
            pendingSnapshotEvents.push({ event, liveText });
          } else {
            // Dropped while history paging or a jump owns the snapshot; only a read recovers it.
            unfolded = true;
          }
          if (eventNeedsSnapshotRead(event)) unfolded = true;
          const boundary = isRunBoundaryEvent(event);
          options.onEvent(event, head, { snapshotStale: boundary && unfolded });
          // The caller reads on a stale boundary, which covers everything before it.
          if (boundary) unfolded = false;
        }
      } finally {
        // Not awaited: a half-open iterator can take as long to close as it took to go quiet.
        void iterator.return?.(undefined).catch(() => {});
      }
    } catch {
      // Reconnect from the last durable event after a transient transport failure.
    }
    if (signal.aborted) return;
    // The log is complete and ordered, so resuming from the cursor replays everything missed
    // (SSE Last-Event-ID). A replayed event the reducer cannot fold still asks for a read at
    // its run boundary, so `unfolded` carries across the reconnect.
    if (!(await wait(retryMs))) return;
    retryMs = Math.min(retryMs * 2, 5_000);
  }
}

/**
 * Follow the account's one live stream (spaces.subscribe): bot and role state and recruiting
 * data changes. Every (re)connect opens with the full current state, so a reconnect needs no
 * cursor and no separate read. Heartbeats are dropped here.
 */
export async function runAccountSubscription(options: {
  signal: AbortSignal;
  subscribe: () => Promise<AsyncIterable<SidebarBotState>>;
  onFrame: (frame: SidebarBotState) => void;
}): Promise<void> {
  const { signal } = options;
  let retryMs = 250;
  while (!signal.aborted) {
    try {
      const iterator = (await options.subscribe())[Symbol.asyncIterator]();
      try {
        let pending: Promise<IteratorResult<SidebarBotState>> | undefined;
        while (!signal.aborted) {
          pending ??= iterator.next();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const next = await Promise.race([
            pending,
            new Promise<"idle">((resolve) => {
              timer = setTimeout(() => resolve("idle"), IDLE_TIMEOUT_MS);
            }),
          ]).finally(() => clearTimeout(timer));
          if (next === "idle" || next.done) break;
          pending = undefined;
          retryMs = 250;
          const frame = next.value;
          if (frame.botId || frame.groupId || frame.recruiting) options.onFrame(frame);
        }
      } finally {
        void iterator.return?.(undefined).catch(() => {});
      }
    } catch {
      // Reconnect: the server opens again with the full state.
    }
    await abortableDelay(retryMs, signal);
    retryMs = Math.min(retryMs * 2, 5_000);
  }
}

import type { ThreadBackgroundTask } from "@rakazo/contracts";
import { conversationWork } from "@rakazo/db";

export const WAIT_MAX_SECONDS = 30 * 60;
export const WAIT_DEFAULT_SECONDS = 10 * 60;
const WAIT_POLL_MS = 5_000;

type Work = Pick<ThreadBackgroundTask, "id" | "kind">;

export type BackgroundWaitResult = {
  done: Work[];
  running: Work[];
  waitedSeconds: number;
  timedOut: boolean;
  /** The user wrote while this waited: answer them before waiting again. */
  userMessage?: boolean;
  note?: string;
};

/**
 * A people-search agent run is collected by its own agent_run call, and its follow-up waits while
 * this turn is open, so waiting on it here would hold the turn until the timeout with nothing
 * collected. It is reported, never waited on. Notes state facts only (Development standard 7).
 */
const AGENT_RUN_NOTE =
  "A people-search agent run is collected by an agent_run call with its runId; this wait does not end when it finishes.";

const USER_MESSAGE_NOTE = "A new message for you arrived while you waited.";

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Wait without model calls for what is running for this conversation (the one list
 * conversationWork reads, like Claude Code's blocking TaskOutput): until all of it is done
 * ("all") or the first piece finishes ("any"), or the timeout. Returns what finished and what
 * is still running, so the agent can report progress and wait again.
 */
export async function waitForBackgroundWork(
  prisma: Parameters<typeof conversationWork>[0],
  input: {
    threadId: string;
    selfRunId: string;
    ids?: readonly string[];
    mode?: "all" | "any";
    timeoutSeconds?: number;
    signal: AbortSignal;
    pollMs?: number;
    /** True while a user message this run would read is waiting unread. */
    userMessageWaiting?: () => Promise<boolean>;
  },
): Promise<BackgroundWaitResult> {
  const mode = input.mode ?? "all";
  const timeoutSeconds = Math.min(
    WAIT_MAX_SECONDS,
    Math.max(1, Math.round(input.timeoutSeconds ?? WAIT_DEFAULT_SECONDS)),
  );
  const pollMs = input.pollMs ?? WAIT_POLL_MS;
  const startedAt = Date.now();
  // Its own agent's other turns run on the same lane only after this one ends (a Pi lane has
  // one open operation), so waiting on them would hold the turn until the timeout.
  const list = async () => {
    const work = await conversationWork(prisma, input.threadId);
    const selfBotId = work.turns.find((turn) => turn.id === input.selfRunId)?.botId;
    return work.running.filter(
      (item) =>
        !(
          item.kind === "run" &&
          (item.id === input.selfRunId ||
            (selfBotId !== undefined &&
              item.botId === selfBotId &&
              item.threadId === input.threadId))
        ),
    );
  };
  const wanted = input.ids?.length ? new Set(input.ids) : undefined;
  const busy = (await list())
    .filter((work) => !wanted || wanted.has(work.id))
    .map(({ id, kind }) => ({ id, kind }));
  const agentRuns = busy.filter((work) => work.kind === "agent_run");
  const watched = busy.filter((work) => work.kind !== "agent_run");
  const waitedSeconds = () => Math.round((Date.now() - startedAt) / 1000);
  if (!watched.length) {
    if (agentRuns.length)
      return {
        done: [],
        running: agentRuns,
        waitedSeconds: 0,
        timedOut: false,
        note: AGENT_RUN_NOTE,
      };
    return {
      done: [],
      running: [],
      waitedSeconds: 0,
      timedOut: false,
      note: wanted
        ? "None of those are running any more."
        : "Nothing is running in the background for this conversation.",
    };
  }
  let running = watched;
  let userMessage = false;
  for (;;) {
    const settled = mode === "all" ? running.length === 0 : running.length < watched.length;
    const timedOut = Date.now() - startedAt >= timeoutSeconds * 1000;
    if (settled || timedOut || userMessage || input.signal.aborted) {
      const live = new Set(running.map((work) => work.id));
      return {
        done: watched.filter((work) => !live.has(work.id)),
        running: [...running, ...agentRuns],
        waitedSeconds: waitedSeconds(),
        timedOut: !settled && !userMessage && timedOut,
        ...(userMessage && !settled
          ? { userMessage: true, note: USER_MESSAGE_NOTE }
          : agentRuns.length
            ? { note: AGENT_RUN_NOTE }
            : {}),
      };
    }
    await sleep(
      Math.min(pollMs, Math.max(0, timeoutSeconds * 1000 - (Date.now() - startedAt))),
      input.signal,
    );
    const current = new Set((await list()).map((work) => work.id));
    running = watched.filter((work) => current.has(work.id));
    userMessage = (await input.userMessageWaiting?.().catch(() => false)) ?? false;
  }
}

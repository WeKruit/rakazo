import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitForBackgroundWork } from "./background-wait.js";

const { conversationWork } = vi.hoisted(() => ({ conversationWork: vi.fn() }));
vi.mock("@rakazo/db", () => ({ conversationWork }));

const research = { id: "research-1", kind: "run", threadId: "thread-1", botId: "bot-other" };
const search = { id: "effect-1", kind: "agent_run", threadId: "thread-1" };
const self = { id: "run-self", kind: "run", threadId: "thread-1", botId: "bot-self" };

/** The jobs this conversation gave that are still open. */
let openJobs: Array<{ id: string; childThreadId: string }> = [];

/**
 * Each call of the one list returns the next of these `running` lists, then the last again; work
 * in another conversation is the job's child work there.
 */
function prisma(...lists: Array<Array<{ threadId: string }>>) {
  const work = (running: Array<{ threadId: string }>) => ({
    running,
    turns: [{ id: "run-self", botId: "bot-self" }],
    elsewhere: running
      .filter((item) => item.threadId !== "thread-1")
      .map((item) => ({ ...item, status: "running" })),
  });
  for (const list of lists) conversationWork.mockResolvedValueOnce(work(list));
  conversationWork.mockResolvedValue(work(lists.at(-1) ?? []));
  return { childJob: { findMany: vi.fn(async () => openJobs) } } as never;
}

const base = { threadId: "thread-1", selfRunId: "run-self", pollMs: 1 };

describe("waitForBackgroundWork", () => {
  beforeEach(() => {
    conversationWork.mockReset();
    openJobs = [];
  });

  // Audit 11-29 row 9 (Workloop wait{job_ids}): a job given to a role is waited on by its id.
  it("waits on a job this conversation gave until its child's work there is done", async () => {
    openJobs = [{ id: "job-1", childThreadId: "thread-role" }];
    const child = { id: "run-role", kind: "run", threadId: "thread-role", botId: "bot-lead" };
    const result = await waitForBackgroundWork(prisma([child], [child], []), {
      ...base,
      ids: ["job-1"],
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ done: [{ id: "job-1", kind: "job" }], running: [] });
  });

  // Its own agent's next turn runs on the same lane only after this one ends.
  it("never waits on its own agent's other turns in the conversation", async () => {
    const next = { id: "run-next", kind: "run", threadId: "thread-1", botId: "bot-self" };
    const result = await waitForBackgroundWork(prisma([self, next]), {
      ...base,
      timeoutSeconds: 1800,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ done: [], running: [], waitedSeconds: 0 });
    expect(result.note).toMatch(/Nothing is running/);
  });

  it("returns when all background work is done, never waiting on its own run", async () => {
    const result = await waitForBackgroundWork(prisma([research, self], [research, self], [self]), {
      ...base,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({
      done: [{ id: "research-1", kind: "run" }],
      running: [],
      timedOut: false,
    });
  });

  // 11-13 staging: the deeper search of a short first round was only collected by its own
  // agent_run call or its follow-up, which waits while the turn is open; the turn waited on it
  // for 30 minutes and no round was recorded.
  it("never waits on a people-search agent run, which the agent collects itself", async () => {
    const only = await waitForBackgroundWork(prisma([search]), {
      ...base,
      timeoutSeconds: 1800,
      signal: new AbortController().signal,
    });
    expect(only).toMatchObject({
      done: [],
      running: [{ id: "effect-1", kind: "agent_run" }],
      waitedSeconds: 0,
      timedOut: false,
    });
    expect(only.note).toMatch(/agent_run call with its runId/);
    const mixed = await waitForBackgroundWork(prisma([research, search], [search]), {
      ...base,
      signal: new AbortController().signal,
    });
    expect(mixed.done).toEqual([{ id: "research-1", kind: "run" }]);
    expect(mixed.running).toEqual([{ id: "effect-1", kind: "agent_run" }]);
    expect(mixed.note).toMatch(/agent_run call with its runId/);
  });

  it("returns at the first finish in any mode", async () => {
    const other = { id: "research-2", kind: "run", threadId: "thread-1", botId: "bot-other" };
    const result = await waitForBackgroundWork(prisma([research, other], [other]), {
      ...base,
      mode: "any",
      signal: new AbortController().signal,
    });
    expect(result.done).toEqual([{ id: "research-1", kind: "run" }]);
    expect(result.running).toEqual([{ id: "research-2", kind: "run" }]);
  });

  it("reports what is still running at the timeout", async () => {
    const result = await waitForBackgroundWork(prisma([research]), {
      ...base,
      timeoutSeconds: 1,
      pollMs: 200,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ done: [], running: [{ id: "research-1" }], timedOut: true });
  });

  it("waits only for the named ids and says when nothing is running", async () => {
    const named = await waitForBackgroundWork(prisma([research, self], [self]), {
      ...base,
      ids: ["research-1"],
      signal: new AbortController().signal,
    });
    expect(named.done).toEqual([{ id: "research-1", kind: "run" }]);
    const idle = await waitForBackgroundWork(prisma([self]), {
      ...base,
      signal: new AbortController().signal,
    });
    expect(idle.note).toMatch(/Nothing is running/);
  });

  it("ends the wait when the user writes, so the reply does not wait behind the work", async () => {
    const userMessageWaiting = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const result = await waitForBackgroundWork(prisma([research]), {
      ...base,
      timeoutSeconds: 1800,
      userMessageWaiting,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({
      done: [],
      running: [{ id: "research-1" }],
      timedOut: false,
      userMessage: true,
    });
    expect(result.note).toMatch(/new message/);
    expect(userMessageWaiting).toHaveBeenCalledTimes(2);
  });

  it("stops at once when the turn is stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await waitForBackgroundWork(prisma([research]), {
      ...base,
      signal: controller.signal,
    });
    expect(result.running).toEqual([{ id: "research-1", kind: "run" }]);
    expect(result.timedOut).toBe(false);
  });
});

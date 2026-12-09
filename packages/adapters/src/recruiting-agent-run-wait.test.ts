import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { observeRecruitingTerminal } from "./recruiting/search/observed-terminal.js";
import {
  agentRunWaitTarget,
  completedSearchFacts,
  recruitingCompletionMessage,
  RECRUITING_AGENT_RUN_POLL_MS,
  RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX,
  rearmRecruitingAgentRunWaits,
  runningAgentRunId,
  waitForRecruitingAgentRun,
} from "./recruiting-agent-run-wait.js";

vi.mock("./recruiting/search/observed-terminal.js", () => ({
  observeRecruitingTerminal: vi.fn(async () => undefined),
}));

it("reports what the search added and points to the one live count", () => {
  const rows = [
    { candidateKey: "new", alreadyInPool: false }, { candidateKey: "old", alreadyInPool: true },
  ];
  const facts = completedSearchFacts(rows, {
    requestId: "request", target: 1, counted: 0, remaining: 1, stopped: false, shortlistedCount: 1,
    searchBudget: { approvedTotalUsd: .10, reservedUsd: 0, settledUsd: .025, firstStartedAt: null },
  });
  // The keys of the people this search added, so the role can show them without another read
  // (simulated reference-profiles 2026-12-06: a list read sat between every search and its round).
  expect(facts).toEqual({ added: 1, alreadySaved: 1, roleShortlisted: 1, budgetStatus: "below_ceiling",
    addedPeople: [{ candidateKey: "new", fullProfileSaved: false }] });
  // No count snapshot in the notice (big-ask plays 12-08: a stale 45 read over the live 81).
  const notification = recruitingCompletionMessage(facts, false, "请补充一名人选");
  expect(notification).toContain("request_state");
  expect(notification).not.toMatch(/\d+ of \d+ verified/);
});

const now = Date.parse("2026-10-30T20:00:00Z");
const payload = { threadId: "thread", botId: "sourcer", agentRunId: "agent_run_1" };
const answer = (id: string, status: string, runId = "agent_run_1") => ({
  id,
  result: { content: [{ type: "text", text: JSON.stringify({ id: runId, status }) }] },
});

function fixture(options: {
  answers: Array<ReturnType<typeof answer>>;
  woken?: boolean;
  outstanding?: boolean;
  estimatedAt?: number;
  parked?: boolean;
  member?: boolean;
  /** What the provider says about the run now; an Error when the read fails. */
  provider?: string | Error;
}) {
  // The inputs submitSessionInput wrote, read from the values of its one statement.
  const submitted: Array<{
    sessionId: string;
    kind: string;
    payload: { text: string; wakeKey?: string };
    trigger: string;
  }> = [];
  let reported = 0;
  let ended = false;
  const updateEstimate = vi.fn(
    async (args: { data: { status?: string; result?: { reported: number } } }) => {
      if (ended) return { count: 0 };
      reported = args.data.result?.reported ?? reported;
      ended = args.data.status === "done";
      return { count: 1 };
    },
  );
  const tx = {
    externalEffect: { updateMany: updateEstimate },
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    recruitingSearchRequest: { count: vi.fn(async () => 0) },
    run: { findFirst: vi.fn(async () => (options.parked ? { id: "approval-run" } : null)) },
    sessionInput: {
      findFirst: vi.fn(async (args: { where: { payload: { equals: string } } }) =>
        options.woken ||
        submitted.some((input) => input.payload.wakeKey === args.where.payload.equals)
          ? { id: "input" }
          : null,
      ),
    },
    conversationSession: {
      createMany: vi.fn(async () => ({ count: 0 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: "existing-search-session" })),
    },
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!Array.isArray(_strings)) return options.outstanding ? [payload] : [];
      submitted.push({
        sessionId: String(values[0]),
        kind: String(values[3]),
        payload: JSON.parse(String(values[5])),
        trigger: String(values[6]),
      });
      return [{ id: "input", seq: submitted.length }];
    }),
  };
  const prisma = {
    $queryRaw: vi.fn(async () => (options.outstanding ? [payload] : [])),
    $executeRaw: vi.fn(async (_strings: TemplateStringsArray, ..._values: unknown[]) => 1),
    thread: {
      findUnique: vi.fn(async () => ({
        id: "thread",
        spaceId: "space",
        userId: "user",
        botId: null,
        groupId: "group",
      })),
    },
    chatGroupMember: {
      findFirst: vi.fn(async () => (options.member === false ? null : { botId: "sourcer" })),
    },
    externalEffect: {
      findMany: vi.fn(async () => options.answers),
      findFirst: vi.fn(async (args: { where: { status: string } }) =>
        args.where.status === "running" && options.estimatedAt !== undefined && !ended
          ? {
              id: "estimate",
              request: { kind: "search", estimateMs: 120000 },
              result: { reported },
              createdAt: new Date(options.estimatedAt),
            }
          : null,
      ),
      updateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
    },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };
  const events = { wakeSessions: vi.fn(async (_ids: Iterable<string>) => undefined) };
  const readRun = vi.fn(async (runId: string) => {
    const provider = options.provider ?? "running";
    if (provider instanceof Error) throw provider;
    return { content: [{ type: "text", text: JSON.stringify({ id: runId, status: provider }) }] };
  });
  return {
    prisma: prisma as unknown as PrismaClient,
    jobs,
    events,
    readRun,
    submitted,
    effectUpdate: prisma.externalEffect.updateMany,
  };
}

describe("people-search agent runs that outlive their turn", () => {
  it("recognizes a run that is still working", () => {
    expect(runningAgentRunId(answer("e", "running").result)).toBe("agent_run_1");
    expect(runningAgentRunId(answer("e", "completed").result)).toBeUndefined();
    expect(runningAgentRunId({ id: "task_1", status: "running" })).toBeUndefined();
    expect(
      agentRunWaitTarget(`${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}agent_run_1:newest:1`),
    ).toBe("agent_run_1");
    expect(agentRunWaitTarget("recruiting-research-wake:task:x")).toBeUndefined();
  });

  it("follows a running search in code: no model wake, the next read soon", async () => {
    const test = fixture({ answers: [answer("newest", "running")], provider: "running" });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.readRun).toHaveBeenCalledWith("agent_run_1");
    expect(test.submitted).toHaveLength(0);
    expect(test.events.wakeSessions).not.toHaveBeenCalled();
    expect(test.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "recruiting_agent_run.wait",
        payload,
        availableAt: new Date(now + RECRUITING_AGENT_RUN_POLL_MS),
      }),
    );
  });

  it("reads a running search again on time, keeping the later read as the fallback", async () => {
    const test = fixture({ answers: [answer("newest", "running")], provider: "running" });
    const pace = vi.fn(async (_ms: number) => undefined);
    await waitForRecruitingAgentRun({ ...test, pace }, payload, Date.now());
    expect(pace).toHaveBeenCalledTimes(1);
    const [fallback, onTime] = test.jobs.enqueue.mock.calls.map(
      (call) => (call as unknown as [{ availableAt: Date; replaceKey: string }])[0],
    );
    expect(onTime?.replaceKey).toBe(fallback?.replaceKey);
    expect(onTime!.availableAt.getTime()).toBeLessThan(fallback!.availableAt.getTime());
  });

  it("reports a verified overrun of the original estimate once, then completion for the same search", async () => {
    const options = {
      answers: [answer("initial", "queued")],
      estimatedAt: now,
      provider: "running",
    };
    const test = fixture(options);
    await waitForRecruitingAgentRun(test, payload, now + 119_999);
    expect(test.submitted).toEqual([]);
    await waitForRecruitingAgentRun(test, payload, now + 120_001);
    await waitForRecruitingAgentRun(test, payload, now + 360_000);
    options.provider = "completed";
    await waitForRecruitingAgentRun(test, payload, now + 381_000);
    await waitForRecruitingAgentRun(test, payload, now + 381_001);
    expect(test.submitted.map((input) => input.payload.wakeKey)).toEqual(
      ["overdue", "ended"].map(
        (suffix) => `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${payload.agentRunId}:${suffix}`,
      ),
    );
    expect(test.submitted[0]?.payload.text).toContain(new Date(now + 120_000).toISOString());
    expect(test.submitted[0]?.payload.text).toContain("still reported running");
    expect(test.events.wakeSessions).toHaveBeenCalledTimes(2);
  });

  it("keeps an approval pending and delivers only the terminal fact if the search finishes first", async () => {
    const options = {
      answers: [answer("initial", "queued")],
      estimatedAt: now,
      provider: "running",
      parked: true,
    };
    const test = fixture(options);
    await waitForRecruitingAgentRun(test, payload, now + 130_000);
    expect(test.submitted).toEqual([]);
    options.provider = "completed";
    await waitForRecruitingAgentRun(test, payload, now + 140_000);
    expect(test.submitted.map((input) => input.payload.wakeKey)).toEqual([
      `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${payload.agentRunId}:ended`,
    ]);
  });

  it("discards an old in-flight running observation after a terminal observation was admitted", async () => {
    const options = {
      answers: [answer("initial", "running")],
      estimatedAt: now,
      provider: "completed",
    };
    const test = fixture(options);
    await waitForRecruitingAgentRun(test, payload, now + 135_000);
    options.provider = "running";
    await waitForRecruitingAgentRun(test, payload, now + 128_000);
    expect(test.submitted.map((input) => input.payload.wakeKey)).toEqual([
      `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${payload.agentRunId}:ended`,
    ]);
  });

  it("never attributes another run's provider status to the overdue search", async () => {
    const test = fixture({ answers: [answer("initial", "running")], estimatedAt: now });
    for (const status of ["running", "completed"]) {
      test.readRun.mockResolvedValueOnce(answer("other", status, "agent_run_other").result);
      await waitForRecruitingAgentRun(test, payload, now + 180_000);
    }
    expect(test.submitted).toEqual([]);
    expect(test.jobs.enqueue).toHaveBeenCalledTimes(2);
  });

  it("tells the agent once, as a follow-up in its session, when the search ends", async () => {
    const test = fixture({ answers: [answer("newest", "queued")], provider: "completed" });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(1);
    expect(test.submitted[0]).toMatchObject({
      sessionId: "existing-search-session",
      kind: "followUp",
      trigger: "recruiting_research",
      payload: { wakeKey: `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}agent_run_1:ended` },
    });
    expect(test.submitted[0]?.payload.text).toContain("agent_run_1");
    expect(test.submitted[0]?.payload.text).toContain("completed");
    expect(test.events.wakeSessions).toHaveBeenCalledWith(["existing-search-session"]);
    expect(test.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("an ended search already told is not told again", async () => {
    const test = fixture({
      answers: [answer("newest", "running")],
      provider: "failed",
      woken: true,
    });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(0);
    expect(test.events.wakeSessions).not.toHaveBeenCalled();
    expect(test.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("a failed read is tried again later, never dropped", async () => {
    const test = fixture({ answers: [answer("newest", "running")], provider: new Error("reset") });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(0);
    expect(test.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ availableAt: new Date(now + RECRUITING_AGENT_RUN_POLL_MS) }),
    );
  });

  it("recovers an existing terminal receipt before autosave without polling or creating another run", async () => {
    const bound = Object.assign(answer("native-terminal", "completed").result, {
      recruitingSearchBinding: {
        roleId: "role",
        requestId: "request",
        requirementsRevision: 1,
        createdAt: new Date(now).toISOString(),
        hardCriteria: [],
        candidateKeys: [],
        creationKey: "create",
        runId: payload.agentRunId,
      },
    });
    const test = fixture({
      answers: [{ id: "native-terminal", result: bound }],
      outstanding: true,
    });
    await waitForRecruitingAgentRun(test, payload, now);
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.readRun).not.toHaveBeenCalled();
    expect(test.submitted.map((i) => i.payload.wakeKey)).toEqual([
      `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${payload.agentRunId}:collect:native-terminal`,
    ]);
  });

  it("collects a finished re-check of named people when the provider reports it ended", async () => {
    // A re-check carries the named people instead of a request; its results are saved by this
    // job like a discovery search's (launch-walk chain-1: a re-check ended and was never saved).
    const recheck = Object.assign(answer("recheck", "running").result, {
      recruitingSearchBinding: {
        roleId: "role",
        requestId: "request",
        requirementsRevision: 1,
        createdAt: new Date(now).toISOString(),
        hardCriteria: [],
        candidateKeys: ["linkedin:/in/ada"],
        creationKey: "create",
        runId: payload.agentRunId,
      },
    });
    const test = fixture({
      answers: [{ id: "recheck", result: recheck }],
      outstanding: true,
      provider: "completed",
    });
    await waitForRecruitingAgentRun({ ...test, artifacts: {} as never }, payload, now);
    expect(observeRecruitingTerminal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "worker" }),
      expect.anything(),
      "create",
      payload.agentRunId,
      expect.anything(),
    );
  });

  it("checks a collected search with nothing to deliver at its own time, not on every sweep", async () => {
    // Stage round M 12-09: finished searches were collected again on every sweep (755 jobs in
    // 40 minutes, p50 7 s each) because the delivery found nothing new to say each time.
    const collected = (check?: { at: string; attempts: number }) => ({
      id: "terminal",
      recruitingExaSource: true,
      idempotencyKey: "create",
      result: Object.assign(answer("terminal", "failed").result, {
        recruitingTerminalEffectId: "observed",
        ...(check ? { recruitingDeliveryCheck: check } : {}),
        recruitingSearchBinding: {
          roleId: "role",
          requestId: "request",
          requirementsRevision: 1,
          createdAt: new Date(now).toISOString(),
          hardCriteria: [],
          candidateKeys: [],
          creationKey: "create",
          runId: payload.agentRunId,
        },
      }),
    });
    vi.mocked(observeRecruitingTerminal).mockResolvedValueOnce({ effectId: "observed" });
    const first = fixture({ answers: [collected()], outstanding: true });
    await waitForRecruitingAgentRun({ ...first, artifacts: {} as never }, payload, now);
    expect(first.submitted).toHaveLength(0);
    const stamp = vi.mocked(first.prisma.$executeRaw).mock.calls.at(-1)!;
    expect(JSON.parse(String(stamp[1]))).toEqual({
      at: new Date(now + 120_000).toISOString(),
      attempts: 1,
    });
    expect(first.jobs.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ availableAt: new Date(now + 120_000) }),
    );

    vi.mocked(observeRecruitingTerminal).mockClear();
    const due = new Date(now + 120_000).toISOString();
    const second = fixture({ answers: [collected({ at: due, attempts: 1 })], outstanding: true });
    await waitForRecruitingAgentRun({ ...second, artifacts: {} as never }, payload, now + 5_000);
    expect(observeRecruitingTerminal).not.toHaveBeenCalled();
    expect(second.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(second.jobs.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ availableAt: new Date(due) }),
    );
  });

  it("stops once the agent already collected the finished run", async () => {
    const test = fixture({ answers: [answer("newest", "completed"), answer("older", "running")] });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.readRun).not.toHaveBeenCalled();
    expect(test.submitted).toHaveLength(0);
    expect(test.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("ignores answers about other runs", async () => {
    const test = fixture({ answers: [answer("other", "running", "agent_run_2")] });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(0);
  });

  it("leaves the run alone when its agent left the conversation", async () => {
    const test = fixture({ answers: [answer("newest", "running")], member: false });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(0);
  });

  it("ends the countdown when the run finished", async () => {
    const test = fixture({ answers: [answer("newest", "completed")] });
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.effectUpdate).toHaveBeenCalledWith({
      where: { idempotencyKey: "work_estimate:agent_run_1", spaceId: "space", status: "running" },
      data: { status: "done" },
    });
  });

  it("leaves a search the recruiter stopped alone", async () => {
    const test = fixture({ answers: [answer("newest", "running")] });
    (test.prisma.externalEffect.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      async (args: { where: { status: string } }) =>
        args.where.status === "cancelled" ? { id: "estimate" } : null,
    );
    await waitForRecruitingAgentRun(test, payload, now);
    expect(test.submitted).toHaveLength(0);
    expect(test.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("re-arms the follow-up of every search still running", async () => {
    const findMany = vi.fn(async (_args: unknown) => [
      {
        idempotencyKey: "work_estimate:agent_run_1",
        run: { threadId: "thread", botId: "sourcer" },
      },
    ]);
    const prisma = {
      externalEffect: { findMany },
      $queryRaw: vi.fn(async (query: { sql?: string }) =>
        query.sql?.includes("recruitingSearchBinding")
          ? [payload, { ...payload, agentRunId: "agent_run_without_countdown" }]
          : [],
      ),
    } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async () => undefined) };
    expect(await rearmRecruitingAgentRunWaits({ prisma, jobs }, new Date(now), 50)).toBe(2);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { ...payload, agentRunId: "agent_run_without_countdown" },
      }),
    );
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "recruiting_agent_run.wait",
        payload: { threadId: "thread", botId: "sourcer", agentRunId: "agent_run_1" },
        availableAt: new Date(now),
      }),
    );
  });
});

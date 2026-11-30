import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  agentRunWaitTarget,
  RECRUITING_AGENT_RUN_POLL_MS,
  RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX,
  rearmRecruitingAgentRunWaits,
  runningAgentRunId,
  waitForRecruitingAgentRun,
} from "./recruiting-agent-run-wait.js";

const now = Date.parse("2026-10-30T20:00:00Z");
const payload = { threadId: "thread", botId: "sourcer", agentRunId: "agent_run_1" };
const answer = (id: string, status: string, runId = "agent_run_1") => ({
  id,
  result: { content: [{ type: "text", text: JSON.stringify({ id: runId, status }) }] },
});

function fixture(options: {
  answers: Array<ReturnType<typeof answer>>;
  woken?: boolean;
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
  const tx = {
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    run: { findFirst: vi.fn(async () => null) },
    sessionInput: { findFirst: vi.fn(async () => (options.woken ? { id: "input" } : null)) },
    conversationSession: {
      createMany: vi.fn(async () => ({ count: 0 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: "existing-search-session" })),
    },
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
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
      findFirst: vi.fn(async (_args: unknown) => null),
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
    const prisma = { externalEffect: { findMany } } as unknown as PrismaClient;
    const jobs = { enqueue: vi.fn(async () => undefined) };
    expect(await rearmRecruitingAgentRunWaits({ prisma, jobs }, new Date(now), 50)).toBe(1);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "recruiting_agent_run.wait",
        payload: { threadId: "thread", botId: "sourcer", agentRunId: "agent_run_1" },
        availableAt: new Date(now),
      }),
    );
  });
});

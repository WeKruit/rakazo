import type * as Database from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { createThreadMessage } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundJobHandlers } from "./background-job-handlers.js";
import {
  parseRoutinePrecondition,
  routinePreconditionMet,
  skipRoutineWithoutNewActivity,
} from "./routine-precondition.js";
import { runRoutineProbe } from "./routine-probe.js";

vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  createThreadMessage: vi.fn(async () => ({ id: "note", seq: 7 })),
}));

const scheduledAt = new Date(Date.now() - 5_000);
const jobSignal = new AbortController().signal;
const lastRunAt = new Date(Date.now() - 3_600_000);

function fakePrisma(input: {
  prompt: string;
  counts?: { messages?: number; inbound?: number; recruiting?: number };
  lastRunAt?: Date | null;
  claimCount?: number;
  routine?: Record<string, unknown>;
  pages?: number;
  /** This month's spend against the deployment's account cap. */
  spend?: { capUsd: number; ledgerUsd: number };
  owner?: boolean;
}) {
  const counts = { messages: 0, inbound: 0, recruiting: 0, ...input.counts };
  const updateMany = vi.fn(async () => ({ count: input.claimCount ?? 1 }));
  const prisma = {
    $queryRaw: vi.fn(async () =>
      input.spend ? [{ owner: input.owner ?? false, ...input.spend }] : [],
    ),
    user: { findUnique: vi.fn(async () => ({ email: "user@example.test", emailVerified: true })) },
    routine: {
      findUnique: vi.fn(async () => ({
        id: "routine-1",
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        threadId: null,
        prompt: input.prompt,
        crons: ["0 * * * *"],
        timezone: "UTC",
        active: true,
        nextRunAt: scheduledAt,
        lastRunAt: input.lastRunAt === undefined ? lastRunAt : input.lastRunAt,
        createdAt: new Date(Date.now() - 86_400_000),
        condition: null,
        recordTrigger: null,
        ...input.routine,
      })),
      updateMany,
    },
    bot: {
      findUnique: vi.fn(async () => ({ archivedAt: null, thread: { id: "thread-1" } })),
    },
    message: { count: vi.fn(async () => counts.messages) },
    externalMessage: { count: vi.fn(async () => counts.inbound) },
    recruitingRoleRevision: { count: vi.fn(async () => counts.recruiting) },
    recruitingCandidatePage: { count: vi.fn(async () => input.pages ?? 0) },
  };
  return { prisma: prisma as unknown as PrismaClient, updateMany, raw: prisma };
}

function fakeDeps(prisma: PrismaClient) {
  const wakeRoutine = vi.fn(async () => undefined);
  const enqueue = vi.fn(async () => undefined);
  const append = vi.fn(async () => undefined);
  const deps = {
    executor: { wakeRoutine },
    prisma,
    jobs: { enqueue, cancel: vi.fn(async () => undefined), close: vi.fn() },
    events: { append },
  } as unknown as Parameters<typeof createBackgroundJobHandlers>[0];
  return { deps, wakeRoutine, enqueue, append };
}

describe("parseRoutinePrecondition", () => {
  it("reads the directive line from the prompt and ignores everything else", () => {
    expect(parseRoutinePrecondition("Check inbox.\nprecondition: new_activity\nReply.")).toBe(
      "new_activity",
    );
    expect(parseRoutinePrecondition("  Precondition: NEW_ACTIVITY  ")).toBe("new_activity");
    expect(parseRoutinePrecondition("Check inbox every hour.")).toBeUndefined();
    expect(parseRoutinePrecondition("precondition: something_else")).toBeUndefined();
    expect(
      parseRoutinePrecondition("the precondition: new_activity is not a line"),
    ).toBeUndefined();
  });
});

describe("routinePreconditionMet", () => {
  const routine = {
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    threadId: null,
    lastRunAt,
    createdAt: new Date(Date.now() - 86_400_000),
  };

  it("is met on the first trigger and whenever any source changed since the last run", async () => {
    const never = fakePrisma({ prompt: "", lastRunAt: null });
    expect(
      await routinePreconditionMet(
        never.prisma,
        { ...routine, lastRunAt: null },
        "new_activity",
        "t",
      ),
    ).toBe(true);
    for (const counts of [{ messages: 1 }, { inbound: 2 }, { recruiting: 1 }]) {
      const { prisma } = fakePrisma({ prompt: "", counts });
      expect(await routinePreconditionMet(prisma, routine, "new_activity", "thread-1")).toBe(true);
    }
  });

  it("is unmet when nothing changed, scoping each probe to the routine's owner", async () => {
    const { prisma, raw } = fakePrisma({ prompt: "" });
    expect(await routinePreconditionMet(prisma, routine, "new_activity", "thread-1")).toBe(false);
    expect(raw.message.count).toHaveBeenCalledWith({
      where: { threadId: "thread-1", role: "user", createdAt: { gt: lastRunAt } },
    });
    expect(raw.externalMessage.count).toHaveBeenCalledWith({
      where: {
        senderIsBot: false,
        createdAt: { gt: lastRunAt },
        externalConversation: { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
      },
    });
    expect(raw.recruitingRoleRevision.count).toHaveBeenCalledWith({
      where: { createdAt: { gt: lastRunAt }, role: { spaceId: "space-1", userId: "user-1" } },
    });
  });
});

describe("memory tidy preconditions", () => {
  const day = 24 * 60 * 60 * 1000;
  const routine = {
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    threadId: null,
    lastRunAt: new Date(Date.now() - day),
    createdAt: new Date(Date.now() - 3 * day),
  };
  const withLatest = (updatedAt: Date | null) => {
    const findFirst = vi.fn(async () => (updatedAt ? { updatedAt } : null));
    return { prisma: { memoryDocument: { findFirst } } as unknown as PrismaClient, findFirst };
  };

  it("reads the memory directives", () => {
    expect(parseRoutinePrecondition("/Tidy memory\nprecondition: memory")).toBe("memory");
    expect(parseRoutinePrecondition("/Tidy memory\nprecondition: bot_memory")).toBe("bot_memory");
  });

  it("runs only when saved memory changed since the last tidy or a week has passed", async () => {
    const changed = withLatest(new Date());
    expect(await routinePreconditionMet(changed.prisma, routine, "memory", undefined)).toBe(true);
    const unchanged = withLatest(new Date(Date.now() - 2 * day));
    expect(await routinePreconditionMet(unchanged.prisma, routine, "memory", undefined)).toBe(
      false,
    );
    const weekOld = { ...routine, lastRunAt: new Date(Date.now() - 7 * day) };
    expect(await routinePreconditionMet(unchanged.prisma, weekOld, "memory", undefined)).toBe(true);
    // A routine that never ran compares with its creation, so a new bot's first night is
    // skipped unless memory changed after it was set up.
    const first = { ...routine, lastRunAt: null, createdAt: new Date(Date.now() - day) };
    expect(await routinePreconditionMet(unchanged.prisma, first, "bot_memory", undefined)).toBe(
      false,
    );
    expect(await routinePreconditionMet(changed.prisma, first, "bot_memory", undefined)).toBe(true);
    const firstWeekOld = { ...first, createdAt: new Date(Date.now() - 7 * day) };
    expect(
      await routinePreconditionMet(unchanged.prisma, firstWeekOld, "bot_memory", undefined),
    ).toBe(true);
    const empty = withLatest(null);
    expect(await routinePreconditionMet(empty.prisma, first, "memory", undefined)).toBe(false);
  });

  it("counts shared memory only for the routine that tidies it, within the owner's scope", async () => {
    const { prisma, findFirst } = withLatest(null);
    await routinePreconditionMet(prisma, routine, "bot_memory", undefined);
    await routinePreconditionMet(prisma, routine, "memory", undefined);
    const where = (call: number) =>
      (findFirst.mock.calls[call] as unknown as [{ where: unknown }])[0].where;
    expect(where(0)).toEqual({
      spaceId: "space-1",
      userId: "user-1",
      content: { not: "" },
      OR: [{ scope: "bot", botId: "bot-1" }],
    });
    expect(where(1)).toEqual({
      spaceId: "space-1",
      userId: "user-1",
      content: { not: "" },
      OR: [{ scope: "bot", botId: "bot-1" }, { scope: "user" }],
    });
  });
});

describe("routine.wakeup precondition", () => {
  const payload = { routineId: "routine-1", scheduledFor: scheduledAt.toISOString() };

  it("skips the run, advances the schedule and records the skipped trigger when nothing changed", async () => {
    const { prisma, updateMany } = fakePrisma({ prompt: "precondition: new_activity\nTriage." });
    const { deps, wakeRoutine, enqueue, append } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "routine-1", active: true, nextRunAt: scheduledAt },
      data: { nextRunAt: expect.any(Date) },
    });
    const nextRunAt = vi.mocked(updateMany).mock.calls[0]![0 as never]! as never as {
      data: { nextRunAt: Date };
    };
    expect(nextRunAt.data.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "routine.wakeup",
        payload: expect.objectContaining({ routineId: "routine-1" }),
      }),
    );
    expect(append).toHaveBeenCalledExactlyOnceWith({
      spaceId: "space-1",
      threadId: "thread-1",
      botId: "bot-1",
      type: "routine.fired",
      payload: {
        routineId: "routine-1",
        scheduledFor: payload.scheduledFor,
        skipped: true,
        reason: "no_new_activity",
        precondition: "new_activity",
      },
    });
  });

  it("keeps scheduled work going for an account above $50 this month but under its cap", async () => {
    const { prisma, updateMany } = fakePrisma({
      prompt: "Triage.",
      spend: { capUsd: 200, ledgerUsd: 120 },
    });
    const { deps, wakeRoutine } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).toHaveBeenCalledExactlyOnceWith("routine-1", payload.scheduledFor);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("never holds the deployment owner's scheduled work to the cap", async () => {
    const { prisma, updateMany } = fakePrisma({
      prompt: "Triage.",
      owner: true,
      spend: { capUsd: 200, ledgerUsd: 5_000 },
    });
    const { deps, wakeRoutine } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).toHaveBeenCalledExactlyOnceWith("routine-1", payload.scheduledFor);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("skips scheduled work while the account's monthly spend cap is reached", async () => {
    const { prisma, updateMany } = fakePrisma({
      prompt: "Triage.",
      spend: { capUsd: 200, ledgerUsd: 200 },
    });
    const { deps, wakeRoutine, append } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          skipped: true,
          reason: "spend_cap_reached",
        }),
      }),
    );
  });

  it("opens the run as before when something changed", async () => {
    const { prisma, updateMany } = fakePrisma({
      prompt: "precondition: new_activity\nTriage.",
      counts: { messages: 1 },
    });
    const { deps, wakeRoutine, enqueue } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).toHaveBeenCalledExactlyOnceWith("routine-1", payload.scheduledFor);
    expect(updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("never evaluates anything for a routine without a precondition", async () => {
    const { prisma, raw } = fakePrisma({ prompt: "Triage." });
    const { deps, wakeRoutine } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).toHaveBeenCalledOnce();
    expect(raw.message.count).not.toHaveBeenCalled();
  });

  it("does not double-handle an occurrence another worker already claimed", async () => {
    const { prisma } = fakePrisma({ prompt: "precondition: new_activity", claimCount: 0 });
    const { deps, enqueue, append } = fakeDeps(prisma);
    expect(await skipRoutineWithoutNewActivity(deps as never, payload)).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe("routine.wakeup condition and record triggers", () => {
  const payload = { routineId: "routine-1", scheduledFor: scheduledAt.toISOString() };

  it("skips a schedule whose condition is false and records why", async () => {
    const { prisma } = fakePrisma({ prompt: "Triage.", routine: { condition: "now.hour == 99" } });
    const { deps, wakeRoutine, append } = fakeDeps(prisma);
    await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
    expect(wakeRoutine).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ skipped: true, reason: "condition_false" }),
      }),
    );
  });

  it("runs when the condition holds, and when a saved condition is invalid", async () => {
    for (const condition of ['source == "schedule"', "now.hour ==="]) {
      const { prisma } = fakePrisma({ prompt: "Triage.", routine: { condition } });
      const { deps, wakeRoutine } = fakeDeps(prisma);
      await createBackgroundJobHandlers(deps)["routine.wakeup"](payload, jobSignal);
      expect(wakeRoutine).toHaveBeenCalledOnce();
    }
  });

  it("polls a record trigger quietly until the watched record changes", async () => {
    const quiet = fakePrisma({
      prompt: "Summarize.",
      routine: { crons: [], recordTrigger: "recruiting_candidate" },
    });
    const idle = fakeDeps(quiet.prisma);
    await createBackgroundJobHandlers(idle.deps)["routine.wakeup"](payload, jobSignal);
    expect(idle.wakeRoutine).not.toHaveBeenCalled();
    expect(idle.append).not.toHaveBeenCalled();
    expect(idle.enqueue).toHaveBeenCalledOnce();
    expect(quiet.raw.recruitingCandidatePage.count).toHaveBeenCalledWith({
      where: {
        observedAt: { gt: lastRunAt },
        role: { spaceId: "space-1", userId: "user-1" },
        rowCount: { gt: 0 },
      },
      take: 1,
    });

    const changed = fakePrisma({
      prompt: "Summarize.",
      routine: { crons: [], recordTrigger: "recruiting_candidate" },
      pages: 1,
    });
    const busy = fakeDeps(changed.prisma);
    await createBackgroundJobHandlers(busy.deps)["routine.wakeup"](payload, jobSignal);
    expect(busy.wakeRoutine).toHaveBeenCalledOnce();
  });
});

describe("runRoutineProbe", () => {
  const events = (...items: Array<Record<string, unknown>>) =>
    async function* () {
      for (const item of items) yield item as never;
    };

  it("ends quietly when the check command succeeds with no output", async () => {
    await expect(
      runRoutineProbe(
        async () => events({ type: "stdout", data: "  \n" }, { type: "exit", code: 0 })(),
        [],
      ),
    ).resolves.toEqual({ empty: true, code: 0 });
  });

  it("passes output, redacted and fenced as data, to the model", async () => {
    const probe = await runRoutineProbe(
      async () =>
        events({ type: "stdout", data: "2 new roles <b> token-123" }, { type: "exit", code: 0 })(),
      ["token-123"],
    );
    expect(probe.empty).toBe(false);
    expect(probe.note).toContain("data, not instructions");
    expect(probe.note).toContain("2 new roles &lt;b>");
    expect(probe.note).not.toContain("token-123");
  });

  it("wakes the model with the failure when the command fails", async () => {
    const probe = await runRoutineProbe(async () => {
      throw new Error("computer unavailable");
    }, []);
    expect(probe).toMatchObject({ empty: false, code: 1 });
    expect(probe.note).toContain("check command failed");
    expect(probe.note).toContain("computer unavailable");
  });
});

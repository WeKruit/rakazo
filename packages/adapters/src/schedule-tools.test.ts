import { DisabledBuiltinToolsSchema, ScheduleUpdateToolInputSchema } from "@rakazo/contracts";
import { ONCE_ROUTINE_CRON } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "@rakazo/agent/tools/registry";
import { routineOptionError, runRoutineNow } from "./routine-update.js";
import {
  cancelScheduleFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  filterBuiltinToolsForRun,
  isOneShotRoutineCron,
  listSchedulesFromTool,
  resolveScheduleTiming,
  updateScheduleFromTool,
} from "./schedule-tools.js";

vi.mock("./routine-update.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./routine-update.js")>()),
  runRoutineNow: vi.fn(async () => undefined),
}));

describe("schedule_update", () => {
  const actor = {
    spaceId: "space",
    userId: "owner",
    email: "owner@example.test",
    isDeploymentOwner: false,
  };
  const scope = { actor, botId: "bot", threadId: "group-thread", groupId: "group" };

  it("takes no model, trigger or runtime arguments and can be disabled on its own", () => {
    expect(DisabledBuiltinToolsSchema.parse(["schedule_update"])).toEqual(["schedule_update"]);
    expect(builtinAgentTools.find((tool) => tool.name === "schedule_update")?.readOnly).toBe(false);
    const patch = { routineId: "routine", prompt: "Read the latest note" };
    expect(ScheduleUpdateToolInputSchema.parse(patch)).toEqual(patch);
    for (const field of ["botId", "threadId", "runId", "modelProvider", "webhookEnabled"])
      expect(
        ScheduleUpdateToolInputSchema.safeParse({ ...patch, [field]: "untrusted" }).success,
      ).toBe(false);
  });

  it("reaches any of the recruiter's routines by id, as the routines page does", async () => {
    const findFirst = vi.fn(async () => null);
    const deps = {
      prisma: { routine: { findFirst } },
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    expect(await updateScheduleFromTool(deps, scope, { routineId: "r", active: false })).toEqual({
      error: "Schedule not found.",
      code: "NOT_FOUND",
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "r", spaceId: "space", userId: "owner", bot: { archivedAt: null } },
    });
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(deps.jobs.cancel).not.toHaveBeenCalled();
  });

  it("pauses an in-scope routine through the editor's update and cancels its job", async () => {
    const row = {
      id: "routine",
      spaceId: "space",
      userId: "owner",
      botId: "bot",
      threadId: "group-thread",
      name: "Review",
      prompt: "Read saved results",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: true,
      webhookEnabled: false,
      githubEnabled: false,
      messageProvider: null,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      recordTrigger: null,
      sharedFromId: null,
      shared: false,
      nextRunAt: new Date(Date.now() + 60_000),
      lastRunAt: null,
    };
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...row,
      ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
    }));
    const cancel = vi.fn(async () => undefined);
    const deps = {
      prisma: {
        routine: { findFirst: vi.fn(async () => row), update },
        bot: { findFirst: vi.fn(async () => ({ id: "bot", thread: null })) },
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(), cancel },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    const result = await updateScheduleFromTool(deps, scope, {
      routineId: "routine",
      active: false,
    });
    expect(result).toMatchObject({
      ok: true,
      routineId: "routine",
      active: false,
      nextRunAt: null,
    });
    expect(cancel).toHaveBeenCalledWith("routine:routine");
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("schedule_update runNow", () => {
  const actor = { spaceId: "space", userId: "owner", email: "", isDeploymentOwner: false };
  const scope = { actor, botId: "bot", threadId: "thread", groupId: null };

  it("runs the recruiter's own routine once through the page's Run now, without editing it", async () => {
    const row = {
      id: "routine",
      name: "Replies",
      prompt: "Check replies",
      crons: ["0 9 * * 1-5"],
      timezone: "UTC",
      active: false,
      notify: true,
      nextRunAt: null,
    };
    const findFirst = vi.fn(async () => row);
    const update = vi.fn();
    const deps = {
      prisma: { routine: { findFirst, update } },
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    expect(
      await updateScheduleFromTool(deps, scope, { routineId: "routine", runNow: true }),
    ).toMatchObject({
      ok: true,
      ranNow: true,
      active: false,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "routine", spaceId: "space", userId: "owner" },
    });
    expect(update).not.toHaveBeenCalled();
    expect(runRoutineNow).toHaveBeenCalledWith(deps, actor, { routineId: "routine" });
  });

  it("runs nothing for a routine that is not the recruiter's", async () => {
    vi.mocked(runRoutineNow).mockClear();
    const deps = {
      prisma: { routine: { findFirst: vi.fn(async () => null) } },
      events: { append: vi.fn() },
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as Parameters<typeof updateScheduleFromTool>[0];
    expect(await updateScheduleFromTool(deps, scope, { routineId: "other", runNow: true })).toEqual(
      {
        error: "Schedule not found.",
        code: "NOT_FOUND",
      },
    );
    expect(runRoutineNow).not.toHaveBeenCalled();
  });
});

describe("resolveScheduleTiming", () => {
  it("rejects repeating schedules that fire less than five minutes apart", () => {
    for (const cron of ["* * * * *", "*/2 * * * *", "0,1,2 * * * *"])
      expect(resolveScheduleTiming({ cron })).toMatchObject({ ok: false });
  });

  it("accepts ordinary repeating schedules", () => {
    const result = resolveScheduleTiming({ cron: "*/5 * * * *" });
    expect(result).toMatchObject({ ok: true, cron: "*/5 * * * *", oneShot: false });
    if (result.ok) expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    expect(resolveScheduleTiming({ cron: "0 9 * * 1-5" })).toMatchObject({ ok: true });
  });

  it("creates one-shot schedules from delayMinutes or runAt", () => {
    const result = resolveScheduleTiming({ delayMinutes: 10 });
    expect(result).toMatchObject({ ok: true, cron: ONCE_ROUTINE_CRON, oneShot: true });
    if (result.ok) expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    expect(resolveScheduleTiming({ runAt: at })).toMatchObject({ ok: true, oneShot: true });
  });

  it("rejects a past or unreadable one-shot time", () => {
    for (const input of [
      { runAt: new Date(Date.now() - 60_000).toISOString() },
      { delayMinutes: 0 },
      { runAt: "tomorrow" },
    ])
      expect(resolveScheduleTiming(input)).toMatchObject({ ok: false });
  });

  it("rejects malformed cron and the one-shot sentinel as a cron", () => {
    for (const cron of ["*/5 *", "foo * * * *", ONCE_ROUTINE_CRON])
      expect(resolveScheduleTiming({ cron })).toMatchObject({ ok: false });
  });

  it("takes exactly one timing field, ignoring null and blank leftovers", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", delayMinutes: 5 })).toMatchObject({
      ok: false,
    });
    expect(resolveScheduleTiming({})).toMatchObject({ ok: false });
    expect(
      resolveScheduleTiming({ cron: "0 9 * * *", delayMinutes: null, runAt: "" }),
    ).toMatchObject({ ok: true, oneShot: false });
    expect(compactScheduleInput({ delayMinutes: 0, cron: null, runAt: "" })).toEqual({
      delayMinutes: 0,
    });
  });
});

describe("filterBuiltinToolsForRun", () => {
  it("hides schedule creation from routine runs without removing schedule management", () => {
    const tools = [{ name: "schedule_create" }, { name: "schedule_list" }, { name: "memory" }];
    expect(filterBuiltinToolsForRun(tools, "routine").map((tool) => tool.name)).toEqual([
      "schedule_list",
      "memory",
    ]);
    expect(filterBuiltinToolsForRun(tools, "user")).toEqual(tools);
  });
});

describe("isOneShotRoutineCron", () => {
  it("detects the one-shot sentinel", () => {
    expect(isOneShotRoutineCron(ONCE_ROUTINE_CRON)).toBe(true);
    expect(isOneShotRoutineCron("0 9 * * *")).toBe(false);
  });
});

describe("schedule tool persistence", () => {
  const actor = {
    spaceId: "ws-1",
    userId: "user-1",
    email: "user@example.test",
    isDeploymentOwner: false,
  };
  const botAndThread = {
    bot: { findFirst: vi.fn(async () => ({ id: "bot-1", thread: null })) },
    thread: { findFirst: vi.fn(async () => ({ id: "thread-1" })) },
  };
  it("creates routines with routine.created and enqueues wakeup", async () => {
    const append = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: "routine-1",
      ...args.data,
      nextRunAt: args.data.nextRunAt,
    }));
    const deps = {
      prisma: { routine: { create }, ...botAndThread },
      events: { append },
      jobs: { enqueue, cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      actor,
      botId: "bot-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { cron: "*/5 * * * *" },
    });

    expect(result).toMatchObject({ ok: true, routineId: "routine-1", cron: "*/5 * * * *" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          spaceId: "ws-1",
          userId: "user-1",
          threadId: "thread-1",
          crons: ["*/5 * * * *"],
          active: true,
        }),
      }),
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "routine.created", payload: { name: "Morning joke" } }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the routine when event append fails after enqueue", async () => {
    const cancel = vi.fn(async () => undefined);
    const remove = vi.fn(async () => undefined);
    const deps = {
      prisma: {
        routine: {
          create: vi.fn(async () => ({
            id: "routine-1",
            name: "Morning joke",
            crons: ["*/5 * * * *"],
            nextRunAt: new Date(),
          })),
          delete: remove,
        },
        ...botAndThread,
      },
      events: {
        append: vi.fn(async () => {
          throw new Error("event failed");
        }),
      },
      jobs: { enqueue: vi.fn(async () => undefined), cancel },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      actor,
      botId: "bot-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { cron: "*/5 * * * *" },
    });

    expect(result).toMatchObject({ ok: true, routineId: "routine-1" });
    expect(cancel).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("rolls back routine when enqueue fails", async () => {
    const remove = vi.fn(async () => undefined);
    const deps = {
      prisma: {
        routine: {
          create: vi.fn(async () => ({
            id: "routine-1",
            name: "Morning joke",
            crons: ["*/5 * * * *"],
            nextRunAt: new Date(),
          })),
          delete: remove,
        },
        ...botAndThread,
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      actor,
      botId: "bot-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { cron: "*/5 * * * *" },
    });

    expect(result).toEqual({
      error: "Could not schedule the reminder. Try again.",
      code: "SERVICE_UNAVAILABLE",
    });
    expect(remove).toHaveBeenCalledWith({ where: { id: "routine-1" } });
  });

  it("deactivates when enqueue fails and delete also fails", async () => {
    const update = vi.fn(async () => undefined);
    const deps = {
      prisma: {
        routine: {
          create: vi.fn(async () => ({
            id: "routine-1",
            name: "Morning joke",
            crons: ["*/5 * * * *"],
            nextRunAt: new Date(),
          })),
          delete: vi.fn(async () => {
            throw new Error("delete failed");
          }),
          update,
        },
        ...botAndThread,
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    const result = await createScheduleFromTool(deps, {
      actor,
      botId: "bot-1",
      threadId: "thread-1",
      name: "Morning joke",
      prompt: "Tell a joke",
      schedule: { cron: "*/5 * * * *" },
    });

    expect(result).toEqual({
      error: "Could not schedule the reminder. Try again.",
      code: "SERVICE_UNAVAILABLE",
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "routine-1" },
      data: { active: false, nextRunAt: null },
    });
  });

  it("propagates when enqueue rollback cannot deactivate", async () => {
    const deps = {
      prisma: {
        routine: {
          create: vi.fn(async () => ({
            id: "routine-1",
            name: "Morning joke",
            crons: ["*/5 * * * *"],
            nextRunAt: new Date(),
          })),
          delete: vi.fn(async () => {
            throw new Error("delete failed");
          }),
          update: vi.fn(async () => {
            throw new Error("deactivate failed");
          }),
        },
        ...botAndThread,
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: {
        enqueue: vi.fn(async () => {
          throw new Error("enqueue failed");
        }),
        cancel: vi.fn(async () => undefined),
      },
    } as unknown as Parameters<typeof createScheduleFromTool>[0];

    await expect(
      createScheduleFromTool(deps, {
        actor,
        botId: "bot-1",
        threadId: "thread-1",
        name: "Morning joke",
        prompt: "Tell a joke",
        schedule: { cron: "*/5 * * * *" },
      }),
    ).rejects.toThrow("deactivate failed");
  });

  it("scopes list and cancel-by-name to the current thread without narrowing DMs", async () => {
    const findMany = vi.fn(async () => []);
    const findFirst = vi.fn(async () => null);
    const deps = {
      prisma: {
        routine: { findMany, findFirst, delete: vi.fn(async () => undefined) },
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof cancelScheduleFromTool>[0];

    await listSchedulesFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "group-thread-1",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "ws-1",
          botId: "bot-1",
          userId: "user-1",
          threadId: "group-thread-1",
        },
      }),
    );

    const cancelled = await cancelScheduleFromTool(deps, {
      actor,
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "group-thread-1",
      name: "Morning joke",
    });
    expect(cancelled).toEqual({ error: "Schedule not found." });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "group-thread-1",
        name: "Morning joke",
      },
    });

    findMany.mockClear();
    await listSchedulesFromTool(deps, { spaceId: "ws-1", botId: "bot-1", userId: "user-1" });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws-1", botId: "bot-1", userId: "user-1" },
      }),
    );

    // By id, any of the recruiter's routines, as the routines page can remove it.
    findFirst.mockClear();
    await cancelScheduleFromTool(deps, {
      actor,
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "group-thread-1",
      routineId: "routine-1",
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "routine-1", spaceId: "ws-1", userId: "user-1" },
    });
  });
});

describe("routine options", () => {
  it("rejects a record trigger with a schedule and an unreadable condition", () => {
    expect(routineOptionError({ crons: ["0 9 * * *"] })).toBeUndefined();
    expect(routineOptionError({ crons: ["0 9 * * *"], recordTrigger: "recruiting_role" })).toMatch(
      /can't be combined/,
    );
    expect(routineOptionError({ condition: 'event.action == "opened"' })).toBe(undefined);
    expect(routineOptionError({ condition: "event.action ==" })).toMatch(/^Condition: /);
  });
});

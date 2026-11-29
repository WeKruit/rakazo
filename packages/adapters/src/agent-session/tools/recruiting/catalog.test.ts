import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { executeRecruitingRoleTool } from "../../../recruiting-tools.js";
import type { EffectLedger, ToolCall, ToolScope } from "../contract.js";
import { recruitingCatalog } from "./catalog.js";
import { withEffect } from "./effects.js";

vi.mock("../../../recruiting-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../recruiting-tools.js")>()),
  executeRecruitingRoleTool: vi.fn(),
}));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  fillRecruitingRoleArgs: vi.fn(async (_prisma, _actor, _thread, args) => args),
}));

const scope: ToolScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  sessionId: "session",
  roleId: "role",
  hideVendors: true,
};

function callWith(effects: EffectLedger): ToolCall {
  return {
    scope,
    invocationId: "inv-1",
    operationId: "run-1",
    signal: new AbortController().signal,
    progress: () => undefined,
    memo: { getMemo: async () => undefined, setMemo: async () => undefined },
    services: {
      effects,
      confirmation: {
        parameter: {},
        split: (args) => ({ args }),
        decide: vi.fn(),
      },
    },
  };
}

function ledger(duplicate?: { status: string; result: JsonValue }): EffectLedger {
  return {
    claim: vi.fn(async () => ({ effectId: "effect-1", ...(duplicate ? { duplicate } : {}) })),
    complete: vi.fn(async () => undefined),
  };
}

describe("withEffect", () => {
  it("records a new write under the call's invocation id and completes it with its result", async () => {
    const effects = ledger();
    const work = vi.fn(async () => ({ saved: true }));
    await expect(
      withEffect(callWith(effects), "recruiting_notes", { a: 1 }, work),
    ).resolves.toEqual({ saved: true });
    expect(effects.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        kind: "recruiting_notes",
        idempotencyKey: "inv-1",
      }),
    );
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { saved: true });
  });

  it("returns a completed duplicate's stored result without running again", async () => {
    const effects = ledger({ status: "completed", result: { saved: "before" } });
    const work = vi.fn();
    await expect(withEffect(callWith(effects), "recruiting_notes", {}, work)).resolves.toEqual({
      saved: "before",
    });
    expect(work).not.toHaveBeenCalled();
  });

  it("runs an atomic write again over a row a crash left executing, and leaves completion to it", async () => {
    const effects = ledger({ status: "executing", result: null });
    const work = vi.fn(async () => ({ saved: true }));
    await withEffect(callWith(effects), "recruiting_role", {}, work, { atomic: true });
    expect(work).toHaveBeenCalledWith({ effectId: "effect-1", request: {} });
    expect(effects.complete).not.toHaveBeenCalled();
  });

  it("marks a refused atomic write failed, since its records rolled back with it", async () => {
    const effects = ledger();
    await expect(
      withEffect(
        callWith(effects),
        "recruiting_role",
        {},
        async () => {
          throw new Error("Revision 3 is no longer current.");
        },
        { atomic: true },
      ),
    ).rejects.toThrow("Revision 3");
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "failed", {
      error: "Revision 3 is no longer current.",
    });
  });

  it("never runs a plain write again whose earlier outcome is unknown", async () => {
    const effects = ledger({ status: "executing", result: null });
    const work = vi.fn();
    await expect(withEffect(callWith(effects), "recruiting_notes", {}, work)).rejects.toThrow(
      "unknown outcome",
    );
    expect(work).not.toHaveBeenCalled();
  });

  it("marks a failed write failed and passes the failure on", async () => {
    const effects = ledger();
    await expect(
      withEffect(callWith(effects), "recruiting_notes", {}, async () => {
        throw new Error("No such note.");
      }),
    ).rejects.toThrow("No such note.");
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "failed", { error: "No such note." });
  });
});

function prismaWith(bot: {
  name: string;
  spawnKey: string | null;
  disabledBuiltinTools: string[];
}) {
  return {
    bot: { findFirst: vi.fn(async () => bot) },
    thread: { findFirst: vi.fn(async () => ({ groupId: null })) },
    // An owner's own bot: every recruiting tool is offered.
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "user" })) },
  } as unknown as PrismaClient;
}

describe("recruitingCatalog", () => {
  it("offers every recruiting tool but the search, under its stored name", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const names = (await catalog.load(scope)).map((definition) => definition.name).sort();
    expect(names).toEqual([
      "recruiting_candidates",
      "recruiting_crm_target",
      "recruiting_feedback",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_reminders",
      "recruiting_role",
      "recruiting_shortlist",
    ]);
  });

  it("leaves out the tools a bot's owner turned off", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({
        name: "Helper",
        spawnKey: null,
        disabledBuiltinTools: ["recruiting_notes"],
      }),
      events: {} as never,
    });
    const names = (await catalog.load(scope)).map((definition) => definition.name);
    expect(names).not.toContain("recruiting_notes");
    expect(names).toContain("recruiting_role");
  });

  it("keeps the effect class each tool had in the executor", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const definitions = await catalog.load(scope);
    expect(definitions.every((definition) => definition.effect === "internal")).toBe(true);
    expect(definitions.every((definition) => definition.family === "recruiting")).toBe(true);
  });
});

function turnPrisma() {
  return {
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "user" })) },
    bot: {
      findFirst: vi.fn(async () => ({
        name: "Helper",
        spawnKey: null,
        disabledBuiltinTools: [],
      })),
    },
    thread: {
      findFirst: vi.fn(async () => ({
        id: "thread",
        groupId: null,
        activeRecruitingRoleId: null,
      })),
    },
    run: {
      findFirst: vi.fn(async () => ({
        id: "run-1",
        spaceId: "space",
        userId: "user",
        threadId: "thread",
        botId: "bot",
        trigger: "user",
        sourceMessageId: null,
      })),
    },
    recruitingRole: { findFirst: vi.fn(async () => null) },
    message: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
  } as unknown as PrismaClient;
}

describe("recruiting_role", () => {
  it("repeats a save refused over its citations once, under its own effect, without quotes", async () => {
    const saved = { status: "saved", workspace: null, source: null, changed: true };
    vi.mocked(executeRecruitingRoleTool)
      .mockRejectedValueOnce(new IsolationError())
      .mockResolvedValueOnce(saved as never);
    const effects = ledger();
    const role = (
      await recruitingCatalog({
        prisma: turnPrisma(),
        artifacts: {} as never,
        events: {} as never,
      }).load(scope)
    ).find((definition) => definition.name === "recruiting_role");
    if (role?.effect !== "internal") throw new Error("no role tool");
    const result = await role.run(
      {
        operation: "update",
        roleId: "role",
        expectedRevision: 1,
        intent: { basis: "direct", quote: "Berlin only" },
        criteria: {
          upsert: [
            { text: "Berlin", sourceRefs: [{ anchor: { kind: "message" }, quote: "Berlin only" }] },
          ],
        },
      },
      callWith(effects),
    );
    expect(result).toEqual(saved);
    expect(vi.mocked(effects.claim).mock.calls.map(([input]) => input.idempotencyKey)).toEqual([
      "inv-1",
      "inv-1:repaired",
    ]);
    expect(JSON.stringify(vi.mocked(executeRecruitingRoleTool).mock.calls[1]?.[2])).not.toContain(
      '"quote":"Berlin only"}]',
    );
  });
});

describe("recruiting_feedback", () => {
  it("records nothing for a hold or pass the model only inferred", async () => {
    const prisma = turnPrisma();
    const effects = ledger();
    const feedback = (await recruitingCatalog({ prisma, events: {} as never }).load(scope)).find(
      (definition) => definition.name === "recruiting_feedback",
    );
    if (feedback?.effect !== "internal") throw new Error("no feedback tool");
    const result = await feedback.run(
      {
        target: "candidate",
        operation: "pass",
        roleId: "role",
        expectedRoleRevision: 1,
        candidateKeys: ["linkedin:/in/jane-doe"],
        candidateRevisions: [{ candidateKey: "linkedin:/in/jane-doe", expectedRevision: 1 }],
        sourceRefs: [],
        summary: "Not this one.",
        intent: { basis: "inferred", quote: "hmm" },
      },
      callWith(effects),
    );
    expect(result).toEqual({ status: "needs_clarification" });
    expect(effects.claim).not.toHaveBeenCalled();
  });
});

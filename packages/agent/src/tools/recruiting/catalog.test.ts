import type { JsonValue } from "@earendil-works/pi-agent-core";
import * as search from "@rakazo/domain/search";
import * as saved from "@rakazo/adapters/modules/recruiting/candidates/rejudge-saved";
import { parseBackgroundJob } from "@rakazo/adapter-kit";
import { operationParameterVariants, RecruitingResearchAgentInputSchema, RecruitingShortlistAgentInputSchema } from "@rakazo/contracts";
import { boundDirectApprovalRequest, GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db"
import { admitRecruitingCrmImport, claimRecruitingCrmImport, resolveRecruitingCrmImport } from "@rakazo/domain/roles"
import { bindRecruitingSchedulingOperation, loadVerifiedRecruitingSchedulingPlan, prepareRecruitingSchedulingPlan } from "@rakazo/domain/interviews";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarEvidenceHash } from "@rakazo/adapters/modules/calendar-approval";
import { parseConnectorToolArgs } from "@rakazo/adapters/modules/lazy-tool-catalog";
import { executeRecruitingRoleTool } from "@rakazo/adapters/modules/recruiting-tools";
import type {
  ActionToolDefinition,
  SendToolDefinition,
  ToolCall,
  ToolScope,
} from "../../../tools/_kit/contract.js";
import { effectKey, type EffectLedger } from "@rakazo/domain/approvals";
import { recruitingCatalog } from "./catalog.js";
import { personalSkillsTool } from "./personal-skills.js";
import { roleTool } from "./role.js";
import { schedulingTool } from "./scheduling.js";
import { gmailReplyHeaders } from "@rakazo/adapters/modules/gmail-message";
import { withEffect } from "./effects.js";
import { BOUND_REQUEST_MARKER } from "./sends.js";

vi.mock("@rakazo/adapters/modules/recruiting-tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/adapters/modules/recruiting-tools")>()),
  executeRecruitingRoleTool: vi.fn(),
}));
vi.mock("@rakazo/adapters/modules/recruiting-scheduling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/adapters/modules/recruiting-scheduling")>()),
  schedulingPlanHash: () => "a".repeat(64),
  assertSchedulingCall: vi.fn(),
}));
vi.mock("@rakazo/domain/roles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/roles")>()),
  fillRecruitingRoleArgs: vi.fn(async (_prisma, _actor, _thread, args) => args),
  resolveRecruitingCrmImport: vi.fn(),
  admitRecruitingCrmImport: vi.fn(),
  claimRecruitingCrmImport: vi.fn(),
}));
vi.mock("@rakazo/domain/interviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/domain/interviews")>()),
  loadVerifiedRecruitingSchedulingPlan: vi.fn(),
  prepareRecruitingSchedulingPlan: vi.fn(),
  bindRecruitingSchedulingOperation: vi.fn(),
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

/** The effect rows an atomic write takes before its service runs. */
function effectRows() {
  const taken: string[] = [];
  return {
    taken,
    store: {
      externalEffect: {
        updateMany: vi.fn(async ({ where }: { where: { id: string; status: string } }) => {
          if (where.status === "intended") taken.push(where.id);
          return { count: 1 };
        }),
      },
    } as never,
  };
}

describe("withEffect", () => {
  it("takes a fresh atomic write's row before its service runs, as the services require", async () => {
    const effects = ledger();
    const rows = effectRows();
    const work = vi.fn(async () => {
      expect(rows.taken).toEqual(["effect-1"]);
      return { saved: true };
    });
    await withEffect(callWith(effects), "recruiting_role", {}, work, { atomic: rows.store });
    expect(work).toHaveBeenCalled();
    // A service that settled its own row leaves nothing open; one that did not (a client save,
    // prod 12-19) would leave its row "executing" forever. The ledger only moves an open row.
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { saved: true });
  });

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
        idempotencyKey: effectKey("inv-1"),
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

  it("runs an atomic write again over a row a crash left executing, and closes it", async () => {
    const effects = ledger({ status: "executing", result: null });
    const work = vi.fn(async () => ({ saved: true }));
    const rows = effectRows();
    await withEffect(callWith(effects), "recruiting_role", {}, work, { atomic: rows.store });
    expect(rows.taken).toEqual([]);
    expect(work).toHaveBeenCalledWith({ effectId: "effect-1", request: {} });
    expect(effects.complete).toHaveBeenCalledWith("effect-1", "succeeded", { saved: true });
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
        { atomic: effectRows().store },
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
  it("keeps role-only candidate operations out of Kruit's discovery and admission", async () => {
    const prisma = prismaWith({ name: "Main", spawnKey: "recruiting:user:main", disabledBuiltinTools: [] });
    const catalog = recruitingCatalog({ prisma, events: {} as never });
    const candidates = async (groupId: string, activeRecruitingRoleId: string | null) => {
      Object.assign(prisma, { thread: { findFirst: async () => ({ groupId, activeRecruitingRoleId }) } });
      const tool = (await catalog.load(scope, [])).find((item) => item.name === "recruiting_candidates")!;
      return { description: tool.description, parameters: { ...tool.parameters } };
    };
    const role = await candidates("role-a", "a");
    const account = await candidates("recruiting-global-a", null);
    expect(() => parseConnectorToolArgs(role.parameters, {
      operation: "recheck_outdated", roleId: "other", candidateKeys: ["linkedin:/in/example"],
    })).toThrow();
    const roleOnly = [
      { operation: "recheck_outdated" },
      { operation: "recheck", candidateKeys: ["linkedin:/in/example"] },
      { operation: "mail_history", email: "person@example.test" },
    ];
    for (const args of roleOnly) {
      expect(account.description).not.toContain(args.operation);
      expect(() => parseConnectorToolArgs(account.parameters, args)).toThrow();
      expect(parseConnectorToolArgs(role.parameters, args)).toEqual(args);
      expect(role.description).toContain(args.operation);
    }
    expect(account.description).toContain("open_recruiting_chat");
    expect(account.description).not.toContain("recruiting_research");
    expect(operationParameterVariants(account.parameters)).toEqual(
      operationParameterVariants(role.parameters).filter(({ name }) => !roleOnly.some((a) => a.operation === name)),
    );
    const contacts = { operation: "contacts", roleId: "a", export: true };
    expect(parseConnectorToolArgs(account.parameters, contacts)).toEqual(contacts);
  });

  it("exposes the role's path from supplied people to saved keys without a profile lookup", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Main", spawnKey: "recruiting:user:main", disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const tools = new Map((await catalog.load(scope, [])).map((tool) => [tool.name, tool]));
    const research = tools.get("recruiting_research")!;
    const shortlist = tools.get("recruiting_shortlist")!;
    for (const tool of [tools.get("recruiting_candidates")!, shortlist]) {
      expect(tool.description).toContain(research.name);
      expect(tool.description).toContain("import_csv");
      expect(tool.description).toContain("save_contact");
    }
    const role = { roleId: "role", expectedRoleRevision: 1 };
    RecruitingResearchAgentInputSchema.parse({
      operation: "import_csv", ...role, artifactId: "file", mapping: { name: "Person", email: "Address" },
    });
    expect(research.description).toContain("candidateRows");
    expect(research.description).toContain("csvRowIndex");
    expect(research.description).toContain(shortlist.name);
    RecruitingShortlistAgentInputSchema.parse({ ...role, candidateKeys: ["saved-key"], shortlisted: true });
  });

  it("offers every recruiting tool, under its stored name", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const names = (await catalog.load(scope, [])).map((definition) => definition.name).sort();
    expect(names).toEqual([
      "recruiting_account_spending",
      "recruiting_candidates",
      "recruiting_crm_import",
      "recruiting_crm_target",
      "recruiting_export_people",
      "recruiting_feedback",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_reminders",
      "recruiting_research",
      "recruiting_role",
      "recruiting_scheduling",
      "recruiting_shortlist",
    ]);
  });

  it("reads the authenticated account's monthly totals only on demand", async () => {
    const prisma = prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] });
    const readAccountSpend = vi.fn<NonNullable<import("./turn.js").RecruitingToolDeps["readAccountSpend"]>>()
      .mockResolvedValueOnce({ spentUsd: 0.32, capUsd: 200, reached: false })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(Error("ledger unavailable"));
    const catalog = recruitingCatalog({ prisma, events: {} as never, readAccountSpend });
    const tool = (await catalog.load(scope, [])).find(
      (item) => item.name === "recruiting_account_spending",
    );
    expect(readAccountSpend).not.toHaveBeenCalled();
    if (tool?.effect !== "read") throw Error("missing account spending read");
    const result = await tool.run({}, callWith(ledger()));
    expect(result).toMatchObject({
      scope: "account",
      period: "calendar_month_utc",
      currency: "USD",
      monthly: { capUsd: 200, spentUsd: 0.32, remainingUsd: 199.68, resetsAt: expect.any(String) },
    });
    expect(readAccountSpend).toHaveBeenCalledWith("user", expect.any(Date));
    await expect(tool.run({}, callWith(ledger()))).resolves.toMatchObject({ monthly: null });
    await expect(tool.run({}, callWith(ledger()))).rejects.toThrow("ledger unavailable");
  });

  it("refreshes only outdated role findings with independent replayable batches", async ({ onTestFinished }) => {
    onTestFinished(() => { vi.restoreAllMocks(); });
    const prisma = turnPrisma();
    const owner = { spaceId: scope.spaceId, userId: scope.userId };
    Object.assign(prisma, {
      run: { findFirst: async () => ({ ...scope, id: "run-1", bot: owner, trigger: "user" }) },
      thread: { findFirst: async () => ({ ...scope, id: scope.threadId, activeRecruitingRoleId: "role" }) },
      bot: { findFirst: async () => ({ ...owner, name: "Main", spawnKey: "recruiting:user:main", disabledBuiltinTools: [] }) },
      $queryRaw: async () => [{ revision: 3, criteria: [], brief: null, ideals: {} }],
      mcpServer: { findFirst: async () => ({ id: "assigned" }) },
    });
    const missing = Array.from({ length: 21 }, (_, i) => `linkedin:/in/key-${i}`);
    const stale = vi.spyOn(search, "shownPeopleRecheck").mockResolvedValue({
      notStarted: ["saved", ...missing], running: ["pending"], finishedWithoutResult: ["unknown"],
    });
    vi.spyOn(search, "rolePreferredCriteria").mockResolvedValue([{ id: "p", statement: "preferred" }]);
    vi.spyOn(search, "shownPreferenceChecks")
      .mockResolvedValueOnce({ missing: ["saved", "preference"], unavailable: 0 })
      .mockResolvedValue({ missing: [], unavailable: 0 });
    vi.spyOn(saved, "savedProfileTexts").mockResolvedValueOnce(new Map([["saved", "full profile"]])).mockResolvedValue(new Map());
    const queued: unknown[] = [];
    const jobKeys: (string | undefined)[] = [];
    const searches: { id: string; keys: unknown }[] = [];
    const stop = new AbortController();
    const catalog = recruitingCatalog({
      prisma, events: {} as never, artifacts: {} as never,
      jobs: { async enqueue(job) {
        queued.push(parseBackgroundJob(job.name, job.payload).payload);
        jobKeys.push(job.replaceKey);
      } },
    }, { connector: {
      prisma, effects: {} as never, connector: {} as never, context: async () => ({} as never),
      async beforeRead(call, _tool, args) {
        searches.push({ id: call.invocationId, keys: args.recheckCandidateKeys });
        if (call.signal === stop.signal) {
          stop.abort();
          throw stop.signal.reason;
        }
        if (searches.length === 1) throw new Error("Monthly limit reached");
        return { result: { started: true } };
      },
    } });
    const tools = await catalog.load(scope, [{
      name: "people_search__agent_run", description: "Search", inputSchema: { type: "object" },
      route: { connectorId: "mcp", resourceId: "assigned", toolName: "agent_run" },
    }]);
    const tool = tools.find(item => item.name === "recruiting_candidates");
    if (tool?.effect !== "internal") throw new Error("no candidates tool");
    const refresh = () => tool.run({ operation: "recheck_outdated" }, callWith(ledger()));
    expect(await refresh()).toMatchObject({
      submitted: 3, running: ["pending"], finishedWithoutResult: ["unknown"],
      failures: [{ candidateKeys: missing.slice(0, 20), reason: "Monthly limit reached" }],
    });
    expect(stale).toHaveBeenCalledWith(prisma, expect.objectContaining({ ...owner, roleId: "role" }));
    const job = { roleId: "role", threadId: scope.threadId, botId: scope.botId, automatic: true, requirementsRevision: 3 };
    expect(queued).toMatchObject([
      { ...job, candidateKeys: ["saved"] },
      { ...job, candidateKeys: ["preference"], preferencesOnly: true },
    ]);
    expect(searches.map(s => s.keys)).toEqual([missing.slice(0, 20), missing.slice(20)]);
    expect(searches[0]!.id).not.toBe(searches[1]!.id);
    stale.mockResolvedValue({ notStarted: missing.slice(0, 20), running: missing.slice(20), finishedWithoutResult: [] });
    await refresh();
    expect(searches.slice(2)).toEqual([searches[0]]);
    const changed = { ...callWith(ledger()), scope: { ...scope, roleId: "other" } };
    expect(await tool.run({ operation: "recheck_outdated" }, changed)).toMatchObject({
      submitted: 0, failures: [{ reason: expect.stringContaining("active role changed") }],
    });
    expect(searches).toHaveLength(3);
    stale.mockResolvedValue({ notStarted: ["saved", "no-profile"], running: [], finishedWithoutResult: [] });
    vi.mocked(saved.savedProfileTexts).mockResolvedValue(new Map([["saved", "full profile"]]));
    expect(await tool.run({ operation: "recheck_outdated" }, {
      ...callWith(ledger()), invocationId: "another-refresh",
    })).toMatchObject({
      failures: [{ candidateKeys: ["no-profile"], reason: "No saved profile or searchable LinkedIn key." }],
    });
    expect(jobKeys[2]).toBe(jobKeys[0]);
    const checks = { savedProfileChecksQueued: 1 };
    expect(await tool.run({ operation: "recheck", candidateKeys: ["saved"] }, callWith(ledger())))
      .toMatchObject({ search: { details: checks, content: [{ type: "text", text: JSON.stringify(checks) }] } });

    vi.mocked(saved.savedProfileTexts).mockImplementationOnce(async (_db, _owner, _role, keys, pages) => {
      if (pages?.artifacts) pages.unreadable?.add(keys[0]!);
      return new Map();
    });
    await expect(tool.run({ operation: "recheck", candidateKeys: missing.slice(0, 1) }, callWith(ledger())))
      .rejects.toThrow("saved profile page could not be read");
    expect(searches).toHaveLength(3);

    stale.mockResolvedValue({ notStarted: missing, running: [], finishedWithoutResult: [] });
    vi.mocked(saved.savedProfileTexts).mockResolvedValue(new Map());
    await expect(tool.run({ operation: "recheck_outdated" }, {
      ...callWith(ledger()), signal: stop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(searches).toHaveLength(4);
    const lookupStop = new AbortController();
    Object.assign(prisma, { mcpServer: { findFirst: async () => {
      lookupStop.abort();
      return { id: "assigned" };
    } } });
    await expect(tool.run({ operation: "recheck", candidateKeys: missing.slice(0, 1) }, {
      ...callWith(ledger()), signal: lookupStop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(searches).toHaveLength(4);
  });

  it("passes every saved preference key through the job contract and refuses oversized searches before dispatch", async () => {
    const prisma = turnPrisma();
    const owner = { spaceId: scope.spaceId, userId: scope.userId };
    const findServer = vi.fn();
    Object.assign(prisma, {
      run: { findFirst: async () => ({ ...scope, id: "run-1", bot: owner, trigger: "user" }) },
      thread: { findFirst: async () => ({ ...scope, id: scope.threadId, activeRecruitingRoleId: "role" }) },
      bot: { findFirst: async () => ({ ...owner, name: "Helper", spawnKey: null, disabledBuiltinTools: [] }) },
      $queryRaw: async () => [{ revision: 1, criteria: [], brief: null, ideals: {} }],
      mcpServer: { findFirst: findServer },
      recruitingCandidateOccurrence: { findMany: async () => [] },
      externalEffect: { findMany: async () => [] },
    });
    const queued: string[] = [];
    const stop = new AbortController();
    const catalog = recruitingCatalog({
      prisma, events: {} as never, artifacts: {} as never,
      jobs: { async enqueue(job) {
        const parsed = parseBackgroundJob(job.name, job.payload);
        if (parsed.name === "recruiting_recheck.rejudge" && parsed.payload.preferencesOnly) {
          expect(parsed.payload.automatic).toBeUndefined();
          queued.push(...parsed.payload.candidateKeys);
          if (parsed.payload.invocationId === "cancel") stop.abort();
        }
      } },
    });
    const tool = (await catalog.load(scope, [])).find((item) => item.name === "recruiting_candidates");
    if (tool?.effect !== "internal") throw new Error("no candidates tool");
    const candidateKeys = Array.from({ length: 1000 }, (_, i) => `linkedin:/in/key-${i}`);
    const args = { operation: "recheck", candidateKeys };
    // No saved profile text exists here: the result says what was queued, never what was read.
    const checks = { niceToHaveChecksQueued: 1000, changesGradesOrRanking: false };
    expect(await tool.run({ ...args, preferencesOnly: true }, callWith(ledger())))
      .toMatchObject({ search: { details: checks, content: [{ type: "text", text: JSON.stringify(checks) }] } });
    expect(queued).toEqual(candidateKeys);
    await expect(tool.run(args, callWith(ledger()))).rejects.toThrow(/list.*split.*20/i);
    Object.assign(prisma, {
      recruitingCandidateOccurrence: { findMany: async () => [{ profileSourceEffectId: "source" }] },
      externalEffect: { findMany: vi.fn().mockResolvedValueOnce([{ id: "source", runId: "run-1" }])
        .mockRejectedValueOnce(new Error("Source unavailable")) },
    });
    await expect(tool.run({ ...args, candidateKeys: candidateKeys.slice(0, 1) }, callWith(ledger())))
      .rejects.toThrow("Source unavailable");
    expect(findServer).not.toHaveBeenCalled();

    queued.length = 0;
    await expect(tool.run({ ...args, preferencesOnly: true }, {
      ...callWith(ledger()), invocationId: "cancel", signal: stop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(queued).toEqual(candidateKeys.slice(0, 200));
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
    const names = (await catalog.load(scope, [])).map((definition) => definition.name);
    expect(names).not.toContain("recruiting_notes");
    expect(names).toContain("recruiting_role");
  });

  it("keeps the effect class each tool had in the executor", async () => {
    const catalog = recruitingCatalog({
      prisma: prismaWith({ name: "Helper", spawnKey: null, disabledBuiltinTools: [] }),
      events: {} as never,
    });
    const definitions = await catalog.load(scope, []);
    // Only booking or confirming an interview reaches a person outside the product (P17).
    expect(
      definitions.filter((definition) => definition.effect === "send").map((d) => d.name),
    ).toEqual(["recruiting_scheduling"]);
    expect(definitions.every((definition) => definition.family === "recruiting")).toBe(true);
  });
});

function turnPrisma() {
  return {
    externalEffect: { updateMany: vi.fn(async () => ({ count: 1 })) },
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
  it.each([true, false])("does not claim delivery or expose errors for a company flag (queued=%s)", async (queued) => {
    const saved = { status: "saved", workspace: null, source: null, changed: true };
    vi.mocked(executeRecruitingRoleTool).mockResolvedValueOnce(saved as never);
    const enqueue = vi.fn(async () => {
      if (!queued) throw new Error("internal queue failure");
    });
    const role = roleTool({
      prisma: turnPrisma(), artifacts: {} as never, events: {} as never, jobs: { enqueue },
    });
    const result = await role.run(
      { operation: "client", roleId: "role", missing: [" pay ", "pay"] },
      callWith(ledger()),
    );
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      name: "admin_flag.missing_company_info", replaceKey: "admin_flag.missing_company_info:role:pay",
      keepExisting: true,
    }));
    expect(result).toEqual(queued ? saved : { ...saved, teamTold: false });
  });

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
      }).load(scope, [])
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
      effectKey("inv-1"),
      effectKey("inv-1:repaired"),
    ]);
    expect(JSON.stringify(vi.mocked(executeRecruitingRoleTool).mock.calls[1]?.[2])).not.toContain(
      '"quote":"Berlin only"}]',
    );
  });
});

function steeredTurn(start: string, current: string) {
  const prisma = turnPrisma();
  const run = { id: "run-1", ...scope, trigger: "user", sourceMessageId: "start" };
  vi.mocked(prisma.run.findFirst).mockResolvedValue(run as never);
  vi.mocked(prisma.thread.findFirst).mockResolvedValue({
    id: "thread", groupId: null, activeRecruitingRoleId: "role",
    activeRecruitingRole: { id: "role", spaceId: "space", userId: "user", archivedAt: null },
  } as never);
  const findFirst = vi.fn(async ({ where }: { where: { id: string; threadId: string } }) => {
    if (where.threadId !== "thread" || !["start", "current"].includes(where.id)) return null;
    return {
      id: where.id, threadId: "thread", role: "user", botId: null, runId: null,
      externalTranscriptFor: null, clientNonce: null,
      blocks: [{ kind: "text", text: where.id === "start" ? start : current }],
    };
  });
  Object.assign(prisma.message, { findFirst });
  return { prisma, run, call: { ...callWith(ledger()), promptMessageId: "current" } };
}

describe("recruiting_personal_skills", () => {
  const publish = {
    operation: "publish", name: "review", description: "Review evidence", roleScope: { kind: "all" },
    procedureSource: "currentRequest", sourceQuote: "Save this skill", procedureQuote: "Check evidence.",
  };
  const request = "Save this skill. Check evidence.";

  it("does not reuse withdrawn permission or accept another conversation's message", async () => {
    const { prisma, call } = steeredTurn(request, "Cancel that request.");
    vi.mocked(prisma.bot.findFirst).mockResolvedValue({ spawnKey: "recruiting:role:main" } as never);
    const create = vi.fn();
    Object.assign(prisma, { agentSkill: { create } });
    const tool = personalSkillsTool({ prisma, events: {} as never });
    await expect(tool.run(publish, { ...call, promptMessageId: "other-role" })).rejects.toThrow("conversation");
    await expect(tool.run(publish, call)).rejects.toThrow("original request");
    expect(create).not.toHaveBeenCalled();
  });

  it("binds publication to the current quote only in a recruiter-started run", async () => {
    const { prisma, call, run } = steeredTurn("Review the evidence.", request);
    vi.mocked(prisma.bot.findFirst).mockResolvedValue({ spawnKey: "recruiting:role:main" } as never);
    const create = vi.fn().mockResolvedValue({ roleIds: [], createdAt: new Date(), updatedAt: new Date() });
    Object.assign(prisma, { agentSkill: { create } });
    const tool = personalSkillsTool({ prisma, events: {} as never });
    run.trigger = "wake";
    await expect(tool.run(publish, call)).rejects.toThrow("nothing was saved");
    expect(create).not.toHaveBeenCalled();
    run.trigger = "user";
    run.sourceMessageId = "other-role";
    await expect(tool.run(publish, call)).rejects.toThrow("original request");
    expect(create).not.toHaveBeenCalled();
    run.sourceMessageId = "start";
    await tool.run(publish, call);
    const content = create.mock.calls[0]![0].data.content;
    expect(content).toMatch(/approvalMessageId: .*current/);
    expect(content).toMatch(/procedureMessageId: .*current/);
  });
});

describe("recruiting_feedback", () => {
  it("reconciles the saved removal after a restart without repeating the decision", async () => {
    const prisma = turnPrisma();
    const key = "linkedin:/in/jane-doe";
    const bindings = vi.fn(async () => []);
    Object.assign(prisma, {
      recruitingCandidate: {
        findMany: async ({ where }: { where: { candidateKey?: { in?: string[] } } }) =>
          (where.candidateKey?.in ?? []).map(candidateKey => ({ candidateKey, revision: 2 })),
      },
      recruitingRoleCampaign: { findMany: bindings },
    });
    vi.mocked(prisma.recruitingRole.findFirst).mockResolvedValue({ id: "role" } as never);
    const tool = (await recruitingCatalog({ prisma, events: {} as never }).load(scope, []))
      .find(definition => definition.name === "recruiting_feedback");
    if (tool?.effect !== "internal") throw new Error("no feedback tool");
    const feedback = {
      target: "candidate", operation: "pass", removeFromRole: true, roleId: "role",
      expectedRoleRevision: 1, candidateKeys: [key], candidateRevisions: [{ candidateKey: key, expectedRevision: 1 }],
      sourceRefs: [], summary: "Drop", intent: { basis: "direct", quote: "Drop" },
    };
    const result = {
      feedback, status: "recorded",
      removal: { effectId: "effect-1", sourceMessageId: "message", queued: [{ candidateKey: key, email: "private@example.test" }] },
    };
    const effects = ledger({ status: "completed", result });
    const response = await tool.run(feedback, callWith(effects));
    expect(response).not.toHaveProperty("removal");
    expect(response).toMatchObject({
      status: "recorded", outreach: { status: "no_campaign" },
    });
    await expect(tool.run({ ...feedback, removeFromRole: false }, callWith(effects))).rejects.toThrow(IsolationError);
    const other = { ...feedback, candidateKeys: ["other"], candidateRevisions: undefined };
    await expect(tool.run(other, callWith(effects))).rejects.toThrow(IsolationError);
    expect(bindings).toHaveBeenCalledOnce();
    expect(effects.complete).not.toHaveBeenCalled();
  });

  it("records nothing for a hold or pass the model only inferred", async () => {
    const prisma = turnPrisma();
    const effects = ledger();
    const feedback = (
      await recruitingCatalog({ prisma, events: {} as never }).load(scope, [])
    ).find((definition) => definition.name === "recruiting_feedback");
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

  // 12-15 stage: the role kept post-interview answers as notes; the outcome is feedback now.
  it("records an interview outcome on the conversation's role, as the Interview page does", async () => {
    const { prisma, call } = steeredTurn("When is the interview?", "Advance. Strong on ledgers");
    vi.mocked(prisma.recruitingRole.findFirst).mockResolvedValue({ id: "role" } as never);
    const upsert = vi.fn().mockImplementation(({ create }) => ({ ...create, updatedAt: new Date() }));
    Object.assign(prisma, {
      recruitingInterviewEvent: { findMany: vi.fn().mockResolvedValue([{ roleId: "role", event: { id: "event-1" } }]) },
      recruitingInterviewOutcome: { upsert },
    });
    const feedback = await definitionNamed("recruiting_feedback", prisma);
    if (feedback.effect !== "internal") throw new Error("no feedback tool");
    const args = feedback.prepareArguments!({
      target: "interview",
      operation: "record",
      eventId: "event-1",
      outcome: "advance",
      feedback: "Strong on ledgers",
    });
    await expect(feedback.run({ ...args, eventId: "other-role" }, call)).rejects.toThrow("this role");
    expect(upsert).not.toHaveBeenCalled();
    await expect(feedback.run(args, call)).resolves.toMatchObject({ outcome: "advance", round: 1 });
    const data = {
      spaceId: "space", userId: "user", recordedBy: "agent", sourceMessageId: "current",
      outcome: "advance", feedback: "Strong on ledgers",
    };
    expect(upsert).toHaveBeenCalledWith({
      where: { roleId_eventId: { roleId: "role", eventId: "event-1" } },
      create: expect.objectContaining(data),
      update: expect.objectContaining(data),
    });
  });
});

async function definitionNamed(name: string, prisma: PrismaClient, send?: never) {
  const definition = (
    await recruitingCatalog({ prisma, events: {} as never }, send ? { send } : {}).load(scope, [])
  ).find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`no ${name}`);
  return definition;
}

describe("recruiting_scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z"), toFake: ["Date"] });
    vi.mocked(bindRecruitingSchedulingOperation).mockClear();
  });
  afterEach(() => vi.useRealTimers());
  const plan = {
    id: "plan-1",
    calendar: { provider: "google_calendar", sourceId: "cal", sourceRevision: 1, start: "x" },
    candidate: { name: "Jane", email: "jane@example.com" },
    interviewer: { name: "Sam" },
    bookingEffectId: null,
  };
  const interval = { startTime: "2027-01-14T18:30:00Z", endTime: "2027-01-14T19:00:00Z" };
  const request = boundDirectApprovalRequest(
    { connectorId: "mcp", resourceId: "cal", resourceRevision: 1, toolName: "create_event" },
    { summary: "Interview", ...interval },
    BOUND_REQUEST_MARKER,
  );

  it("returns the native invitation approval for the prepared plan without sending", async () => {
    vi.mocked(prepareRecruitingSchedulingPlan).mockResolvedValueOnce(plan as never);
    const prisma = Object.assign(turnPrisma(), {
      mcpServer: { findFirst: vi.fn(async () => ({ id: "cal", revision: 1 })) },
    });
    const send = vi.fn();
    const scheduling = (await definitionNamed("recruiting_scheduling", prisma, send as never)) as SendToolDefinition;
    const args = { operation: "prepare", mailSourceId: "gmail", emailId: "original",
      start: "2026-12-03T14:30:00-06:00", lengthInMinutes: 30,
      candidate: { name: "Alder", email: "alder@example.test", timeZone: "America/Chicago" },
      interviewer: { name: "Sam", email: "sam@example.test", timeZone: "UTC" },
      interviewerIsOrganizer: false };
    await expect(scheduling.run!(args, callWith(ledger()))).resolves.toMatchObject({
      invitationApproval: { operation: "book", planId: plan.id },
    });
    expect(scheduling.confirms?.({ operation: "book", planId: plan.id })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for a card only to book or confirm, and claims only cards with plan evidence", async () => {
    const scheduling = (await definitionNamed(
      "recruiting_scheduling",
      turnPrisma(),
    )) as SendToolDefinition;
    expect(scheduling.confirms?.({ operation: "read" })).toBe(false);
    expect(scheduling.confirms?.({ operation: "prepare" })).toBe(false);
    expect(scheduling.confirms?.({ operation: "book", planId: "plan-1" })).toBe(true);
    expect(scheduling.confirms?.({ operation: "confirm", planId: "plan-1" })).toBe(true);
    expect(
      scheduling.dispatches?.({
        kind: "create_event",
        request: [],
        result: { schedulingApprovalEvidence: {} },
      }),
    ).toBe(true);
    expect(scheduling.dispatches?.({ kind: "create_event", request: [], result: null })).toBe(
      false,
    );
  });

  it("reviews only a reply to the verified original from its sending mailbox", async () => {
    const owner = "owner@example.test",
      thread = "gmail-thread",
      parent = "gmail-original";
    const original = {
      providerMessageId: parent,
      providerThreadId: thread,
      eaccount: owner,
      subject: "Platform interview",
    };
    const booked = {
      ...plan,
      calendar: {
        ...plan.calendar,
        start: "2026-12-08T14:00:00Z",
        end: "2026-12-08T14:30:00Z",
        lengthInMinutes: 30,
      },
      roleTitle: "Platform engineer",
      candidate: { ...plan.candidate, timeZone: "UTC" },
      interviewer: { ...plan.interviewer, email: "sam@example.test", timeZone: "UTC" },
      originalEmail: original,
      mailSourceId: "gmail",
      mailSourceRevision: 1,
      bookingEffectId: "event-booking",
    };
    const prisma = Object.assign(turnPrisma(), {
      mcpServer: { findFirst: vi.fn(async () => ({ id: "gmail", revision: 1 })) },
      botMcpServer: {
        findFirst: vi.fn(async () => ({
          allowedTools: ["send_message"],
          server: { endpoint: GMAIL_MCP_ENDPOINT, revision: 1 },
        })),
      },
    });
    const args = {
      operation: "confirm",
      planId: plan.id,
      subject: "Agent suggestion",
      body: { text: "Your interview is booked." },
    };
    let currentParent = parent,
      currentMailbox = owner;
    const resolveCall = vi.fn(async (call: { tool: string }) => ({
      tool: { name: call.tool },
      call,
    }));
    const execute = vi.fn(async function* () {
      yield {
        type: "result",
        data: {
          ...gmailReplyHeaders(
            {
              id: thread,
              messages: [
                {
                  id: currentParent,
                  threadId: thread,
                  payload: {
                    headers: [
                      { name: "Message-ID", value: "<source@example.test>" },
                      { name: "Subject", value: original.subject },
                    ],
                  },
                },
              ],
            },
            thread,
          ),
          mailbox: currentMailbox,
        },
      };
    });
    const scheduling = schedulingTool({
      prisma,
      events: {} as never,
      connector: { execute, resolveCall } as never,
    });
    const prepare = () => {
      vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValueOnce(booked as never);
      return scheduling.prepareSend(args, callWith(ledger()));
    };
    const card = await prepare();
    expect(card).toMatchObject({
      kind: "send_message",
      card: {
        recipients: [booked.candidate.email],
        content: expect.stringContaining("Re: Platform interview"),
      },
      evidence: {
        gmailReplyHeaders: {
          replyThreadId: thread,
          headers: { parentMessageId: parent, inReplyTo: "<source@example.test>", mailbox: owner },
        },
        schedulingApprovalEvidence: { operation: "confirm", bookingEffectId: "event-booking" },
      },
    });
    expect(resolveCall).toHaveBeenCalledWith(
      expect.objectContaining({
        args: {
          to: [booked.candidate.email],
          replyThreadId: thread,
          subject: "Re: Platform interview",
          body: args.body.text,
        },
      }),
      expect.anything(),
    );
    currentParent = "newer-message";
    await expect(prepare()).rejects.toThrow("no longer the current reply");
    currentParent = parent;
    currentMailbox = "other@example.test";
    await expect(prepare()).rejects.toThrow("no longer the current reply");
    expect(resolveCall).toHaveBeenCalledTimes(1);
  });

  it("on a repeated booking reports the verified plan outcome when a completed write omitted guests", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValueOnce({
      ...plan,
      bookingEffectId: "booking",
      bookingStatus: "uncertain",
    } as never);
    const prisma = Object.assign(turnPrisma(), {
      externalEffect: {
        findFirst: vi.fn(async () => ({ id: "booking", runId: "prior", status: "completed" })),
      },
      mcpServer: { findFirst: vi.fn(async () => ({ id: "cal", revision: 1 })) },
    });
    const send = vi.fn();
    const scheduling = (await definitionNamed(
      "recruiting_scheduling",
      prisma,
      send as never,
    )) as SendToolDefinition;
    const result = await scheduling.prepareSend(
      { operation: "book", planId: "plan-1" },
      callWith(ledger()),
    );
    expect(result).toMatchObject({
      settled: { status: "uncertain", automaticRetry: false, effectId: "booking" },
    });
    expect(send).not.toHaveBeenCalled();
  });

  function withEvidence(requestHash: string) {
    const prisma = turnPrisma() as unknown as Record<string, unknown>;
    prisma.botMcpServer = { findFirst: async () => ({ allowAllTools: true, server: { revision: 1 } }) };
    prisma.externalEffect = {
      findFirst: vi.fn(async () => ({
        kind: "create_event",
        result: {
          schedulingApprovalEvidence: {
            kind: "recruiting_scheduling",
            version: 1,
            planId: "plan-1",
            operation: "book",
            requestHash,
            planHash: "a".repeat(64),
            bookingEffectId: null,
          },
        },
      })),
    };
    return prisma as unknown as PrismaClient;
  }

  function bookingDeps(events: object[] = []) {
    return {
      prisma: withEvidence(calendarEvidenceHash(request)), events: {} as never,
      connector: {
        resolveCall: async (call: { route: object }) => ({ tool: { route: call.route, inputSchema: { type: "object" } }, call }),
        async *execute() {
          yield { type: "result", data: { content: [], structuredContent: { events } } };
        },
      } as never,
    };
  }

  it("does not bind or send a previously approved slot taken while the card was open", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(plan as never);
    const send = vi.fn();
    const scheduling = schedulingTool(bookingDeps([{
      id: "new-event", start: { dateTime: interval.startTime }, end: { dateTime: interval.endTime },
    }]), send);
    await expect(scheduling.dispatch(request as never, callWith(ledger()), "effect-1")).rejects.toThrow("busy");
    expect(bindRecruitingSchedulingOperation).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it.each([
    ["ready", 1],
    ["delayed", 2],
    ["pending", 3],
    ["offline", 1],
    ["changed", 1],
    ["abort", 1],
    ["expired", 1],
  ] as const)("reads Meet on the original calendar without resending (%s)", async (state, count) => {
    vi.useFakeTimers({ now: Date.parse("2027-01-11T18:00:00Z") });
    const video = {
      ...plan,
      addGoogleMeetUrl: true,
      calendar: { ...plan.calendar, start: "2027-01-14T18:30:00Z", end: "2027-01-14T19:00:00Z" },
      interviewer: { name: "Sam", email: "sam@example.test" },
    };
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(video as never);
    const booked = {
      id: "event-a",
      start: { dateTime: video.calendar.start },
      end: { dateTime: video.calendar.end },
      attendees: [{ email: video.candidate.email }, { email: video.interviewer.email }],
    };
    const conferenceUrl = "https://meet.google.com/abc-defg-hij";
    const send = vi.fn(async () => ({
      status: "sent" as const, result: { structuredContent: booked },
    }));
    const controller = new AbortController();
    const ids = new Set<string>();
    const read = vi.fn(async (route: unknown, id: string, call: ToolCall) => {
      ids.add(call.invocationId);
      if (state === "offline") throw new Error("offline");
      if (state === "abort") controller.abort();
      if (state === "expired") vi.setSystemTime(new Date(video.calendar.start));
      if (state === "changed") return { structuredContent: { ...booked, attendees: [] } };
      return {
        structuredContent: state === "ready" || (state === "delayed" && ids.size === 2)
          ? { ...booked, conferenceUrl }
          : booked,
      };
    });
    const scheduling = schedulingTool(bookingDeps(), send, read);
    const call = { ...callWith(ledger()), signal: controller.signal };
    const dispatched = scheduling.dispatch(request as never, call, "effect-1");
    await vi.runAllTimersAsync();
    const ready = state === "ready" || state === "delayed";
    await expect(dispatched).resolves.toMatchObject({
      status: "sent",
      result: { eventId: booked.id, ...(ready ? { conferenceUrl } : { meetingLinkPending: true }) },
    });
    expect(read).toHaveBeenCalledTimes(count);
    expect(ids.size).toBe(count);
    for (const [route, id] of read.mock.calls) {
      expect(route).toMatchObject({ resourceId: "cal", resourceRevision: 1 });
      expect(id).toBe(booked.id);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("books only the request the card showed, once, through the connector send", async () => {
    vi.mocked(loadVerifiedRecruitingSchedulingPlan).mockResolvedValue(plan as never);
    const send = vi.fn(async () => ({ status: "sent" as const, result: { booked: true } }));
    const scheduling = schedulingTool(bookingDeps(), send);
    // A plan whose request differs from the card's is refused before anything is sent.
    const changed = (await definitionNamed(
      "recruiting_scheduling",
      withEvidence("b".repeat(64)),
      send as never,
    )) as SendToolDefinition;
    await expect(
      changed.dispatch(request as never, callWith(ledger()), "effect-1"),
    ).rejects.toThrow("nothing was sent");
    expect(send).not.toHaveBeenCalled();
    expect(bindRecruitingSchedulingOperation).not.toHaveBeenCalled();
    await expect(
      scheduling.dispatch(request as never, callWith(ledger()), "effect-1"),
    ).resolves.toEqual({ status: "sent", result: { booked: true } });
    expect(bindRecruitingSchedulingOperation).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ args: { summary: "Interview", ...interval }, schedulingCandidate: plan.candidate.email }),
      "effect-1",
      {},
    );
  });
});

describe("recruiting_crm_import", () => {
  const input = {
    roleId: "role",
    candidateKey: "linkedin:/in/jane-doe",
    bindingEffectId: "binding-1",
    sourceEffectId: "page-1",
    rowIndex: 0,
  };
  const route = {
    connectorId: "mcp",
    resourceId: "crm",
    resourceRevision: 1,
    toolName: "crm_import_candidate",
  };

  it("sends nothing and reports an import whose earlier outcome is unknown", async () => {
    vi.mocked(resolveRecruitingCrmImport).mockResolvedValue({
      route,
      args: { a: 1 },
      effect: { kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(admitRecruitingCrmImport).mockResolvedValue({
      status: "unknown",
      effect: { id: "effect-1" },
    } as never);
    const send = vi.fn();
    const crmImport = (await definitionNamed(
      "recruiting_crm_import",
      turnPrisma(),
      send as never,
    )) as ActionToolDefinition;
    await expect(crmImport.run(input, callWith(ledger()))).rejects.toThrow("unknown outcome");
    expect(send).not.toHaveBeenCalled();
  });

  it("calls the connector once under the effect the import claimed", async () => {
    vi.mocked(resolveRecruitingCrmImport).mockResolvedValue({
      route,
      args: { a: 1 },
      effect: { kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(admitRecruitingCrmImport).mockResolvedValue({
      status: "ready",
      effect: { id: "effect-1", kind: "crm__crm_import_candidate", request: ["stored"] },
    } as never);
    vi.mocked(claimRecruitingCrmImport).mockResolvedValue(true);
    const send = vi.fn(async () => ({ status: "sent" as const, result: { imported: true } }));
    const crmImport = (await definitionNamed(
      "recruiting_crm_import",
      turnPrisma(),
      send as never,
    )) as ActionToolDefinition;
    await expect(crmImport.run(input, callWith(ledger()))).resolves.toEqual({ imported: true });
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      { tool: { name: "crm__crm_import_candidate", route }, args: { a: 1 } },
      "effect-1",
      {},
      { begun: true },
    );
    expect(vi.mocked(admitRecruitingCrmImport).mock.calls[0]?.[4]).toEqual({
      effectKind: "crm__crm_import_candidate",
      effectRequest: ["stored"],
    });
  });
});

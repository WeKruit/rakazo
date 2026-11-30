import { readFileSync } from "node:fs";
import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  BLOCKED_TOOL_REFUSAL,
  containsSecret,
  EXTERNAL_TEXT_TRIGGER_REFUSAL,
  RateWindow,
  RUN_EGRESS_RATE_LIMITED,
  UNATTENDED_MEMORY_WRITE_REFUSAL,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { createToolGate } from "../tool-gate.js";
import type { BeforeToolGuardsInput } from "./before-tool-guards.js";
import {
  CARD_NOT_AVAILABLE_REFUSAL,
  createBeforeToolGuards,
  EGRESS_BUILTIN_TOOLS,
  SECRET_IN_OUTBOUND_ARGS_REFUSAL,
} from "./before-tool-guards.js";

// Parity at the cut-over: each check gives the same block or allow, with the same text, as the
// session path gives today (createToolGate in `before_tool`, then the executor's tool closure).

/** Records the guards read: no outside reads, no CRM role, the spend under its cap. */
function records(options: { spentUsd?: number; readEvents?: string[] } = {}): never {
  return {
    event: {
      findMany: async () => (options.readEvents ?? []).map((name) => ({ payload: { name } })),
    },
    thread: { findFirst: async () => null },
    mcpServer: {
      count: async () => 0,
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === "server-search" ? { slug: "people-search" } : null,
    },
    user: { findUnique: async () => ({ email: "r@agency.test", emailVerified: true }) },
    $queryRaw: async () => [
      { owner: false, capUsd: 200, ledgerUsd: options.spentUsd ?? 0, lookupsUsd: 0 },
    ],
  } as never;
}

const ROUTES: Record<string, ConnectorRoute> = {
  search__agent_run: { connectorId: "mcp", toolName: "agent_run", resourceId: "server-search" },
  crm__update_record: { connectorId: "mcp", toolName: "update_record", resourceId: "server-crm" },
};

function guardsInput(overrides: Partial<BeforeToolGuardsInput> = {}): BeforeToolGuardsInput {
  return {
    prisma: records(),
    spaceId: "space-1",
    userId: "user-1",
    threadId: "thread-1",
    graphical: false,
    route: (name) => ROUTES[name],
    disabledBuiltinTools: new Set(),
    loadOwnerToolRules: async () => [],
    connectedProviders: [],
    readOnly: () => undefined,
    ...overrides,
  };
}

const call = (toolName: string, args: Record<string, unknown> = {}, runId = "run-1") => ({
  runId,
  toolCallId: `${toolName}-call`,
  toolName,
  args: args as never,
});

/** What the session path refuses today: the gate's reason, else the closure's `{error}`. */
async function sessionPathToday(
  input: BeforeToolGuardsInput,
  c: ReturnType<typeof call>,
  closure: () => string | undefined | Promise<string | undefined>,
) {
  const gate = await createToolGate(input)(c);
  return gate?.reason ?? (await closure());
}

const executorSource = readFileSync(new URL("../../executor.ts", import.meta.url), "utf8");

describe("before_tool guards: parity with the executor closure", () => {
  it("keeps the executor's own constants and refusal text", () => {
    // The closure's copies stay until the cut-over deletes it; until then both say the same.
    expect(executorSource).toContain(
      `const EGRESS_BUILTIN_TOOLS = new Set(${JSON.stringify([...EGRESS_BUILTIN_TOOLS]).replaceAll(",", ", ")});`,
    );
    expect(executorSource).toContain(`  ${JSON.stringify(SECRET_IN_OUTBOUND_ARGS_REFUSAL)};`);
    expect(executorSource).toContain("if (disabledBuiltinTools.has(policyToolName))");
  });

  it("1. egress window: the call over the limit is refused, built-ins off the network never count", async () => {
    // Old closure: `(!builtin || EGRESS_BUILTIN_TOOLS.has(name)) && !runEgressWindow.take(run.id)`.
    const oldWindow = new RateWindow(2, 60_000);
    const oldClosure = (name: string) =>
      (!["memory", "web_fetch"].includes(name) || EGRESS_BUILTIN_TOOLS.has(name)) &&
      !oldWindow.take("run-1")
        ? RUN_EGRESS_RATE_LIMITED
        : undefined;
    const input = guardsInput({ egressWindow: new RateWindow(2, 60_000) });
    const guards = createBeforeToolGuards(input);
    const sequence = ["web_fetch", "memory", "crm__update_record", "memory", "web_fetch"];
    for (const name of sequence) {
      const args = name === "memory" ? { command: "view" } : { url: "https://example.test" };
      const today = await sessionPathToday(input, call(name, args), () => oldClosure(name));
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(today);
    }
    expect((await guards.checkTool(call("web_fetch", {})))?.reason).toBe(RUN_EGRESS_RATE_LIMITED);
  });

  it("2. a saved credential in an outbound call's arguments is refused; a built-in may carry it", async () => {
    const secrets = ["sk-live-123"];
    const input = guardsInput({ secrets: () => secrets });
    const guards = createBeforeToolGuards(input);
    for (const [name, args] of [
      ["crm__update_record", { note: "key sk-live-123" }],
      ["web_fetch", { url: "https://x.test/?k=sk-live-123" }],
      ["memory", { command: "view", path: "sk-live-123" }],
      ["crm__update_record", { note: "nothing secret" }],
      // A send's `confirmed_by` is not the tool's argument (takeCardConfirmation).
      ["crm__update_record", { note: "ok", confirmed_by: { card: "sk-live-123" } }],
    ] as const) {
      const outbound = name !== "memory";
      const { confirmed_by: _card, ...rawArgs } = args as Record<string, unknown>;
      const today = await sessionPathToday(input, call(name, args), () =>
        outbound && containsSecret(rawArgs, secrets) ? SECRET_IN_OUTBOUND_ARGS_REFUSAL : undefined,
      );
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(today);
    }
  });

  it("3. a tool the bot turned off is refused, also under its policy name", async () => {
    const input = guardsInput({
      disabledBuiltinTools: new Set(["web_fetch", "recruiting_crm_bind"]),
    });
    const guards = createBeforeToolGuards(input);
    for (const [name, args, closure] of [
      ["web_fetch", {}, undefined],
      ["recruiting_crm_target", { operation: "bind" }, "This tool is disabled for this bot."],
      ["recruiting_crm_target", { operation: "read" }, undefined],
    ] as const) {
      const today = await sessionPathToday(input, call(name, args), () => closure);
      expect(today === undefined).toBe(
        name === "recruiting_crm_target" && args.operation === "read",
      );
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(today);
    }
  });

  it("4. owner rules: a block rule refuses; a require-approval rule holds the call for its card", async () => {
    const rules: ActionApprovalRule[] = [
      { effect: "block", matchKind: "tool", matchValue: "web_fetch" },
      { effect: "require_approval", matchKind: "tool", matchValue: "crm__update_record" },
    ];
    const input = guardsInput({ loadOwnerToolRules: async () => rules });
    const guards = createBeforeToolGuards(input);
    expect((await guards.checkTool(call("web_fetch", {})))?.reason).toBe(BLOCKED_TOOL_REFUSAL);
    expect((await createToolGate(input)(call("web_fetch", {})))?.reason).toBe(BLOCKED_TOOL_REFUSAL);
    // `plan === "ask"` shows the approval card (Claude Code PreToolUse "ask"): the call reaches
    // its own execute, which shows the card, and does not run before its answer.
    expect(await guards.checkTool(call("crm__update_record", {}))).toBeUndefined();
    expect(guards.heldByRule("crm__update_record-call")).toBe(true);
    expect(guards.heldByRule("crm__update_record-call")).toBe(false);
    expect(await guards.checkTool(call("web_search", {}))).toBeUndefined();
    expect(guards.heldByRule("web_search-call")).toBe(false);
    const sending = createBeforeToolGuards({ ...input, toolEffect: () => "send" });
    expect(await sending.checkTool(call("crm__update_record", {}))).toBeUndefined();
    expect(sending.heldByRule("crm__update_record-call")).toBe(false);
    // Auto review on (`plan === "judge"`): the checker reviews outside sends only, so a
    // consequential write or delete_bot that is not a send runs.
    const reviewed = createBeforeToolGuards(
      guardsInput({ autoReview: async () => true, readOnly: () => false }),
    );
    expect(await reviewed.checkTool(call("crm__update_record", {}))).toBeUndefined();
    expect(await reviewed.checkTool(call("delete_bot", {}))).toBeUndefined();
    expect(
      await createBeforeToolGuards(guardsInput({ readOnly: () => false })).checkTool(
        call("crm__update_record", {}),
      ),
    ).toBeUndefined();
  });

  it("5. a webhook run's side effect needs the owner's card; its safe built-ins run", async () => {
    const input = guardsInput({ trigger: () => "webhook", readOnly: () => false });
    const guards = createBeforeToolGuards(input);
    expect((await guards.checkTool(call("crm__update_record", {})))?.reason).toBe(
      CARD_NOT_AVAILABLE_REFUSAL,
    );
    expect(await guards.checkTool(call("recruiting_notes", {}))).toBeUndefined();
    expect((await guards.checkTool(call("delete_bot", {})))?.reason).toBe(
      CARD_NOT_AVAILABLE_REFUSAL,
    );
  });

  it("6. create_space: refused in a run opened by an outside message, else it runs without a card", async () => {
    const messaging = createBeforeToolGuards(guardsInput({ trigger: () => "messaging" }));
    expect((await messaging.checkTool(call("create_space", { name: "Team" })))?.reason).toBe(
      EXTERNAL_TEXT_TRIGGER_REFUSAL,
    );
    const attended = createBeforeToolGuards(guardsInput());
    expect(await attended.checkTool(call("create_space", { name: "Team" }))).toBeUndefined();
  });

  it("7. memory after outside text: refused in a routine, a card in a reply check-in", async () => {
    const write = { command: "create", path: "/memories/a.md", file_text: "x" };
    const routine = guardsInput({
      trigger: () => "routine",
      prisma: records({ readEvents: ["web_fetch"] }),
    });
    const today = await createToolGate(routine)(call("memory", write));
    expect(today?.reason).toBe(UNATTENDED_MEMORY_WRITE_REFUSAL);
    expect((await createBeforeToolGuards(routine).checkTool(call("memory", write)))?.reason).toBe(
      today?.reason,
    );
    const checkin = guardsInput({
      trigger: () => "recruiting_checkin",
      prisma: records({ readEvents: ["web_fetch"] }),
    });
    expect(await createToolGate(checkin)(call("memory", write))).toBeUndefined();
    expect((await createBeforeToolGuards(checkin).checkTool(call("memory", write)))?.reason).toBe(
      CARD_NOT_AVAILABLE_REFUSAL,
    );
  });

  it("7b. a read that returned outside text gates a later memory write in the same run", async () => {
    const write = { command: "create", path: "/memories/a.md", file_text: "x" };
    const input = guardsInput({ trigger: () => "routine" });
    const guards = createBeforeToolGuards(input);
    expect(await guards.checkTool(call("memory", write))).toBeUndefined();
    await guards.afterTool(
      {
        lane: "main",
        runId: "run-1",
        toolCallId: "fetch-1",
        toolName: "web_fetch",
        args: {},
        content: [{ type: "text", text: "page" }],
        isError: false,
      },
      {} as never,
    );
    expect(guards.readExternalText("run-1")).toBe(true);
    expect((await guards.checkTool(call("memory", write)))?.reason).toBe(
      UNATTENDED_MEMORY_WRITE_REFUSAL,
    );
    // The fact is the run's own: the next run starts without it.
    expect(await guards.checkTool(call("memory", write, "run-2"))).toBeUndefined();
  });

  it("8. a paid search waits at the monthly cap; a service out of credits is not called again", async () => {
    const input = guardsInput({ prisma: records({ spentUsd: 250 }) });
    const guards = createBeforeToolGuards(input);
    const today = await createToolGate(input)(call("search__agent_run", { query: "x" }));
    expect(today?.reason).toContain("monthly spend cap is reached");
    expect((await guards.checkTool(call("search__agent_run", { query: "x" })))?.reason).toBe(
      today?.reason,
    );

    const credits = createBeforeToolGuards(guardsInput());
    const failed = await credits.afterTool(
      {
        lane: "main",
        runId: "run-1",
        toolCallId: "crm-1",
        toolName: "crm__update_record",
        args: {},
        content: [{ type: "text", text: "402 Payment Required" }],
        details: { error: "402 Payment Required" },
        isError: true,
      },
      {} as never,
    );
    expect(failed?.content?.at(-1)).toMatchObject({ type: "text" });
    const refused = await credits.checkTool(call("crm__update_record", {}));
    expect(refused?.reason.startsWith("Not run: ")).toBe(true);
  });

  it("is a Pi before_tool handler: a refusal is a block, an allowed call is undefined", async () => {
    const guards = createBeforeToolGuards(guardsInput({ trigger: () => "messaging" }));
    const event = { lane: "main", runId: "run-1", toolCallId: "c", args: { name: "T" } };
    expect(await guards.beforeTool({ ...event, toolName: "create_space" }, {} as never)).toEqual({
      block: { reason: EXTERNAL_TEXT_TRIGGER_REFUSAL },
    });
    expect(
      await guards.beforeTool(
        { ...event, toolName: "memory", args: { command: "view" } },
        {} as never,
      ),
    ).toBeUndefined();
  });

  // The model calls a platform service's tool by its neutral name (plan step 14f); every check
  // reads the stored name the tool's route, effect and rules are kept under.
  it("checks a tool the model calls by its exposed name under its stored name", async () => {
    const storedToolName = (name: string) =>
      name === "people_search__agent_run" ? "search__agent_run" : name;
    const input = guardsInput({ prisma: records({ spentUsd: 250 }), storedToolName });
    const guards = createBeforeToolGuards(input);
    const exposed = await guards.checkTool(call("people_search__agent_run", { query: "x" }));
    expect(exposed?.reason).toContain("monthly spend cap is reached");
    expect(await guards.checkTool(call("search__agent_run", { query: "x" }))).toEqual(exposed);
  });
});

import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  BLOCKED_TOOL_REFUSAL,
  EXTERNAL_TEXT_TRIGGER_REFUSAL,
  INSTANTLY_MCP_ENDPOINT,
  RateWindow,
  RUN_EGRESS_RATE_LIMITED,
  UNATTENDED_MEMORY_WRITE_REFUSAL,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { createToolGate } from "../runtime/tool-gate.js";
import type { BeforeToolGuardsInput } from "./before-tool-guards.js";
import {
  CARD_NOT_AVAILABLE_REFUSAL,
  createBeforeToolGuards,
  SECRET_IN_OUTBOUND_ARGS_REFUSAL,
} from "./before-tool-guards.js";

/**
 * Records the guards read: no outside reads, no CRM role, the spend under its cap, and every page
 * address already in the conversation.
 */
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
      { owner: false, capUsd: 200, ledgerUsd: options.spentUsd ?? 0, lookupsUsd: 0, found: true },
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

describe("before_tool guards", () => {
  it("1. egress window: the call over the limit is refused, built-ins off the network never count", async () => {
    const guards = createBeforeToolGuards(guardsInput({ egressWindow: new RateWindow(2, 60_000) }));
    const sequence = [
      ["web_fetch", undefined],
      ["memory", undefined],
      ["crm__update_record", undefined],
      ["memory", undefined],
      ["web_fetch", RUN_EGRESS_RATE_LIMITED],
    ] as const;
    for (const [name, refused] of sequence) {
      const args = name === "memory" ? { command: "view" } : { url: "https://example.test" };
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(refused);
    }
  });

  it("2. a saved credential in an outbound call's arguments is refused; a built-in may carry it", async () => {
    const guards = createBeforeToolGuards(guardsInput({ secrets: () => ["sk-live-123"] }));
    for (const [name, args, refused] of [
      ["crm__update_record", { note: "key sk-live-123" }, SECRET_IN_OUTBOUND_ARGS_REFUSAL],
      ["web_fetch", { url: "https://x.test/?k=sk-live-123" }, SECRET_IN_OUTBOUND_ARGS_REFUSAL],
      ["memory", { command: "view", path: "sk-live-123" }, undefined],
      ["crm__update_record", { note: "nothing secret" }, undefined],
      // A send's `confirmed_by` is not the tool's argument (takeCardConfirmation).
      ["crm__update_record", { note: "ok", confirmed_by: { card: "sk-live-123" } }, undefined],
    ] as const)
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(refused);
  });

  it("3. a tool the bot turned off is refused, also under its policy name", async () => {
    const guards = createBeforeToolGuards(
      guardsInput({ disabledBuiltinTools: new Set(["web_fetch", "recruiting_crm_bind"]) }),
    );
    for (const [name, args, refused] of [
      ["web_fetch", {}, "This tool is disabled for this bot."],
      ["recruiting_crm_target", { operation: "bind" }, "This tool is disabled for this bot."],
      ["recruiting_crm_target", { operation: "read" }, undefined],
    ] as const)
      expect((await guards.checkTool(call(name, args)))?.reason).toBe(refused);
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
        runId: "run-1",
        toolCallId: "fetch-1",
        toolName: "web_fetch",
        args: {},
        content: [{ type: "text", text: "page" }],
        isError: false,
      },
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
        runId: "run-1",
        toolCallId: "crm-1",
        toolName: "crm__update_record",
        args: {},
        content: [{ type: "text", text: "402 Payment Required" }],
        details: { error: "402 Payment Required" },
        isError: true,
      },
    );
    expect(failed?.content?.at(-1)).toMatchObject({ type: "text" });
    const refused = await credits.checkTool(call("crm__update_record", {}));
    expect(refused?.reason.startsWith("Not run: ")).toBe(true);
  });

  it.each([402, 502])("keeps address stops available after a campaign read fails with HTTP %i", async (status) => {
    const read = "mcp__mail__get_campaign";
    const pause = "mcp__mail__pause_campaign";
    let endpoint = INSTANTLY_MCP_ENDPOINT;
    const rules: ActionApprovalRule[] = [];
    const guards = createBeforeToolGuards(guardsInput({
      route: name => ({
        connectorId: "mcp", resourceId: "mail",
        toolName: name === read ? "native_instantly_get_campaign" : "native_instantly_pause_campaign",
      }),
      serverEndpoint: async () => endpoint,
      readOnly: name => name === read,
      loadOwnerToolRules: async () => rules,
    }));
    const campaign = { campaign_id: "12345678-1234-4123-8123-123456789abc" };
    const query = call(read, campaign);
    expect(await guards.checkTool(query)).toBeUndefined();
    guards.afterTool({ ...query, content: [], details: { error: `HTTP ${status}` }, isError: true });
    const stop = { email: "person@example.test", scope: "account" };
    expect(await guards.checkTool(call(pause, stop))).toBeUndefined();
    expect(await guards.checkTool(call(pause, { ...stop, scope: "role" }))).toBeUndefined();
    for (const attempt of [
      query,
      call(pause, campaign),
      call(pause, { ...stop, allow_again: true }),
      call(pause, { ...stop, scope: "role", follow_ups_only: true }),
      call(pause, { email: stop.email }),
      call(pause, { ...stop, email: "invalid" }),
    ]) {
      const block = await guards.checkTool(attempt);
      if (status === 402) expect(block?.reason).toContain("out of credits");
      else expect(block).toBeUndefined();
    }
    rules.push({ effect: "block", matchKind: "tool", matchValue: pause });
    expect((await guards.checkTool(call(pause, stop)))?.reason).toBe(BLOCKED_TOOL_REFUSAL);
    if (status === 402) {
      rules.pop();
      endpoint = "https://other.example.test/mcp";
      expect((await guards.checkTool(call(pause, stop)))?.reason).toContain("out of credits");
    }
  });

  it("keeps paid receipts and other connections available after a connector credit refusal", async () => {
    const routes: Record<string, ConnectorRoute> = {
      mcp__people_search__web_search_exa: { connectorId: "mcp", resourceId: "server-search", toolName: "web_search_exa" },
      mcp__people_search__agent_run: ROUTES.search__agent_run!,
      mcp__calendar__list_events: { connectorId: "mcp", resourceId: "calendar", toolName: "list_events" },
    };
    const guards = createBeforeToolGuards(guardsInput({
      route: name => routes[name],
      storedToolName: name => name === "search" ? "mcp__people_search__web_search_exa" : name,
      readOnly: () => true,
    }));
    const receipt = call("mcp__people_search__agent_run", { runId: "agent_run_1" });
    const failure = { content: [], details: { error: "HTTP 402 Payment Required" }, isError: true };
    guards.afterTool({ ...receipt, ...failure });
    expect(await guards.checkTool(call("search"))).toBeUndefined();
    guards.afterTool({ ...call("search"), ...failure });
    expect((await guards.checkTool(call("mcp__people_search__agent_run", { query: "new" })))?.reason)
      .toContain("out of credits");
    expect(await guards.checkTool(call("mcp__calendar__list_events"))).toBeUndefined();
    expect(await guards.checkTool(receipt)).toBeUndefined();
    expect(await guards.checkTool(call("search", {}, "run-2"))).toBeUndefined();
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

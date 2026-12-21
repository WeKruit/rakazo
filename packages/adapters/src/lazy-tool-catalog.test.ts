import type { ConnectorTool } from "@rakazo/adapter-kit";
import { operationParameterVariants, toolOperations } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { recruitingToolText } from "@rakazo/agent/tools/recruiting/definition";
import { createToolSearch } from "@rakazo/agent/runtime/tool-search";
import { builtinAgentTools } from "@rakazo/agent/tools/registry";
import {
  assertConnectorToolArgs,
  parseConnectorToolArgs,
  catalogEntries,
  catalogGroupLabel,
  DIRECT_TOOL_LIMIT,
  deferTools,
  disambiguateInstalledToolNames,
  formatNameIndexText,
  NAME_INDEX_MAX_NAMES,
  resolveRoutedCall,
  searchCatalog,
  TOOL_SEARCH_LIMIT,
  uniquifyInstalledToolName,
} from "./lazy-tool-catalog.js";

it("uses local operation references for both the discovery index and variant validation", () => {
  const schema = {
    $defs: { allowed: { type: "string", enum: ["list", "open"] } },
    anyOf: [{ properties: { operation: { $ref: "#/$defs/allowed" } }, required: ["operation"] }],
  };
  expect(toolOperations(schema)).toEqual(["list", "open"]);
  expect(toolOperations({ ...schema, properties: schema.anyOf[0]!.properties })).toEqual(["list", "open"]);
  expect(operationParameterVariants(schema).map(op => op.signature)).toEqual(["list()", "open()"]);
});

it("advertises every declared operation to the model, including enum and non-strict variants", () => {
  for (const tool of builtinAgentTools) {
    const schema = tool.inputSchema;
    const branches = schema.oneOf ?? schema.anyOf;
    if (!Array.isArray(branches)) continue;
    const declared = branches.flatMap(branch => {
      const op = branch.properties?.operation;
      return op?.enum ?? (op?.const ? [op.const] : []);
    });
    if (!declared.length) continue;
    const operations = operationParameterVariants(schema);
    expect(operations.map(op => op.name), tool.name).toEqual(declared);
    const { description } = recruitingToolText(tool.name);
    for (const op of operations) expect(description).toContain(op.signature);
  }
});

it("distinguishes a role card selection from a page display flag in instructions and diagnostics", () => {
  const { description, parameters } = recruitingToolText("recruiting_candidates");
  expect(description).toMatch(/roles\([^)]*show\?:string\[1\.\.10\]/);
  expect(description).toMatch(/list\([^)]*show\?:boolean/);
  const schema = JSON.parse(JSON.stringify(parameters));
  const call = { operation: "roles", show: ["role-a", "role-b"] };
  expect(parseConnectorToolArgs(schema, call)).toEqual(call);
  expect(() => parseConnectorToolArgs(schema, { ...call, show: true })).toThrow("show?:string[1..10]");
});

it("offers no separate search-target operation, and reports misplaced fields before execution", () => {
  // A request's target travels as searchTarget on the people-search dispatch (user decision 2026-12-06).
  const { description, parameters } = recruitingToolText("recruiting_research");
  const schema = JSON.parse(JSON.stringify(parameters));
  expect(description).not.toContain("set_search_target(");
  expect(() => assertConnectorToolArgs(schema, { operation: "set_search_target", asked: 1, initialBudget: null }))
    .toThrow();
  expect(() => assertConnectorToolArgs(schema, { operation: "save_search", expectedRoleRevision: 2, roleId: "other" }))
    .toThrow(/Expected save_search\(expectedRoleRevision:integer\)/);
  expect(() => assertConnectorToolArgs(schema, { operation: "save_search", expectedRoleRevision: 2 })).not.toThrow();
});

it("lets the server supply missing source references but still diagnoses missing intent", () => {
  // Stage 12-16: a hold on a forwarded turn came back only as "✖ Invalid input", twice, and was
  // never saved; the call had left out sourceRefs.
  const schema = JSON.parse(JSON.stringify(recruitingToolText("recruiting_feedback").parameters));
  const hold = {
    intent: { basis: "direct", quote: "don't contact her" },
    roleId: "role-1",
    target: "candidate",
    summary: "Do not contact Mira Chen",
    operation: "hold",
    candidateKeys: ["contact:mira@example.com"],
    candidateRevisions: [{ candidateKey: "contact:mira@example.com", expectedRevision: 0 }],
    expectedRoleRevision: 1,
  };
  expect(parseConnectorToolArgs(schema, hold)).toEqual(hold);
  const { intent: _intent, ...missing } = hold;
  expect(() => assertConnectorToolArgs(schema, missing)).toThrow(/intent/);
});

it("accepts a call that left out a union key only one variant can have", () => {
  // Prod 12-19: "Drop those four" sent pass on four people without target:"candidate"; the call
  // came back "✖ Invalid input", the drop was never saved and one of them was posted again.
  const schema = JSON.parse(JSON.stringify(recruitingToolText("recruiting_feedback").parameters));
  const pass = {
    intent: { basis: "direct", quote: "Drop those four" },
    roleId: "role-1",
    summary: "Dropped",
    operation: "pass",
    sourceRefs: [],
    candidateKeys: ["linkedin:/in/a"],
    candidateRevisions: [{ candidateKey: "linkedin:/in/a", expectedRevision: 0 }],
    expectedRoleRevision: 1,
  };
  for (const operation of ["pass", "hold", "resume", "review"]) {
    expect(parseConnectorToolArgs(schema, { ...pass, operation })).toEqual({ ...pass, operation, target: "candidate" });
  }
  expect(() => parseConnectorToolArgs(schema, { ...pass, target: "round" })).toThrow();
  expect(() => parseConnectorToolArgs(schema, { target: "role", intent: pass.intent })).toThrow();
});

it("does not infer consent from an operation", () => {
  const schema = { anyOf: [{
    type: "object", properties: { operation: { const: "send" }, confirmed: { const: true } },
    required: ["operation", "confirmed"], additionalProperties: false,
  }] };
  expect(() => parseConnectorToolArgs(schema, { operation: "send" })).toThrow();
});

function tools(count: number, group = "source"): ConnectorTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `tool_${String(index).padStart(2, "0")}`,
    description: "Shared catalog result",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    route: {
      connectorId: "test",
      resourceId: `source-${index}`,
      toolName: `tool-${index}`,
      catalogGroup: group,
    },
  }));
}

function multiGroupTools(): ConnectorTool[] {
  return [
    {
      name: "mcp__gmail__send",
      description: "Send mail",
      inputSchema: { type: "object", properties: { to: { type: "string" } } },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "send",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__read",
      description: "Read mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "read",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__list",
      description: "List mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "list",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__hubspot__list_contacts",
      description: "List contacts",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "list_contacts",
        catalogGroup: "hubspot",
      },
    },
    {
      name: "mcp__hubspot__get_deal",
      description: "Get deal",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "get_deal",
        catalogGroup: "hubspot",
      },
    },
  ];
}

describe("lazy tool catalog", () => {
  it("offers tools directly at the limit and defers the rest above it", () => {
    expect(deferTools(tools(DIRECT_TOOL_LIMIT)).some((tool) => tool.deferred)).toBe(false);
    const many = tools(DIRECT_TOOL_LIMIT + 1);
    const kept = new Set([many[0]!]);
    const deferred = deferTools(many, kept);
    expect(deferred).toHaveLength(21);
    expect(deferred[0]?.deferred).toBeUndefined();
    expect(deferred.slice(1).every((tool) => tool.deferred)).toBe(true);
  });

  it("embeds a compact name index in the one search's description when it fits", () => {
    const { tool } = createToolSearch(multiGroupTools());
    expect(tool.name).toBe("connectors_search_tools");
    expect(tool.description).toContain("gmail:");
    expect(tool.description).toContain("mcp__gmail__list, mcp__gmail__read, mcp__gmail__send");
    expect(tool.description).not.toContain("Send mail");
  });

  it("resolves a routed call to the routed tool with parsed args", () => {
    const catalog = tools(2);
    const resolved = resolveRoutedCall(
      { tool: "tool-1", args: { value: "x" }, executionId: "e", route: catalog[1]!.route },
      catalog,
    );
    expect(resolved?.tool.name).toBe("tool_01");
    expect(resolved?.call.args).toEqual({ value: "x" });
    expect(() =>
      resolveRoutedCall(
        { tool: "x", args: {}, executionId: "e", route: { ...catalog[1]!.route!, toolName: "x" } },
        catalog,
      ),
    ).toThrow(/No tool x/);
    expect(() =>
      resolveRoutedCall(
        { tool: "tool-1", args: { value: 1 }, executionId: "e", route: catalog[1]!.route },
        catalog,
      ),
    ).toThrow();
  });

  it("matches a query that lists several words or tool names", () => {
    const entries = catalogEntries(multiGroupTools());
    const result = searchCatalog(entries, { group: "gmail", query: "send mail, read draft" });
    const names = "tools" in result ? result.tools.map((tool) => tool.name) : [];
    expect(names.slice(0, 2).sort()).toEqual(["mcp__gmail__read", "mcp__gmail__send"]);
    expect(searchCatalog(entries, { query: "nothing here at all" })).toMatchObject({ tools: [] });
  });

  it("ranks the tool that matches most of a long query above one matching a single common word", () => {
    const tool = (name: string, description: string): ConnectorTool => ({
      name,
      description,
      inputSchema: { type: "object" },
      route: { connectorId: "test", resourceId: "mail", toolName: name, catalogGroup: "mail" },
    });
    const entries = catalogEntries([
      tool("get_email", "Reads one email by id."),
      tool("list_mailbox_emails", "Lists the emails in one mailbox."),
      tool(
        "create_campaign",
        "Outside a role, this is how to send a new one-off email (compose and send to any address, not a reply in an existing thread) to someone named.",
      ),
    ]);
    const result = searchCatalog(entries, {
      group: "mail",
      query: "send new email to arbitrary recipient compose outbound email outside existing thread",
    });
    const names = "tools" in result ? result.tools.map((found) => found.name) : [];
    expect(names[0]).toBe("create_campaign");
  });

  it("returns an empty catalog as an empty tool list", () => {
    expect(catalogEntries([])).toEqual([]);
    expect(searchCatalog([], { query: "anything" })).toMatchObject({ tools: [] });
  });

  // team-stuck-tell-me 11-16: asked to book an interview with no calendar connected, the
  // scheduler searched, found nothing and asked the recruiter for times instead of offering it.
  // Like Claude Code's and Pi's tool search: no match is an empty answer, with no instruction.
  it("answers a search that finds nothing with no tools and nothing else", () => {
    const result = searchCatalog(catalogEntries(multiGroupTools()), {
      query: "get_availability create_calendar_event",
    });
    expect(result).toEqual({ tools: [] });
  });

  it("lists grouped names for an empty query without dumping schemas", () => {
    const result = searchCatalog(catalogEntries(multiGroupTools()), {});
    expect(result).toEqual({
      index: [
        { group: "gmail", names: ["mcp__gmail__list", "mcp__gmail__read", "mcp__gmail__send"] },
        { group: "hubspot", names: ["mcp__hubspot__get_deal", "mcp__hubspot__list_contacts"] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("inputSchema");
    expect(JSON.stringify(result)).not.toContain("Send mail");
  });

  it("expands one group to its names", () => {
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["mcp__gmail__list", "mcp__gmail__read", "mcp__gmail__send"],
    });
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "missing" })).toEqual({
      group: "missing",
      names: [],
      error: "Unknown or empty group",
    });
  });

  it("keeps case-distinct group labels separate when filtering", () => {
    const mixed = [
      ...tools(2, "Gmail").map((tool, index) => ({
        ...tool,
        name: `Upper_${index}`,
        route: { ...tool.route!, toolName: `Upper_${index}` },
      })),
      ...tools(2, "gmail").map((tool, index) => ({
        ...tool,
        name: `lower_${index}`,
        route: { ...tool.route!, toolName: `lower_${index}` },
      })),
    ];
    const entries = catalogEntries(mixed);
    expect(searchCatalog(entries, { group: "Gmail" })).toEqual({
      group: "Gmail",
      names: ["Upper_0", "Upper_1"],
    });
    expect(searchCatalog(entries, { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["lower_0", "lower_1"],
    });
    const listed = searchCatalog(entries, {});
    expect("index" in listed && listed.index).toEqual(
      [
        { group: "Gmail", names: ["Upper_0", "Upper_1"] },
        { group: "gmail", names: ["lower_0", "lower_1"] },
      ].sort((left, right) => left.group.localeCompare(right.group)),
    );
  });

  it("returns a group count when expanding an over-budget source", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: "big",
        toolName: `tool_${index}`,
        catalogGroup: "huge",
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, { group: "huge" });
    expect(result).toEqual({
      group: "huge",
      count: NAME_INDEX_MAX_NAMES + 5,
      hint: "Pass query to search within this source.",
    });
    expect(JSON.stringify(result)).not.toContain("secretShape");
    expect(JSON.stringify(result)).not.toContain("tool_0");
    const searched = searchCatalog(entries, { group: "huge", query: "tool_0" });
    expect("tools" in searched && searched.tools.map((item) => item.name)).toEqual(["tool_0"]);
  });

  it("returns groups with counts when the name index exceeds budget", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: `src-${index}`,
        toolName: `tool_${index}`,
        catalogGroup: `group_${Math.floor(index / 50)}`,
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, {});
    expect(result).toMatchObject({
      hint: "Pass group to list names in one source.",
    });
    expect("groups" in result && result.groups.every((item) => item.count > 0)).toBe(true);
    expect("index" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secretShape");
    expect(createToolSearch(oversized).tool.description).not.toContain("tool_0");
  });

  it("filters query search by group and keeps schema-free hits", () => {
    const catalog = tools(25, "alpha").concat(tools(5, "beta"));
    const first = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });
    const second = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });

    expect(first).toEqual(second);
    expect("tools" in first && first.tools).toHaveLength(5);
    expect("tools" in first && first.tools.every((item) => item.name.startsWith("tool_"))).toBe(
      true,
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("caps and stably orders schema-free search results", () => {
    const catalog = tools(25);
    const first = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });
    const second = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });

    expect("tools" in first && first.tools).toHaveLength(TOOL_SEARCH_LIMIT);
    expect(first).toEqual(second);
    expect("tools" in first && first.tools.map((item) => item.name)).toEqual(
      [...(("tools" in first && first.tools.map((item) => item.name)) || [])].sort((left, right) =>
        left.localeCompare(right),
      ),
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("rejects persisted bound args that no longer match the live schema", () => {
    const schema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { value: "ok" })).not.toThrow();
    expect(() => assertConnectorToolArgs(schema, { value: 1 })).toThrow(/invalid/i);
    expect(() => assertConnectorToolArgs(schema, {})).toThrow(/invalid/i);
  });

  it("drops a key the schema does not know instead of refusing the call", () => {
    // Stage 12-19: one stray key refused change_role_emails, and the retry showed a second card.
    const schema = {
      type: "object",
      properties: { value: { type: "string" }, nested: { type: "object", properties: { a: { type: "number" } }, additionalProperties: false } },
      required: ["value"],
      additionalProperties: false,
    };
    expect(parseConnectorToolArgs(schema, { value: "ok", note: "x", nested: { a: 1, b: 2 } })).toEqual({
      value: "ok",
      nested: { a: 1 },
    });
    expect(() => parseConnectorToolArgs(schema, { value: 1, note: "x" })).toThrow(/invalid/i);
  });

  it("rejects schemas that combine patternProperties with additionalProperties false", () => {
    const schema = {
      type: "object",
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { "x-a": "ok" })).toThrow(
      /patternProperties with additionalProperties false/,
    );
  });

  it("uniquifies installed tool names across installs", () => {
    expect(uniquifyInstalledToolName("install-A", "delete_item")).toBe(
      "installed__install-A__delete_item",
    );
    expect(uniquifyInstalledToolName("install-B", "delete_item")).toBe(
      "installed__install-B__delete_item",
    );
  });

  it("only prefixes installed names when they collide across installs", () => {
    const tools = disambiguateInstalledToolNames([
      {
        name: "unique_op",
        description: "Only on A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "unique_op" },
      },
      {
        name: "delete_item",
        description: "On A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "delete_item" },
      },
      {
        name: "delete_item",
        description: "On B",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-B", toolName: "delete_item" },
      },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "unique_op",
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);
  });

  it("labels nameless installs with kind and a short id", () => {
    expect(catalogGroupLabel("Gmail", "api", "abcdefghij")).toBe("Gmail");
    expect(catalogGroupLabel("  ", "api", "abcdefghij")).toBe("api-abcdefgh");
    expect(catalogGroupLabel(undefined, "mcp", "xyz")).toBe("mcp-xyz");
  });

  it("formats a compact text index for descriptions", () => {
    expect(
      formatNameIndexText([
        { group: "gmail", names: ["list", "read", "send"] },
        { group: "hubspot", names: ["get_deal", "list_contacts"] },
      ]),
    ).toBe("gmail:\n  list, read, send\nhubspot:\n  get_deal, list_contacts");
  });
});

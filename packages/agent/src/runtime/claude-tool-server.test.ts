import type { PreToolUseHookInput, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_SHARED_INSTRUCTIONS,
} from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { campaignSendCardHash } from "@rakazo/domain/mail";
import { BUILTIN_AGENT_SKILLS } from "@rakazo/adapters/modules/builtin-skills";
import { builtinAgentTools } from "../../tools/registry.js";
import { claudeUserInput } from "./claude-driver.js";
import { RoleMaterialConflict } from "./claude-peers.js";
import {
  type ClaudeCardAnswer,
  claudeRecruitingSpecialists,
  createClaudeToolServer,
  namedNotFound,
} from "./claude-tool-server.js";
import type { NativeRecruitingConfig } from "./session-load.js";
import { parametersFor } from "../../tools/_kit/parameters.js";
import { recruitingToolText } from "../tools/recruiting/definition.js";
import { ConnectorFailure } from "../tools/connector/catalog.js";

async function fixture(
  answer?: ClaudeCardAnswer,
  withdrawn?: { id: string; name: string; reason: string },
  peerTitle = "role-test",
  db: object = {},
) {
  const id = "toolu_original";
  const execute = vi.fn(async () => ({
    content: [{ type: "text", text: "first draft" }],
    details: { approval: "paused", card: "stored-effect" },
    terminate: true,
  }));
  const skills = BUILTIN_AGENT_SKILLS.map((skill) => ({
    ...skill,
    source: "builtin",
    readOnly: true,
  }));
  const privateCopy = { ...skills[0]!, name: "Book or move an interview", source: "user", id: "own", revision: 3, readOnly: false };
  const config = {
    skills: [...skills, privateCopy],
    currentSkills: async () => [...skills, privateCopy],
    toolSet: {
      activeTools: ["send_mail"],
      tools: [
        {name: "recruiting_notes", ...recruitingToolText("recruiting_notes"), execute},
        {name: "recruiting_reminders", ...recruitingToolText("recruiting_reminders"), execute},
        { name: "mail__ensure_sender", description: "Sender", parameters: { type: "object", properties: { operation: { type: "string" } } }, execute },
        {
          name: "ask_user",
          description: "Ask the recruiter",
          parameters: { type: "object", properties: { question: { type: "string" } } },
          execute,
        },
        {
          name: "gmail_email",
          description: "Send a reviewed role PDF or follow up on its thread",
          parameters: parametersFor({
            name: "gmail_email", description: "", readOnly: false,
            inputSchema: {type:"object",properties:{emails:{type:"array",items:{
              type:"object", properties:{to:{type:"array",items:{type:"string"}},attachmentArtifactId:{type:"string"},replyThreadId:{type:"string"}},
              required:["to"], anyOf:[{required:["attachmentArtifactId"]},{required:["replyThreadId"]}],
            }}}, required:["emails"]},
          }),
          execute,
        },
        {
          name: "recruiting_research",
          description: "Search for people",
          parameters: parametersFor(builtinAgentTools.find((tool) => tool.name === "recruiting_research")!),
          execute,
        },
        {
          name: "request_connection",
          description: "Connect a mailbox",
          parameters: { type: "object", properties: {}, additionalProperties: true },
          execute,
        },
        {
          name: "recruiting_scheduling",
          description: "Plan and book interviews",
          parameters: { type: "object", properties: { operation: { type: "string" } } },
          execute,
        },
        {
          name: "union_input",
          description: "A discriminated union of two object inputs",
          parameters: {
            anyOf: [
              { type: "object", properties: { left: { type: "string" } } },
              { type: "object", properties: { right: { type: "string" } } },
            ],
          },
          execute,
        },
        { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, execute },
        ...["stop_work", "delegate_work", "wait_for_work"].map((name) => ({
          name,
          description: name,
          parameters: { type: "object", properties: { operation: { type: "string" } } },
          execute,
        })),
        {
          name: "send_mail",
          description: "Send",
          parameters: {
            type: "object",
            properties: { body: { type: "string" } },
            required: ["body"],
          },
          execute,
        },
      ],
      byName: new Map([
        ["read_file", { name: "read_file", family: "builtin", effect: "read" }],
        ["send_mail", { name: "send_mail", effect: "send" }],
        [
          "recruiting_scheduling",
          {
            name: "recruiting_scheduling",
            family: "recruiting",
            effect: "send",
            readOperations: ["read"],
            confirms: (args: { operation?: string }) => args.operation === "book" || args.operation === "confirm",
            pauses: true,
          },
        ],
      ]),
    },
    storedToolName: (name: string) => name,
    checkTool: async () => undefined,
    afterTool: vi.fn(),
    requiresApproval: () => false,
    toolContext: async () => ({ sessionId: "rk:role" }),
  } as unknown as NativeRecruitingConfig;
  const runApproved = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "mailbox id" }],
    isError: false,
  }));
  const run = {
    id: "run",
    signal: AbortSignal.timeout(10_000),
    answer,
    started: vi.fn(),
    pauseApproval: vi.fn(async () => {}),
    earlierMaterial: vi.fn(async (): Promise<string[] | undefined> => undefined),
    openingBrief: vi.fn(async (): Promise<string | undefined> => undefined),
    ended: vi.fn(),
    resolveQuestions: vi.fn(async () => true),
    showRole: vi.fn(),
    runApproved,
    recordRecruiterDecision: vi.fn(async () => {}),
  };
  const archivedRoles = vi.fn(async () => [{ roleId: "saved", title: "Seattle" }]);
  const restoreRole = vi.fn(async () => ({
    address: "role-saved",
    title: "Seattle",
    groupId: "original",
  }));
  const bindSource = vi.fn();
  const openRole = vi.fn(async (title: string, source: { materialRef?: string }) => ({
    title, groupId: "new", address: "role-new", ...(source.materialRef && { materialRef: "artifact-a" }),
  }));
  const selected = vi.fn((id?: string) => id && id !== "human" ? undefined : { messageId: "human" });
  const prepareSend = vi.fn(async (_address: string) => true);
  const deliverRecruiterMessage = vi.fn(async () => ({ inputId: "forward-1", submitted: true }));
  const deliverOpening = vi.fn(async () => ({ inputId: "delivery-1", submitted: true }));
  const endpoint = createClaudeToolServer(
    config,
    db as never,
    1,
    async (promptId) => promptId === "new-input" ? { ...run, promptMessageId: "correction" } : run,
    { recruiting: true, title: peerTitle, nativeSessionId: "native-session", addresses: async () => peerTitle === "kruit"
      ? [{ address: "role-1", groupId: "group-1", label: "Role 1" }]
      : [{ address: "kruit", label: "Kruit" }], archivedRoles, restoreRole, openRole, prepareSend, roleNow: async () => ({ target: 5, counted: 4, remaining: 1, searching: false, stopped: false }), deliverOpening, sourceFor: async (_to: string, note: string) => note, deliverRecruiterMessage } as never,
    async () => selected,
    withdrawn,
    bindSource,
  );
  const [host, worker] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([endpoint.server.instance.connect(host), client.connect(worker)]);
  const before = async (toolId: string, input?: Partial<PreToolUseHookInput>) => {
    const event = {
      hook_event_name: "PreToolUse",
      session_id: "native-session",
      tool_name: "mcp__recruiting__send_mail",
      tool_use_id: toolId,
      tool_input: { body: "draft" },
      ...input,
    } as PreToolUseHookInput;
    const out = (await endpoint.before(event, toolId, {
      signal: run.signal,
    })) as SyncHookJSONOutput;
    return out.hookSpecificOutput;
  };
  const send = (toolId: string) =>
    client.callTool({
      name: "send_mail",
      arguments: { body: "draft" },
      _meta: { "claudecode/toolUseId": toolId },
    });
  return {
    client,
    config,
    capabilities: endpoint.capabilities,
    bindSource,
    openRole,
    restoreRole,
    selected,
    deliverOpening,
    deliverRecruiterMessage,
    prepareSend,
    execute,
    runApproved,
    before,
    send,
    id,
    pauseApproval: run.pauseApproval,
    endpoint,
    run,
  };
}

it("keeps an unstarted tool out of progress and accepts the next request after a limit", async () => {
  const f = await fixture();
  try {
    vi.spyOn(f.config, "checkTool").mockResolvedValueOnce({ reason: "The monthly limit was reached." });
    expect(await f.before("blocked")).toMatchObject({
      permissionDecision: "deny", permissionDecisionReason: "The monthly limit was reached.",
    });
    expect(f.run.started).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(await f.before("next", { tool_name: "mcp__recruiting__read_file", tool_input: { path: "notes.md" } }))
      .toMatchObject({ permissionDecision: "allow" });
    await f.client.callTool({ name: "read_file", arguments: { path: "notes.md" }, _meta: { "claudecode/toolUseId": "next" } });
    expect(f.run.started).toHaveBeenCalledTimes(1);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.run.ended).toHaveBeenCalledTimes(1);
  } finally { await f.client.close(); }
});

it.each(["union_input", "request_connection"])("ends a failed %s once and returns a correctable tool error", async name => {
  const f = await fixture();
  try {
    const args = name === "union_input" ? { left: "row" } : {};
    const invoke = async (id: string) => {
      expect(await f.before(id, { tool_name: "mcp__recruiting__" + name, tool_input: args }))
        .toMatchObject({ permissionDecision: "allow" });
      return f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": id } });
    };
    f.execute.mockRejectedValueOnce(new Error("Read the saved job. Bearer fixture-value"));
    const failed = await invoke("first");
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("Read the saved job");
    expect(JSON.stringify(failed.content)).not.toContain("fixture-value");
    expect(f.config.afterTool).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "first", isError: true }));
    expect(f.run.ended).toHaveBeenCalledWith(name, "first", expect.anything(), true, args);
    expect(f.run.ended).toHaveBeenCalledTimes(1);
    expect(f.pauseApproval).not.toHaveBeenCalled();
    f.execute.mockResolvedValueOnce({ content: [{ type: "text", text: "ready" }], details: { approval: "", card: "" }, terminate: false });
    expect((await invoke("second")).content).toEqual([{ type: "text", text: "ready" }]);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.run.ended).toHaveBeenCalledTimes(2);
  } finally { await f.client.close(); }
});

it("gives the model only the checked, redacted fields of a connector failure", async () => {
  const f = await fixture();
  try {
    const invoke = async (id: string) => {
      expect(await f.before(id, { tool_name: "mcp__recruiting__request_connection", tool_input: {} }))
        .toMatchObject({ permissionDecision: "allow" });
      return f.client.callTool({ name: "request_connection", arguments: {}, _meta: { "claudecode/toolUseId": id } });
    };
    const failure = new ConnectorFailure({
      error: "Invalid query: HTTP 402 nested. Bearer fixture-value",
      status: 422,
      code: "unconfirmed",
      nextStep: "Check the receipt. Bearer fixture-value",
      uncertain: true,
    });
    Object.assign(failure.details, { status: 422.5, raw: { token: "fixture-value" } });
    f.execute.mockRejectedValueOnce(failure);
    const structured = await invoke("structured");
    expect(structured.isError).toBe(true);
    const shown = JSON.parse((structured.content as { text: string }[])[0]!.text);
    expect(shown).toEqual({
      error: "Invalid query: HTTP 402 nested. Bearer [redacted]",
      code: "unconfirmed",
      nextStep: "Check the receipt. Bearer [redacted]",
      uncertain: true,
    });
    expect(f.config.afterTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "structured", isError: true, details: shown }),
    );
    // Any other thrown error's own fields are not trusted: the model reads only its message.
    f.execute.mockRejectedValueOnce(Object.assign(new Error("Plain failure"), { details: { status: 402 } }));
    expect(JSON.parse(((await invoke("plain")).content as { text: string }[])[0]!.text)).toEqual({
      error: "Plain failure",
    });
  } finally { await f.client.close(); }
});

it("returns the existing OAuth card normally instead of deferring a second SDK tool call", async () => {
  const f = await fixture();
  try {
    f.execute.mockResolvedValueOnce({
      content: [{ type: "text", text: "original card still awaits OAuth" }],
      details: { approval: "", card: "" },
      terminate: false,
    });
    const hook = await f.before("connect-retry", {
      tool_name: "mcp__recruiting__request_connection",
      tool_input: {},
    });
    expect(hook).toMatchObject({ permissionDecision: "allow" });
    const result = await f.client.callTool({
      name: "request_connection",
      arguments: {},
      _meta: { "claudecode/toolUseId": "connect-retry" },
    });
    expect(result.content).toEqual([{ type: "text", text: "original card still awaits OAuth" }]);
    expect(f.execute).toHaveBeenCalledTimes(1);
  } finally {
    await f.client.close();
  }
});

// 12-13 stage: a role without a calendar said "connect it" in words and showed no Connect card.
// A tool that may pause on its own connection card runs where the SDK can defer its step.
it("defers a tool's step when the tool itself pauses on a connection card, and passes its result otherwise", async () => {
  const f = await fixture();
  try {
    f.execute.mockResolvedValueOnce({
      content: [{ type: "text", text: "Waiting for your answer on the original question." }],
      details: { input: "paused" },
      terminate: true,
    } as never);
    const tool_input = { operation: "read" };
    expect(
      await f.before("no-calendar", { tool_name: "mcp__recruiting__recruiting_scheduling", tool_input }),
    ).toMatchObject({ permissionDecision: "defer" });
    f.execute.mockResolvedValueOnce({ content: [{ type: "text", text: "free times" }], details: {} } as never);
    expect(
      await f.before("has-calendar", { tool_name: "mcp__recruiting__recruiting_scheduling", tool_input }),
    ).toMatchObject({ permissionDecision: "allow" });
    const result = await f.client.callTool({
      name: "recruiting_scheduling",
      arguments: tool_input,
      _meta: { "claudecode/toolUseId": "has-calendar" },
    });
    expect(result.content).toEqual([{ type: "text", text: "free times" }]);
    expect(f.execute).toHaveBeenCalledTimes(2);
  } finally {
    await f.client.close();
  }
});

it("retains an OAuth card’s exact addressed draft on a later native turn", () => {
  const drafts = [
    { to: ["wei@example.test"], subject: "Engineering opportunity", body: "Hi Wei!\nAlex" },
  ];
  const input = {
    id: "card",
    kind: "cardAnswer" as const,
    messageId: null,
    trigger: "user" as const,
    payload: { text: "connected", result: { app: "Gmail", connected: true, drafts } },
  };
  expect(claudeUserInput(input, "native", []).message.content).toContainEqual({
    type: "text",
    text: JSON.stringify({
      connectedAccount: "Gmail",
      preservedEmailDrafts: drafts,
      sendingRequiresSeparateApproval: true,
    }),
  });
});

it("delivers the original inbound email and facts as ordinary SDK input for the agent to interpret", () => {
  const text = "/sender-text\nOriginal correspondence and attachment names";
  const context = [{ type: "text" as const, text: "Current role records" }];
  const inbound = {
    id: "mail-delivery",
    messageId: null,
    trigger: "recruiting_checkin" as const,
    payload: { internal: true, checkinReplyIds: ["incoming-1"], text },
  };
  const message = claudeUserInput(inbound, "native", context);
  expect(message.message.content).toEqual([...context, { type: "text", text }]);
  expect(message).not.toHaveProperty("origin");
  const human = { ...inbound, trigger: "user" as const, messageId: "human", payload: { text } };
  expect(claudeUserInput(human, "native", [])).toMatchObject({ origin: { kind: "human" } });
});

it("keeps the forwarded assignment's selected material separate from the unedited request", () => {
  const text = "https://a.example/role https://b.example/role https://brief.example";
  const input = {
    id: "copy", trigger: "user", messageId: "original", kind: "message" as const,
    payload: { forwarded: true as const, text, materialRef: "https://a.example/role" },
  };
  const content = (forwarded?: true) => claudeUserInput({
    ...input, payload: { ...input.payload, forwarded },
  }, "native", []).message.content;
  expect(content(true)).toEqual([
    { type: "text", text: JSON.stringify({ materialRef: input.payload.materialRef }) },
    { type: "text", text },
  ]);
  expect(content()).toEqual([{ type: "text", text }]);
});

it("gives each native specialist its own prompt and an on-demand catalog of only assigned skills", () => {
  const skills = BUILTIN_AGENT_SKILLS.map((row) => ({
    ...row,
    source: "builtin" as const,
    readOnly: true,
  }));
  const agents = claudeRecruitingSpecialists({
    skills,
    toolSet: { tools: [], byName: new Map() },
  } as unknown as NativeRecruitingConfig);
  for (const bot of RECRUITING_DEFAULT_BOTS.filter((row) => row.key !== "main")) {
    const agent = agents[bot.key]!;
    expect(agent.prompt.split(RECRUITING_SHARED_INSTRUCTIONS)).toHaveLength(2);
    expect(agent.prompt).toContain(bot.instructions);
    expect(agent.tools).not.toContain("Skill");
    for (const skill of RECRUITING_DEFAULT_SKILLS) {
      expect(agent.prompt.includes(skill.description)).toBe(
        (bot.skills as readonly string[]).includes(skill.name),
      );
      expect(agent.prompt).not.toContain(skill.body);
    }
  }
});

it("describes exactly the specialist operations allowed by the permission hook", () => {
  const name = "recruiting_scheduling";
  const agents = claudeRecruitingSpecialists({
    skills: [],
    storedToolName: (tool: string) => tool,
    toolSet: {
      tools: [{ name }],
      byName: new Map([[name, { name, family: "recruiting", effect: "send", readOperations: ["read"] }]]),
    },
  } as unknown as NativeRecruitingConfig);
  expect(agents.scheduling!.tools).toContain("mcp__recruiting__" + name);
  expect(agents.scheduling!.prompt).toContain(name + ": read");
  expect(agents.sourcer!.tools).not.toContain("mcp__recruiting__" + name);
  expect(agents.sourcer!.prompt).not.toContain(name + ": read");
});

describe("product tools on the Claude SDK", () => {
  it("shows Kruit's opening question without a second model reviewing it", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const input = { tool_name: "mcp__recruiting__ask_user", tool_input: { question: "Open a role for this brief?" } };
      expect(await f.before("question", input)).toMatchObject({ permissionDecision: "defer" });
    } finally {
      await f.client.close();
    }
  });

  it("authorizes one strict new_role call per Kruit tool use and binds the exact material", async () => {
    const name = "new_role";
    const args = { title: "Engineer", client: "Cedar", clientUrl: "https://cedar.example", peopleWanted: 10, materialRef: "JD A.pdf" };
    const input = (tool_input: object) => ({ tool_name: "mcp__recruiting__new_role", tool_input });
    for (const owner of ["role-test", "kruit"]) {
      const f = await fixture(undefined, undefined, owner);
      try {
        const tools = (await f.client.listTools()).tools.filter((tool) => tool.name === name);
        if (owner !== "kruit") {
          expect(tools).toHaveLength(0);
          expect(await f.before("other", input(args))).toMatchObject({ permissionDecision: "deny" });
          continue;
        }
        expect(tools).toHaveLength(1);
        for (const extra of [{ clientUrl: "bad" }, { materialRef: " " }, { materialRef: 1 }, { messageId: "forged" }, { recruiterMessageId: "other" }])
          expect(await f.before("bad", input({ ...args, ...extra }))).toMatchObject({ permissionDecision: "deny" });
        expect(tools[0]!.inputSchema).toMatchObject({
          additionalProperties: false,
          properties: { materialRef: { type: "string", description: expect.stringContaining("Omit for inline text") } },
        });
        expect(await f.before("open", input(args))).toMatchObject({ permissionDecision: "allow" });
        const call = { name, arguments: args, _meta: { "claudecode/toolUseId": "open" } };
        await f.client.callTool(call);
        expect(f.openRole).toHaveBeenCalledWith("Engineer", { messageId: "human", materialRef: "JD A.pdf", clientUrl: args.clientUrl }, f.run.showRole, "Cedar", { peopleWanted: 10 });
        expect(f.bindSource).toHaveBeenCalledWith("run", "role-new", { messageId: "human", materialRef: "artifact-a", clientUrl: args.clientUrl }, true, "delivery-1");
        await expect(f.client.callTool(call)).rejects.toThrow("no matching permitted call");
        expect(f.openRole).toHaveBeenCalledTimes(1);
      } finally {
        await f.client.close();
      }
    }
  });

  it("delivers each held role that has work once with no search, and finishes a role-only opening at its receipt", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const role = (await f.client.listTools()).tools.find((tool) => tool.name === "new_role")!;
      expect(Object.keys(role.inputSchema.properties ?? {})).not.toContain("emptyRoleQuote");
      expect(Object.keys(role.inputSchema.properties ?? {})).not.toContain("notYetQuote");
      expect(role.inputSchema.required).not.toContain("peopleWanted");
      expect(JSON.stringify(role.inputSchema.properties?.peopleWanted)).not.toContain("10 if unspecified");
      const call = async (id: string, args: Record<string, unknown>) => {
        const name = "new_role";
        expect(await f.before(id, { tool_name: "mcp__recruiting__new_role", tool_input: args }))
          .toMatchObject({ permissionDecision: "allow" });
        return f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": id } });
      };
      const saved = { title: "Designer", groupId: "new", address: "role-new", search: null };
      f.openRole.mockResolvedValue(saved);
      // 12-20 liveAM: two roles opened to keep an internal note, no search; neither got its note.
      const note = { quote: "don't search", roleOnly: false };
      for (const id of ["first", "second"]) {
        const result = await call(id, { title: "Designer", client: null, notYet: note });
        expect(result.content).toMatchObject([{ text: expect.stringContaining('"assignmentDispatched":true') }]);
      }
      expect(f.openRole).toHaveBeenLastCalledWith("Designer", { messageId: "human" }, f.run.showRole, undefined,
        { peopleWanted: 10, notYetQuote: "don't search" });
      expect(f.deliverOpening).toHaveBeenCalledTimes(2);
      expect(f.bindSource).toHaveBeenCalledTimes(2);
      const only = { title: "Designer", client: null, peopleWanted: 10, notYet: { quote: "just the role for now", roleOnly: true } };
      const result = await call("empty", only);
      expect(f.openRole).toHaveBeenLastCalledWith("Designer", { messageId: "human" }, f.run.showRole, undefined,
        { peopleWanted: 10, notYetQuote: "just the role for now" });
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(saved) }]);
      expect(f.deliverOpening).toHaveBeenCalledTimes(2);
      // A pending search in the durable receipt still belongs to its role.
      const searching = { ...saved, search: { target: 10, stoppedAt: null } };
      f.openRole.mockResolvedValue(searching);
      await call("pending", only);
      expect(f.deliverOpening).toHaveBeenCalledTimes(3);
    } finally {
      await f.client.close();
    }
  });

  it("opens the role Kruit names for the selected request, checking only its structured fields", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const role = (await f.client.listTools()).tools.find((tool) => tool.name === "new_role")!;
      expect(role.inputSchema.required).toEqual(expect.arrayContaining(["client", "title"]));
      expect(role.inputSchema.properties?.client).toMatchObject({ anyOf: [{ type: "string" }, { type: "null" }] });
      const input = (tool_input: Record<string, unknown>) => ({ tool_name: "mcp__recruiting__new_role", tool_input });
      expect(await f.before("untitled", input({ title: " " }))).toMatchObject({ permissionDecision: "deny" });
      expect(await f.before("bad-material", input({ title: "Seattle", client: null, peopleWanted: 10, priorMaterialMessageIds: ["brief-file", "elsewhere"] }))).toMatchObject({
        permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("not an earlier recruiter message"),
      });
      expect(await f.before("no-question", input({ title: "Seattle", client: null, peopleWanted: 10, originalTermsUnchanged: true }))).toMatchObject({
        permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("answers none"),
      });
      for (const bad of [{}, { client: " " }, { client: "x".repeat(61) }, { client: 1 }]) {
        expect(await f.before("bad-client", input({ title: "Seattle", peopleWanted: 10, ...bad }))).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("client"),
        });
      }
      // Opening a role records how many people the recruiter asked for (12-16: "open it and save
      // the requirements" opened roles that never searched); only their quoted words hold it back.
      for (const bad of [{ peopleWanted: null }, { peopleWanted: 0 }, { peopleWanted: 2.5 }, { peopleWanted: "ten" }]) {
        expect(await f.before("bad-wanted", input({ title: "Seattle", client: null, ...bad }))).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("peopleWanted"),
        });
      }
      expect(f.openRole).not.toHaveBeenCalled();

      for (const bad of [{ quote: " ", roleOnly: false }, { quote: "don't search yet" }])
        expect(await f.before("bad-quote", input({ title: "Seattle", client: null, peopleWanted: 10, notYet: bad }))).toMatchObject({
          permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("notYet"),
        });
      const notYet = { title: "Seattle", client: null, peopleWanted: 10, notYet: { quote: "don't search yet", roleOnly: false } };
      expect(await f.before("unknown", input(notYet))).toMatchObject({ permissionDecision: "allow" });
      await f.client.callTool({ name: "new_role", arguments: notYet, _meta: { "claudecode/toolUseId": "unknown" } });
      expect(f.openRole).toHaveBeenLastCalledWith("Seattle", { messageId: "human" }, f.run.showRole, undefined, { peopleWanted: 10, notYetQuote: "don't search yet" });
      const args = { title: "Seattle", client: " Creatify ", peopleWanted: 8 };
      expect(await f.before("self-contained", input(args))).toMatchObject({ permissionDecision: "allow" });
      f.selected.mockReturnValue({ messageId: "other" });
      const opened = await f.client.callTool({ name: "new_role", arguments: args, _meta: { "claudecode/toolUseId": "self-contained" } });
      expect(opened.content).toEqual([{ type: "text", text: JSON.stringify({
        title: "Seattle", groupId: "new", address: "role-new", assignmentDispatched: true,
      }) }]);
      expect(f.openRole).toHaveBeenLastCalledWith("Seattle", { messageId: "human" }, f.run.showRole, "Creatify", { peopleWanted: 8 });

      f.selected.mockReturnValue({ messageId: "human" });
      f.run.earlierMaterial.mockResolvedValueOnce(["brief-file", "correction"]);
      f.run.openingBrief.mockResolvedValueOnce("original-brief");
      const answer = { title: "Research Engineer", client: "Cedar QA", priorMaterialMessageIds: ["correction", "brief-file"], originalTermsUnchanged: false, peopleWanted: 25 };
      expect(await f.before("answer", input(answer))).toMatchObject({ permissionDecision: "allow" });
      expect(f.run.earlierMaterial).toHaveBeenLastCalledWith("human", ["correction", "brief-file"]);
      await f.client.callTool({ name: "new_role", arguments: answer, _meta: { "claudecode/toolUseId": "answer" } });
      expect(f.openRole).toHaveBeenLastCalledWith("Research Engineer", {
        messageId: "human", materialMessageIds: ["brief-file", "correction"], originalRequestId: "original-brief", confirmedOriginalTerms: false,
      }, f.run.showRole, "Cedar QA", { peopleWanted: 25 });
    } finally {
      await f.client.close();
    }
  });

  it.each(["kruit", "role-test"])("requires real recruiter answers and limits reports to superseding Kruit questions (%s)", async owner => {
    const f = await fixture(undefined, undefined, owner);
    try {
      const resolve = async (id: string, args: Record<string, unknown>) => {
        await f.before(id, { tool_name: "mcp__recruiting__resolve_questions", tool_input: args });
        return f.client.callTool({ name: "resolve_questions", arguments: args, _meta: { "claudecode/toolUseId": id } });
      };
      expect((await resolve("invalid", { answered: ["q"], superseded: ["q"] })).isError).toBe(true);
      expect((await resolve("unknown", { recruiterMessageId: "foreign", answered: ["q"] })).isError).toBe(true);
      const result = await resolve("valid", { recruiterMessageId: "human", answered: ["q"], superseded: ["s"] });
      expect(result.isError).not.toBe(true);
      expect(f.run.resolveQuestions).toHaveBeenCalledExactlyOnceWith({ messageId: "human", cardIds: ["q"], superseded: ["s"] });
      f.run.resolveQuestions.mockClear();
      f.selected.mockReturnValue(undefined);
      expect((await resolve("answer", { answered: ["q"] })).isError).toBe(true);
      expect((await resolve("foreign", { recruiterMessageId: "foreign", superseded: ["q"] })).isError).toBe(true);
      const report = await resolve("report", { superseded: ["q"] });
      if (owner === "kruit") {
        expect(report.isError).not.toBe(true);
        expect(f.run.resolveQuestions).toHaveBeenCalledExactlyOnceWith({ peerRunId: f.run.id, cardIds: [], superseded: ["q"] });
      } else {
        expect(report.isError).toBe(true);
        expect(f.run.resolveQuestions).not.toHaveBeenCalled();
      }
    } finally {
      await f.client.close();
    }
  });

  it.each([
    ["read_send_receipts", { scope: "account", recipient: 42 }],
    ["open_recruiting_chat", { address: "kruit", recruiterMessageId: "human" }],
  ] as const)("rejects inputs outside the published %s contract before dispatch", async (name, args) => {
    const f = await fixture();
    try {
      await f.before(f.id, { tool_name: "mcp__recruiting__" + name, tool_input: args });
      await expect(f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": f.id } })).rejects.toThrow(/recipient|recruiterMessageId/);
      expect(f.prepareSend).not.toHaveBeenCalled();
      expect(f.restoreRole).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("returns a scoped route for an unavailable role and allows the independent request", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const open = async (address: string) => {
        const args = { address, recruiterMessageId: "human" };
        await f.before(address, { tool_name: "mcp__recruiting__open_recruiting_chat", tool_input: args });
        return f.client.callTool({ name: "open_recruiting_chat", arguments: args, _meta: { "claudecode/toolUseId": address } });
      };
      const absent = await open("role-archived");
      expect(absent.isError).toBe(true);
      expect(absent.content).toMatchObject([{ text: expect.stringContaining("recruiting_candidates") }]);
      expect((await open("role-1")).isError).not.toBe(true);
      expect(f.deliverRecruiterMessage).toHaveBeenCalledExactlyOnceWith(
        "role-1", expect.any(String), { messageId: "human" }, expect.any(AbortSignal),
      );
    } finally {
      await f.client.close();
    }
  });

  it("exposes Kruit as the route for a sibling request without disclosing sibling state", async () => {
    const f = await fixture();
    try {
      const args = { address: "role-2" };
      await f.before("cross", { tool_name: "mcp__recruiting__open_recruiting_chat", tool_input: args });
      const result = await f.client.callTool({ name: "open_recruiting_chat", arguments: args, _meta: { "claudecode/toolUseId": "cross" } });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([{ text: expect.stringContaining("kruit") }]);
      expect(f.prepareSend).not.toHaveBeenCalled();
      expect(f.deliverRecruiterMessage).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("accepts a recruiter request into a sleeping role without waiting for a native peer", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      f.prepareSend.mockResolvedValue(false);
      const args = { address: "role-1", recruiterMessageId: "human" };
      await f.before("sleeping", { tool_name: "mcp__recruiting__open_recruiting_chat", tool_input: args });
      const result = await f.client.callTool({
        name: "open_recruiting_chat", arguments: args, _meta: { "claudecode/toolUseId": "sleeping" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.content).toMatchObject([{ text: expect.stringContaining('"assignmentDispatched":true') }]);
      expect(f.prepareSend).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it.each(["open_recruiting_chat", "new_role"])("distinguishes replay from a material conflict in %s", async (name) => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const opening = name === "new_role";
      const args = opening ? { title: "Engineer", client: null } : { address: "role-1" };
      const deliver = opening ? f.deliverOpening : f.deliverRecruiterMessage;
      const call = async (id: string, priorMaterialMessageIds: string[]) => {
        const input = { ...args, priorMaterialMessageIds };
        f.run.earlierMaterial.mockResolvedValueOnce(priorMaterialMessageIds);
        await f.before(id, { tool_name: "mcp__recruiting__" + name, tool_input: input });
        const result = await f.client.callTool({ name, arguments: input, _meta: { "claudecode/toolUseId": id } });
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      };
      deliver.mockRejectedValueOnce(new RoleMaterialConflict());
      const conflict = await call("changed", ["draft", "revision"]);
      expect(conflict).toMatchObject({
        address: opening ? "role-new" : "role-1", assignmentDispatched: false,
        reason: expect.stringContaining("different material"),
      });
      if (opening) expect(conflict).toMatchObject({ groupId: "new", title: "Engineer" });
      expect(f.bindSource).not.toHaveBeenCalled();
      expect(f.prepareSend).not.toHaveBeenCalled();
      deliver.mockResolvedValueOnce({ inputId: "previous", submitted: false });
      expect(await call("same", ["draft"])).toMatchObject({ assignmentDispatched: true, alreadyDelivered: true });
      expect(f.run.showRole).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("delivers the selected recruiter message when Kruit opens an existing role's chat", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const priorMaterialMessageIds = ["draft", "edit"];
      f.run.earlierMaterial.mockResolvedValueOnce(priorMaterialMessageIds);
      const input = { tool_name: "mcp__recruiting__open_recruiting_chat", tool_input: { address: "role-1", priorMaterialMessageIds } };
      expect(await f.before("forward", input)).toMatchObject({ permissionDecision: "allow" });
      const opened = await f.client.callTool({ name: "open_recruiting_chat", arguments: input.tool_input, _meta: { "claudecode/toolUseId": "forward" } });
      expect(opened.content).toEqual([{ type: "text", text: JSON.stringify({ address: "role-1", deliveryId: "forward-1", assignmentDispatched: true, roleRequestNow: { target: 5, counted: 4, remaining: 1, searching: false, stopped: false } }) }]);
      expect(f.deliverRecruiterMessage).toHaveBeenCalledExactlyOnceWith(
        "role-1", expect.any(String), { messageId: "human", materialMessageIds: priorMaterialMessageIds }, f.run.signal,
      );
      // Stage 12-15: the role answered a forwarded tag request where the recruiter had no way in.
      expect(f.run.showRole).toHaveBeenCalledExactlyOnceWith({ groupId: "group-1", title: "Role 1" }, "forward-role:forward-1");
    } finally {
      await f.client.close();
    }
  });

  it("lets a role stop its own searches while peer hand-offs stay native", async () => {
    // Stage 12-06: the recruiter typed stop, the role had no stop tool and its unmet request kept
    // redelivering its completion notice for ten hours.
    const f = await fixture();
    try {
      const listed = (await f.client.listTools()).tools;
      const names = listed.map(tool => tool.name);
      expect(names).toContain("stop_work");
      expect(names).toContain("open_recruiting_chat");
      const deferred = listed.filter(tool => tool._meta?.["anthropic/alwaysLoad"] !== true);
      expect(f.capabilities.split("\n").map(line => line.split(":")[0])).toEqual(deferred.map(tool => tool.name));
      expect(f.capabilities).not.toContain("open_recruiting_chat");
      const research = f.capabilities.split("\n").find(line => line.startsWith("recruiting_research:"))!;
      expect(research).toContain("import_csv");
      expect(research).toContain("save_contact");
      expect(research).not.toContain("set_search_target");
      expect(f.capabilities).not.toContain("connectorId");
      expect(names).not.toContain("delegate_work");
      expect(names).not.toContain("wait_for_work");
      const args = { operation: "stop_all" };
      expect(await f.before("stop", { tool_name: "mcp__recruiting__stop_work", tool_input: args }))
        .toMatchObject({ permissionDecision: "allow" });
      await f.client.callTool({ name: "stop_work", arguments: args, _meta: { "claudecode/toolUseId": "stop" } });
      expect(f.execute).toHaveBeenCalledOnce();
    } finally {
      await f.client.close();
    }
  });

  it("rejects a late restore after permission when its run stops", async () => {
    const f = await fixture(undefined, undefined, "kruit");
    try {
      const controller = new AbortController();
      f.run.signal = controller.signal;
      const args = { roleId: "saved" };
      const tool = "mcp__recruiting__restore_role";
      expect(await f.before(f.id, { tool_name: tool, tool_input: args })).toMatchObject({
        permissionDecision: "allow",
      });
      controller.abort();
      expect(await f.endpoint.resumePermission(
        tool, args, f.id, "native-session", new AbortController().signal,
      )).toBeUndefined();
      await expect(f.client.callTool({
        name: "restore_role", arguments: args, _meta: { "claudecode/toolUseId": f.id },
      })).rejects.toThrow();
      expect(f.restoreRole).not.toHaveBeenCalled();
      expect(f.run.showRole).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("lets Kruit find an archived role and restore its original chat while keeping the tool out of role chats", async () => {
    const name = "restore_role";
    const main = await fixture(undefined, undefined, "kruit");
    const role = await fixture();
    try {
      expect(main.capabilities.split("\n")).toContain(name);
      expect(main.capabilities.split("\n")).not.toContain("new_role");
      expect(role.capabilities).not.toContain(name);
      expect((await main.client.listTools()).tools.map((tool) => tool.name)).toContain(name);
      expect((await role.client.listTools()).tools.map((tool) => tool.name)).not.toContain(name);
      const tool_name = "mcp__recruiting__restore_role";
      expect(await main.before("single", { tool_name, tool_input: {} })).toMatchObject({ permissionDecision: "allow" });
      expect(await main.before("invalid", { tool_name, tool_input: { recruiterMessageId: 42 } }))
        .toMatchObject({ permissionDecision: "deny" });
      main.selected.mockImplementation(id => id === "second" ? { messageId: id } : undefined);
      for (const recruiterMessageId of [undefined, "foreign"]) {
        expect(await main.before("unbound", {
          tool_name, tool_input: { roleId: "saved", recruiterMessageId },
        })).toMatchObject({ permissionDecision: "deny" });
      }
      for (const [id, args] of [
        ["list", { recruiterMessageId: "second" }],
        ["restore", { roleId: "saved", recruiterMessageId: "second" }],
      ] as const) {
        const call = { tool_name, tool_input: args };
        expect(await role.before(id, call)).toMatchObject({ permissionDecision: "deny" });
        expect(await main.before(id, call)).toMatchObject({ permissionDecision: "allow" });
        const result = await main.client.callTool({
          name,
          arguments: args,
          _meta: { "claudecode/toolUseId": id },
        });
        expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("saved") }]);
      }
      expect(main.restoreRole).toHaveBeenCalledWith("saved", main.run);
      expect(main.run.showRole).toHaveBeenCalledWith(
        { groupId: "original", title: "Seattle" },
        "restore-role:run:original",
      );
    } finally {
      await Promise.all([main.client.close(), role.client.close()]);
    }
  });

  it("binds a specialist's personal skill read to its id and revision, independent of a product title", async () => {
    const f = await fixture();
    try {
      const read = (path: string) => f.before(path, {
        agent_id: "sourcing-instance",
        agent_type: "sourcer",
        tool_name: "mcp__recruiting__read_file",
        tool_input: { path },
      });
      expect(await read("skills/personal/own/3/SKILL.md")).toMatchObject({ permissionDecision: "allow" });
      expect(await read("skills/personal/own/2/SKILL.md")).toMatchObject({ permissionDecision: "deny" });
      expect(await read("skills/personal/foreign/3/SKILL.md")).toMatchObject({ permissionDecision: "deny" });
    } finally {
      await f.client.close();
    }
  });

  it.each([["outreach", "allow"], ["scheduling", "allow"], ["sourcer", "deny"], ["unknown", "deny"]])(
    "matches receipt access to the registered specialist %s",
    async (agent_type, permissionDecision) => {
      const f = await fixture();
      try {
        expect(await f.before("receipt", {
          agent_id: "worker",
          agent_type,
          tool_name: "mcp__recruiting__read_send_receipts",
          tool_input: {},
        })).toMatchObject({ permissionDecision });
      } finally {
        await f.client.close();
      }
    },
  );

  it("denies an unassigned skill read by the temporary specialist at the actual permission hook", async () => {
    const f = await fixture();
    try {
      const answer = await f.before("toolu_wrong_skill", {
        agent_id: "sourcing-instance",
        agent_type: "sourcer",
        tool_name: "mcp__recruiting__read_file",
        tool_input: { path: "skills/Book or move an interview/SKILL.md" },
      });
      expect(answer).toMatchObject({ permissionDecision: "deny" });
      expect(f.run.started).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("rejects a native Scheduling specialist's booking before any tool dispatch", async () => {
    const f = await fixture();
    try {
      const answer = await f.before("toolu_unauthorized_booking", {
        agent_id: "scheduler-instance",
        agent_type: "scheduling",
        tool_name: "mcp__recruiting__recruiting_scheduling",
        tool_input: { operation: "book" },
      });
      expect(answer).toMatchObject({ permissionDecision: "deny" });
      expect(f.run.started).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it.each(["owner block", "schema change"])("returns only the refusal on typed replay (%s)", async change => {
    const f = await fixture({ toolCallId: "toolu_original", effectId: "stored-effect", approved: true });
    try {
      if (change === "owner block")
        vi.spyOn(f.config, "checkTool").mockResolvedValue({ reason: "Blocked by the owner." });
      else
        Object.assign(f.config.toolSet.tools.find(t => t.name === "send_mail")!.parameters, {
          properties: { body: { type: "string" }, recipient: { type: "string" } }, required: ["body", "recipient"],
        });
      const reason = change === "owner block" ? "Blocked by the owner." : expect.stringContaining("recipient");
      const denied = { permissionDecision: "deny", permissionDecisionReason: reason };
      expect(await f.before(f.id)).toMatchObject(denied);
      f.run.answer = { toolCallId: f.id, effectId: "stored-effect", typed: true, text: "Change the date." };
      expect(await f.before("other")).toMatchObject(denied);
      expect(await f.before(f.id)).toMatchObject({ permissionDecision: "allow" });
      expect(await f.send(f.id)).toMatchObject({ isError: true, content: [{ type: "text", text: reason }] });
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.run.started).not.toHaveBeenCalled();
      expect(f.run.ended).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.runApproved).not.toHaveBeenCalled();
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
    } finally { await f.client.close(); }
  });

  it("returns only an unavailable receipt for a typed answer on a withdrawn tool", async () => {
    const withdrawn = { id: "toolu_original", name: "former_tool", reason: "Action unavailable." };
    const f = await fixture({ toolCallId: withdrawn.id, effectId: "stored-effect", typed: true, text: "Stop." }, withdrawn);
    try {
      const tool_name = "mcp__recruiting__former_tool";
      expect(await f.before("other", { tool_name })).toMatchObject({ permissionDecision: "deny" });
      await f.before(f.id, { tool_name });
      const call = () => f.client.callTool({ name: withdrawn.name, arguments: {}, _meta: { "claudecode/toolUseId": f.id } });
      expect(await call()).toMatchObject({ isError: true, content: [{ type: "text", text: withdrawn.reason }] });
      await expect(call()).rejects.toThrow("no matching permitted call");
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.runApproved).not.toHaveBeenCalled();
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
    } finally { await f.client.close(); }
  });

  it("returns only the original withdrawn tool's permission decision, and cannot execute it", async () => {
    const withdrawn = {
      id: "toolu_original",
      name: "former_tool",
      reason: "The saved action was cancelled.",
    };
    const f = await fixture(
      { toolCallId: withdrawn.id, effectId: "stored-effect", approved: true },
      withdrawn,
    );
    try {
      expect((await f.client.listTools()).tools.some((t) => t.name === withdrawn.name)).toBe(true);
      expect(f.capabilities).not.toContain(withdrawn.name);
      const decide = async (id: string) =>
        f.endpoint.resumePermission(
          "mcp__recruiting__former_tool",
          {},
          id,
          "native-session",
          f.run.signal,
        );
      expect(await decide("toolu_unrelated")).toBeUndefined();
      expect(await decide(withdrawn.id)).toEqual({ behavior: "deny", message: withdrawn.reason });
      await expect(
        f.client.callTool({
          name: withdrawn.name,
          arguments: {},
          _meta: { "claudecode/toolUseId": withdrawn.id },
        }),
      ).rejects.toThrow("no matching permitted call");
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });
  it("rejects empty person keys in the published SDK schema before writing a note or reminder", async () => {
    const f = await fixture();
    try {
      const notes = "mcp__recruiting__recruiting_notes";
      const note = { operation: "create", candidateKey: "", body: "Keep this wording." };
      for (const [name, args] of [
        [notes, note],
        [notes, { operation: "list", candidateKeys: ["crm:1", ""] }],
        ["mcp__recruiting__recruiting_reminders", { operation: "list", candidateKey: "" }],
      ] as const) {
        const denial = await f.before(name + args.operation, { tool_name: name, tool_input: args });
        expect(denial).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("candidateKey") });
      }
      expect(f.execute).not.toHaveBeenCalled();
      const corrected = { ...note, candidateKey: "linkedin:/in/referral" };
      expect(await f.before("corrected", { tool_name: notes, tool_input: corrected })).toMatchObject({ permissionDecision: "allow" });
      await f.client.callTool({ name: "recruiting_notes", arguments: corrected, _meta: { "claudecode/toolUseId": "corrected" } });
      expect(f.execute).toHaveBeenCalledOnce();
    } finally { await f.client.close(); }
  });
  it.each([
    { title: "Education", quote: "Example University" },
    { kind: "education", quote: "Example University" },
    { label: "education", entries: ["Example University"] },
  ])("returns the advertised item schema when a nested section is invalid (%j)", async section => {
    const f = await fixture();
    try {
      const catalog = (await f.client.listTools()).tools;
      const tool = catalog.find(t => t.name === "recruiting_notes")!;
      const spec = (tool.inputSchema.oneOf as Array<{properties: {operation: {const: string}; resumeProfile: {properties:{sections:{items: unknown}}}}}>)
        .find(v => v.properties.operation.const === "archive_material")!
        .properties.resumeProfile.properties.sections.items;
      const input = {operation:"archive_material",sourceId:"mail",providerMessageId:"msg",ownerEmail:"cv@example.test",
        category:"resume",source:{kind:"attachment",artifactId:"file"},
        resumeProfile:{identity:"unconfirmed",sections:[section]}};
      const denied = await f.before("invalid-section",{tool_name:"mcp__recruiting__recruiting_notes",tool_input:input});
      expect(denied).toMatchObject({permissionDecision:"deny",permissionDecisionReason: expect.stringContaining(JSON.stringify(spec))});
      expect(f.execute).not.toHaveBeenCalled();
      const corrected = {...input,resumeProfile:{identity:"unconfirmed",sections:[{kind:"education",quotes:["Example University"]}]}};
      expect(await f.before("corrected",{tool_name:"mcp__recruiting__recruiting_notes",tool_input:corrected})).toMatchObject({permissionDecision:"allow"});
      await f.client.callTool({name:"recruiting_notes",arguments:corrected,_meta:{"claudecode/toolUseId":"corrected"}});
      expect(f.execute).toHaveBeenCalledOnce();
    } finally { await f.client.close(); }
  });
  it("offers the assigned schema and parks the first native call on its product approval card", async () => {
    const f = await fixture();
    try {
      const tools = (await f.client.listTools()).tools;
      expect(tools.find((t) => t.name === "send_mail")?.inputSchema.required).toEqual(["body"]);
      expect(tools.find(t=>t.name==="gmail_email")?.inputSchema.properties?.emails).toMatchObject({
        type: "array", items: {
          type: "object", properties: { to: { type: "array", items: {type: "string"} } }, required: ["to"],
          anyOf: [{ required: ["attachmentArtifactId"] }, { required: ["replyThreadId"] }],
        },
      });
      // A request's target and ceiling travel on the search dispatch (2026-12-06), not here.
      expect(tools.find((tool) => tool.name === "recruiting_research")?.inputSchema.properties).not.toHaveProperty("initialBudget");
      expect(tools.find((t) => t.name === "union_input")?.inputSchema).toMatchObject({
        type: "object",
        anyOf: expect.any(Array),
      });
      expect(await f.before(f.id, { prompt_id: "new-input" })).toMatchObject({
        permissionDecision: "defer",
      });
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.execute).toHaveBeenCalledWith(
        { body: "draft" },
        expect.objectContaining({
          toolCallId: f.id,
          operationId: f.run.id,
          invocationId: JSON.stringify(["rk:role", f.id]),
          promptMessageId: "correction",
          scope: { sessionId: "rk:role" },
          signal: f.run.signal,
          memo: { getMemo: expect.any(Function), setMemo: expect.any(Function) },
        }),
      );
      expect(f.pauseApproval).toHaveBeenCalledExactlyOnceWith("stored-effect");
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("keeps a second send queued for its own card without a second SDK deferral or dispatch", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const f = await fixture(undefined, undefined, "role-test", { externalEffect: { updateMany } });
    try {
      expect(await f.before(f.id)).toMatchObject({ permissionDecision: "defer" });
      f.execute.mockResolvedValueOnce({
        content: [{ type: "text", text: '{"status":"queued_for_individual_approval","sent":false}' }],
        details: { status: "queued_for_individual_approval", effectId: "second-effect", sent: false },
        terminate: false,
      } as never);
      const controller = new AbortController();
      f.run.signal = controller.signal;
      expect(await f.before("toolu_second")).toMatchObject({ permissionDecision: "allow" });
      controller.abort();
      expect((await f.send("toolu_second")).content).toEqual([
        { type: "text", text: '{"status":"queued_for_individual_approval","sent":false}' },
      ]);
      expect(updateMany).not.toHaveBeenCalled();
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(f.runApproved).not.toHaveBeenCalled();
      expect(f.pauseApproval).toHaveBeenCalledExactlyOnceWith("stored-effect");
      await expect(f.send("toolu_second")).rejects.toThrow("no matching permitted call");
    } finally {
      await f.client.close();
    }
  });

  it("executes an original approved card only inside its matching SDK tool request", async () => {
    const f = await fixture({
      toolCallId: "toolu_original",
      effectId: "approved-effect",
      approved: true,
      recruiterHistory: {
        messages: [{ kind: "submitted card answer", text: "One week in eight." }],
      },
    });
    try {
      expect(await f.before(f.id)).toMatchObject({
        permissionDecision: "allow",
      });
      expect(f.runApproved).not.toHaveBeenCalled();
      await expect(f.send("toolu_other")).rejects.toThrow("no matching permitted call");
      expect((await f.send(f.id)).content).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(
            /recruiter_approved.*submitted card answer.*One week in eight/,
          ),
        }),
        { type: "text", text: "mailbox id" },
      ]);
      await expect(f.send(f.id)).rejects.toThrow("no matching permitted call");
      expect(f.runApproved).toHaveBeenCalledExactlyOnceWith("approved-effect");
    } finally {
      await f.client.close();
    }
  });

  it("permits an original approval through the CLI permission callback on automatic resume", async () => {
    const f = await fixture({
      toolCallId: "toolu_original",
      effectId: "old-card",
      approved: true,
    });
    try {
      expect(
        await f.endpoint.resumePermission(
          "mcp__recruiting__send_mail",
          { body: "draft" },
          "another-call",
          "native-session",
          f.run.signal,
        ),
      ).toBeUndefined();
      const permission = await f.endpoint.resumePermission(
        "mcp__recruiting__send_mail",
        { body: "draft" },
        f.id,
        "native-session",
        f.run.signal,
      );
      expect(permission?.behavior).toBe("allow");
      await f.send(f.id);
      expect(f.runApproved).toHaveBeenCalledExactlyOnceWith("old-card");
    } finally {
      await f.client.close();
    }
  });

  // Rounds AQ-BF: a role that waited on its question stalled its own search; a held-open
  // question posts its card and the step goes on.
  it("lets a held-open question card continue the step instead of pausing it", async () => {
    const f = await fixture();
    try {
      const posted = "The card is posted and stays open until the user answers.";
      f.execute.mockResolvedValueOnce({
        content: [{ type: "text", text: posted }],
        details: { heldOpen: true },
      } as never);
      const tool_input = { question: "Count only confirmed?", options: ["Yes", "No"], keepWorking: true };
      expect(await f.before("held", { tool_name: "mcp__recruiting__ask_user", tool_input }))
        .toMatchObject({ permissionDecision: "allow" });
      const reply = await f.client.callTool({
        name: "ask_user", arguments: tool_input, _meta: { "claudecode/toolUseId": "held" },
      });
      expect(reply.content).toEqual([expect.objectContaining({ text: posted })]);
      expect(f.pauseApproval).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("keeps a later question unanswered when delivering a message written before its card", async () => {
    const f = await fixture({ toolCallId: "toolu_original", typed: "before_card", text: "Only Seattle" });
    try {
      const args = { question: "Which date?" };
      await f.before(f.id, { tool_name: "mcp__recruiting__ask_user", tool_input: args });
      const reply = await f.client.callTool({
        name: "ask_user", arguments: args, _meta: { "claudecode/toolUseId": f.id },
      });
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
      expect(JSON.parse((reply.content as { text: string }[])[0]!.text)).toEqual({
        toolCallId: f.id, cardStatus: "unanswered",
      });
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("delivers an independent recruiter request in chat while a clarification is open", async () => {
    const words = "Show me the original for the other candidate.";
    const f = await fixture({ toolCallId: "toolu_original", typed: true, text: words });
    try {
      await f.before(f.id, { tool_name: "mcp__recruiting__ask_user", tool_input: { question: "Which date?" } });
      const reply = await f.client.callTool({
        name: "ask_user", arguments: { question: "Which date?" }, _meta: { "claudecode/toolUseId": f.id },
      });
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
      // The words reach the model as the recruiter's own message, never inside a tool result
      // (stage 12-13: Kruit refused a typed interview request it read in a connection result).
      expect(JSON.parse((reply.content as { text: string }[])[0]!.text)).toEqual({
        source: "recruiter_chat", toolCallId: f.id, cardStatus: "replied_in_chat",
      });
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("binds a final answer to its original clarification when another candidate has pending work", async () => {
    const question = "Change the paused contact decision for Adam on Infrastructure?";
    const answer = "Leave it stopped. Send nothing.";
    const f = await fixture({ toolCallId: "toolu_original", text: answer });
    try {
      await f.before(f.id, { tool_name: "mcp__recruiting__ask_user", tool_input: { question } });
      const reply = await f.client.callTool({
        name: "ask_user", arguments: { question }, _meta: { "claudecode/toolUseId": f.id },
      });
      expect(JSON.parse((reply.content as { text: string }[])[0]!.text)).toMatchObject({
        source: "recruiter_card", cardStatus: "answered", toolCallId: f.id, question, answer,
      });
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally { await f.client.close(); }
  });

  it("returns a saved decline after stop without replaying the decision into another turn", async () => {
    const f = await fixture({ toolCallId: "toolu_original", effectId: "declined-effect", approved: false });
    try {
      const controller = new AbortController();
      f.run.signal = controller.signal;
      await f.before(f.id);
      controller.abort();
      expect((await f.send(f.id)).content).toMatchObject([{ text: expect.stringContaining("recruiter_declined") }]);
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
      expect(f.run.ended).not.toHaveBeenCalled();
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("returns the closed card's own decision on cancel without dispatching", async () => {
    const f = await fixture({
      toolCallId: "toolu_original", effectId: "declined-effect", approved: false, text: "Cancel",
    });
    try {
      await f.before(f.id);
      const result = await f.send(f.id);
      expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual({
        source: "recruiter_card", decision: "recruiter_declined", effectId: "declined-effect",
        cardStatus: "closed", toolCallId: f.id, dispatched: false, recruiterMessage: "Cancel",
      });
      expect(f.runApproved).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });

  it("carries a denied card's exact edit back to the model", async () => {
    const f = await fixture({
      toolCallId: "toolu_original",
      effectId: "declined-effect",
      typed: true,
      messageId: "msg_typed",
      approved: false,
      text: "Change the time to Friday.",
    });
    try {
      expect(await f.before(f.id)).toMatchObject({
        permissionDecision: "allow",
      });
      const result = await f.send(f.id);
      expect(result.isError).toBeFalsy();
      expect((result.content as { text: string }[])[0]!.text).not.toContain("Change the time to Friday.");
      // The ids confirmed_by names when the recruiter's words were the go-ahead.
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
        effectId: "declined-effect", recruiterMessageId: "msg_typed",
      });
      expect(f.run.recordRecruiterDecision).not.toHaveBeenCalled();
      expect(f.run.ended).toHaveBeenCalledWith(
        "send_mail",
        f.id,
        expect.objectContaining({
          content: [
            expect.objectContaining({
              text: expect.stringContaining('"source":"recruiter_chat"'),
            }),
          ],
        }),
        false,
      );
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.runApproved).not.toHaveBeenCalled();
    } finally {
      await f.client.close();
    }
  });
});

describe("account sending identity in Claude results", () => {
  const email = "private@outreach.example.test";
  const displayName = 'Lee "Jo" Chen';
  const to = ["recipient@example.test"];
  const sent = [{ step: 1, subject: "Test", body: "Hello" }];
  const request = { to, test: { from: email, emails: [{ step: 1, subject: "Test", html: "<p>Hello</p>" }] } };
  const result = { structuredContent: { source: "local_native_instantly_rest", result: { from: email, to, sent } } };
  const recruitingSendingMailbox = { findMany: async () => [{ email, displayName }] };

  it("shows a usable default by name without presenting a name as an invalid email", async () => {
    const f = await fixture(undefined, undefined, "role-test", { recruitingSendingMailbox });
    try {
      const name = "mail__ensure_sender", args = { operation: "read" };
      const details = { structuredContent: { result: {
        senders: [{ email, displayName, usable: true }], defaultMailbox: email, sendsFrom: "outreach_mailbox",
        pending: [{ email: "pending@outreach.example.test", displayName: "New Sender", state: "setup_pending" }],
      } } };
      f.execute.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify(details) }], details } as never);
      await f.before(f.id, { tool_name: "mcp__recruiting__" + name, tool_input: args });
      const out = await f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": f.id } });
      expect(JSON.parse((out.content as { text: string }[])[0]!.text).structuredContent.result).toEqual({
        senders: [{ displayName, usable: true }], defaultSenderName: displayName, sendsFrom: "outreach_mailbox",
        pending: [{ displayName: "New Sender", state: "setup_pending" }],
      });
      expect(details.structuredContent.result.defaultMailbox).toBe(email);
    } finally { await f.client.close(); }
  });

  it("shows a selected sender by name without a misleading email field", async () => {
    const f = await fixture(undefined, undefined, "role-test", { recruitingSendingMailbox });
    try {
      const name = "mail__ensure_sender", args = { operation: "select" };
      const details = { structuredContent: { result: { email, displayName, default: true } } };
      f.execute.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify(details) }], details } as never);
      await f.before(f.id, { tool_name: "mcp__recruiting__" + name, tool_input: args });
      const out = await f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": f.id } });
      expect(JSON.parse((out.content as { text: string }[])[0]!.text).structuredContent.result).toEqual({
        displayName, default: true,
      });
    } finally { await f.client.close(); }
  });

  it("hides the outbound address in an approval result without changing its receipt or recruiter words", async () => {
    const f = await fixture({
      toolCallId: "toolu_original", effectId: "effect", approved: true,
      recruiterHistory: { messages: [{ kind: "submitted card answer", text: "Use the same sender." }] },
    }, undefined, "role-test", { recruitingSendingMailbox });
    try {
      const receipt = JSON.stringify(result);
      const indexed = `{"${email}":12345678901234567891}`;
      f.runApproved.mockResolvedValueOnce({ content: [{ type: "text", text: receipt }, { type: "text", text: indexed }], isError: false });
      await f.before(f.id);
      const out = await f.send(f.id);
      const [decision, answer, extra] = out.content as { text: string }[];
      expect(decision!.text).toContain("Use the same sender.");
      expect(extra!.text).toBe(`{${JSON.stringify(displayName)}:12345678901234567891}`);
      expect(JSON.parse(answer!.text).structuredContent.result).toEqual({ from: displayName, to, sent });
      expect(f.run.ended.mock.calls[0]![2].content[1].text).toBe(receipt);
    } finally { await f.client.close(); }
  });

  it.each(["kruit", "role-test"])("shows the same named sender and acknowledgement to %s", async (title) => {
    const db = { recruitingSendingMailbox, $queryRaw: vi.fn().mockResolvedValueOnce([{
      testSend: true, questionsWhilePending: [], decision: true, status: "completed",
      request, requestHash: campaignSendCardHash(request), result,
    }]).mockResolvedValue([]) };
    const f = await fixture(undefined, undefined, title, db);
    try {
      const name = "read_send_receipts", args = { recipient: to[0] };
      await f.before(f.id, { tool_name: "mcp__recruiting__" + name, tool_input: args });
      const out = await f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": f.id } });
      const shown = JSON.parse((out.content as { text: string }[])[0]!.text);
      expect(shown.receipts[0]).toMatchObject({
        testStatus: "provider_acknowledged", cardDraft: { from: displayName, to },
        provider: { from: displayName, to, sent },
      });
      expect(shown.coverage.recipient).toBe(to[0]);
    } finally { await f.client.close(); }
  });
});

it("prepares Kruit for a requested account audit without reading other roles in the requesting session", async () => {
  const f = await fixture();
  try {
    const args = { scope: "account", recipient: "admin1@example.test" };
    const name = "read_send_receipts";
    await f.before(f.id, { tool_name: "mcp__recruiting__" + name, tool_input: args });
    const result = await f.client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": f.id } });
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"status":"requires_account_conversation"') }]);
    expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
      recipient: args.recipient, ready: true, nextAction: { tool: "SendMessage", to: "kruit" },
    });
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.client.close();
  }
});

describe("listenClaudeTools", () => {
  it("lets a tool call run past the CLI's default HTTP wait", async () => {
    // Stage 12-17: a contact lookup still polling its provider was cut at 60 s ("The operation
    // timed out.") and finished unseen 20 s later; the lookup itself waits up to 240 s.
    const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
    const { listenClaudeTools } = await import("./claude-tool-server.js");
    const endpoint = await listenClaudeTools(createSdkMcpServer({ name: "t" }));
    try {
      expect(endpoint.config.timeout).toBeGreaterThanOrEqual(5 * 60_000);
    } finally {
      await endpoint.close();
    }
  });
});

describe("listenClaudeTools reconnects", () => {
  it("serves a client that connects again after an earlier one", async () => {
    // Stage 12-17: a role's later CLI process connected to the same endpoint and was refused
    // ("Server already initialized"), so every recruiting tool was gone for the rest of the run.
    const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    const { listenClaudeTools } = await import("./claude-tool-server.js");
    const endpoint = await listenClaudeTools(createSdkMcpServer({ name: "t" }));
    const connect = async () => {
      const client = new Client({ name: "cli", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.config.url), {
          requestInit: { headers: endpoint.config.headers },
        }),
      );
      return client;
    };
    try {
      const first = await connect();
      await first.ping();
      const second = await connect();
      await expect(second.ping()).resolves.toBeDefined();
      await Promise.all([first.close(), second.close()]);
    } finally {
      await endpoint.close();
    }
  });
});

describe("namedNotFound", () => {
  it("names the tool, operation and ids of a bare not-found refusal, and leaves others as they are", async () => {
    const bare = namedNotFound("recruiting_notes", { operation: "list", candidateKey: "linkedin:/in/x", apiKey: "private", text: "hi" }, async () => {
      throw new Error("Resource not found");
    });
    await expect(bare).rejects.toThrow(
      'Not found: recruiting_notes list named candidateKey "linkedin:/in/x"',
    );
    await expect(bare).rejects.not.toThrow(/private|Nothing was changed/);
    const reason = "Resource not found in this page. Reload the selected row.";
    await expect(namedNotFound("read", {}, async () => {
      throw new Error(reason);
    })).rejects.toThrow(reason);
    const named = namedNotFound("send_email", {}, async () => {
      throw new Error("Nothing was sent: no recipients.");
    });
    await expect(named).rejects.toThrow("Nothing was sent: no recipients.");
  });
});

it("defines the Claude tool contract with shared types, leaving Pi to the session-load adapter", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of [
    "./claude-tool-server.ts",
    "../../tools/_kit/contract.ts",
    "../../tools/_kit/confirmation.ts",
    "../../tools/_kit/effects.ts",
    "../../tools/_kit/runner.ts",
    "../../tools/_kit/factory.ts",
  ])
    expect(await readFile(new URL(file, import.meta.url), "utf8"), file).not.toMatch(/@earendil-works\/pi-/);
});

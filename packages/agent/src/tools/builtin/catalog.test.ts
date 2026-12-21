import type { AgentHarnessToolInvocation, Context } from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "../../../tools/registry.js";
import { completionEmailTool } from "@rakazo/adapters/modules/completion-email";
import { parametersFor } from "@rakazo/adapters/modules/pi-runtime";
import { userProgressClientNonce } from "@rakazo/adapters/modules/user-progress";
import type * as RunProjection from "../../runtime/run-projection.js";
import { publishMessage } from "../../runtime/run-projection.js";
import { selectBuiltinToolsForRun } from "../../runtime/session-tools.js";
import type { ToolScope, ToolServices } from "../../../tools/_kit/contract.js";
import { buildToolSet } from "../../runtime/pi-tool-set.js";
import { builtinCatalogs, builtinDefinitions } from "./catalog.js";
import { registerWorkspaceFile } from "./workspace.js";
import { orThrow } from "./define.js";
import type { BuiltinOperation, BuiltinServices } from "./services.js";

vi.mock("../../runtime/run-projection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunProjection>()),
  publishMessage: vi.fn(async () => ({ id: "message" })),
  notifyRun: vi.fn(async () => undefined),
}));

const scope: ToolScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  sessionId: "session",
  roleId: null,
  hideVendors: true,
};
const invocation: AgentHarnessToolInvocation = {
  invocationId: "inv-1",
  operationId: "run-1",
  turnId: "turn-1",
  getMemo: async () => undefined,
  setMemo: async () => undefined,
};
const context: Context = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT);
const toolServices = {
  effects: { claim: vi.fn(), complete: vi.fn() },
  confirmation: { parameter: {}, split: (args) => ({ args }), decide: vi.fn() },
} satisfies ToolServices;

function operation(overrides: Partial<BuiltinOperation> = {}): BuiltinOperation {
  return {
    run: {
      id: "run-1",
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      trigger: "user",
      sourceMessageId: "message-1",
    },
    bot: { id: "bot", name: "Kruit", spaceId: "space" },
    thread: {
      id: "thread",
      groupId: null,
      nextMessageSeq: 4,
      historyCompactedUpToSeq: null,
      historyCompactionGeneration: 0,
    },
    context: {
      operationId: "run-1",
      traceId: "run-1",
      spaceId: "space",
      userId: "user",
      signal: new AbortController().signal,
    },
    secrets: { values: ["sk-secret"], register: () => undefined },
    agentEnvironment: {},
    computer: {
      storedId: "computer",
      mode: "dedicated",
      get: async () => {
        throw new Error("no computer");
      },
      ready: undefined,
      markDirty: () => undefined,
      flush: async () => undefined,
      heldForTakeover: false,
      networkLocked: () => false,
      applyNetwork: async () => undefined,
      visual: { streak: { count: 0 } },
    },
    channelId: undefined,
    historySearchBeforeSeq: 4,
    tools: [],
    ...overrides,
  };
}

function builtinServices(deps: Record<string, unknown> = {}, env = operation()): BuiltinServices {
  return {
    deps: deps as unknown as BuiltinServices["deps"],
    web: {} as BuiltinServices["web"],
    browser: {} as BuiltinServices["browser"],
    operation: async () => env,
  };
}

/** The builtin names a session offers today, other than the recruiting tools (workstream B). */
const offeredToday = [...builtinAgentTools, completionEmailTool]
  .map((tool) => tool.name)
  .filter((name) => !name.startsWith("recruiting_"));

describe("builtin and coordination catalogs", () => {
  it("allows one normalized site for the run owner and applies the network only after saving", async () => {
    const upsert = vi.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValue({});
    const applyNetwork = vi.fn();
    const env = operation();
    const ready = { id: "computer", botId: "bot", kind: "docker" as const, providerRef: "computer" };
    env.computer = { ...env.computer, ready, applyNetwork };
    const services = builtinServices({ prisma: { actionApprovalRule: { upsert } } }, env);
    const site = builtinDefinitions(services).find((entry) => entry.name === "allow_computer_site")!;
    if (site.effect === "send") throw new Error("allow_computer_site is not a send");
    const call = {
      scope, invocationId: "inv-1", operationId: "run-1", signal: new AbortController().signal,
      progress: () => undefined, memo: invocation, services: toolServices,
    };
    await expect(site.run({ site: "*" }, call)).rejects.toThrow();
    expect(upsert).not.toHaveBeenCalled();
    await expect(site.run({ site: "example.com" }, call)).rejects.toThrow("write failed");
    expect(applyNetwork).not.toHaveBeenCalled();
    const key = {
      spaceId: env.run.spaceId, createdByUserId: env.run.userId,
      effect: "always_allow", matchKind: "egress", matchValue: "example.com",
    };
    for (const value of ["https://EXAMPLE.com/path", "example.com"]) {
      await site.run({ site: value }, call);
      expect(upsert).toHaveBeenLastCalledWith({
        where: { spaceId_createdByUserId_effect_matchKind_matchValue: key }, create: key, update: {},
      });
    }
    expect(applyNetwork).toHaveBeenCalledTimes(2);
    expect(applyNetwork).toHaveBeenCalledWith(ready);
  });

  it("requires a durable update_bot event even for notifyOnFinish alone", async () => {
    const updated = { id: "bot", name: "Kruit", title: "", description: "", color: "blue", notifyOnFinish: false };
    const create = vi.fn().mockRejectedValueOnce(new Error("event unavailable")).mockResolvedValue({ seq: 4 });
    const tx = {
      bot: { update: vi.fn().mockResolvedValue(updated) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 5, userId: "user" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create },
    };
    const prisma = {
      bot: { update: vi.fn().mockResolvedValue(updated) },
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    };
    const events = { append: vi.fn().mockRejectedValue(new Error("event unavailable")), notify: vi.fn().mockResolvedValue(undefined) };
    const definition = builtinDefinitions(builtinServices({ prisma, events })).find((entry) => entry.name === "update_bot")!;
    if (definition.effect === "send") throw new Error("update_bot is not a send");
    const call = {
      scope, invocationId: "inv-1", operationId: "run-1", signal: new AbortController().signal,
      progress: () => undefined, memo: invocation, services: toolServices,
    };
    await expect(definition.run({ notifyOnFinish: false }, call)).rejects.toThrow("event unavailable");
    expect(tx.bot.update).toHaveBeenCalledWith({
      where: { id: "bot" },
      data: { notifyOnFinish: false },
      select: expect.objectContaining({ color: true, notifyOnFinish: true }),
    });
    expect(prisma.bot.update).not.toHaveBeenCalled();
    expect(events.notify).not.toHaveBeenCalled();
    await expect(definition.run({ notifyOnFinish: false }, call)).resolves.toMatchObject({
      ok: true, avatar: "blue", notifyOnFinish: false,
    });
    expect(create).toHaveBeenCalledWith({ data: {
      spaceId: "space", threadId: "thread", botId: "bot", runId: "run-1", seq: 4,
      type: "bot.updated", payload: { botId: "bot", name: "Kruit", title: "", description: "" },
    } });
    expect(events.notify).toHaveBeenCalledWith("thread", 4);
  });

  it("registers workspace MCP files through the same pending approval as the builtin", async () => {
    const tx = {
      secret: { create: vi.fn() },
      mcpServer: { create: vi.fn().mockResolvedValue({ id: "server", name: "Local" }) },
      thread: { update: async () => ({ nextMessageSeq: 2, nextEventSeq: 5, userId: "user" }) },
      run: { findUnique: async () => ({ status: "running" }) },
      message: { create: async () => ({ id: "card" }) },
      event: { create: vi.fn().mockRejectedValueOnce(new Error("event failed")).mockResolvedValue({ seq: 4 }) },
    };
    const notify = vi.fn().mockResolvedValue(undefined);
    const services = builtinServices({
      prisma: { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) },
      secretStore: { put: async () => ({ id: "stored", ciphertext: "opaque" }) },
      events: { notify },
    });
    const call = {
      scope, invocationId: "inv-1", operationId: "run-1", signal: new AbortController().signal,
      progress: () => undefined, memo: invocation, services: toolServices,
    };
    const local = { command: "fixture", args: ["--local"], env: { OPTION: "fixture" } };
    const file = () => registerWorkspaceFile(services, call, ".mcp.json", JSON.stringify({ mcpServers: { Local: local } }));
    await expect(file()).rejects.toThrow("event failed");
    expect(notify).not.toHaveBeenCalled();
    await expect(file()).resolves.toMatchObject({ mcp: [{ server_id: "server", assigned_to_self: false }] });
    expect(tx.mcpServer.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      command: "fixture", args: ["--local"], env: { OPTION: true }, transport: "stdio", endpoint: null,
      secretId: "stored", enabled: true,
    }) });
    expect(tx.event.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      type: "thread.message.created", payload: expect.objectContaining({ blocks: [{
        kind: "mcp_approval", name: "Local", serverId: "server", transport: "stdio",
        endpoint: null, status: "pending", needsOAuth: false,
      }] }),
    }) });
    expect(notify).toHaveBeenCalledWith("thread", 4);
    const add = builtinDefinitions(services).find(entry => entry.name === "add_mcp_server")!;
    if (add.effect === "send") throw new Error("unexpected send");
    await add.run({ name: "Local", command: "fixture", transport: "stdio", assign_to_self: false }, call);
    expect(tx.event.create).toHaveBeenCalledTimes(2);
    expect(tx.secret.create).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("leaves skill publication to the recruiting manager and pins ordinary file updates", async () => {
    const call = {
      scope, invocationId: "inv-1", operationId: "run-1", signal: new AbortController().signal,
      progress: () => undefined, memo: invocation, services: toolServices,
    };
    const row = { id: "mine", name: "Sourcing map", source: "user", revision: 1 };
    const agentSkill = {
      findMany: vi.fn().mockResolvedValueOnce([row]).mockResolvedValue([{ ...row, revision: 2 }]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    const prisma = {
      thread: { findFirst: async () => ({ groupId: null, activeRecruitingRole: null }) },
      agentSkill,
      taughtSkill: { findMany: async () => [] },
    };
    const save = (env: BuiltinOperation, path = "skills/map/SKILL.md") => registerWorkspaceFile(
      builtinServices({ prisma }, env), call, path,
      "---\nname: Sourcing map\ndescription: Map\n---\nNew steps",
    );
    for (const thread of [{ activeRecruitingRoleId: "role" }, { groupId: "recruiting-global-1" }]) {
      await save(operation({ thread: { ...operation().thread, ...thread } }));
      expect(agentSkill.findMany).not.toHaveBeenCalled();
    }
    expect(await save(operation())).toMatchObject({ skill: { error: expect.any(String) } });
    expect(agentSkill.findMany.mock.calls[0]?.[0].where).toMatchObject({
      spaceId: "space", userId: "user", enabled: true, roleIds: { isEmpty: true },
    });
    expect(agentSkill.updateMany.mock.calls[0]?.[0].where.revision).toBe(1);
    for (const path of ["skills/personal/mine/1/SKILL.md", "skills/personal/other/2/SKILL.md"]) {
      expect(await save(operation(), path)).toMatchObject({ skill: { error: expect.any(String) } });
    }
    expect(agentSkill.updateMany).toHaveBeenCalledTimes(1);
  });

  it("define every builtin tool once, with the schema and words the model is offered today", () => {
    const definitions = builtinDefinitions(builtinServices());
    expect(definitions.map((definition) => definition.name).sort()).toEqual(
      [...offeredToday].sort(),
    );
    for (const source of [...builtinAgentTools, completionEmailTool]) {
      const definition = definitions.find((candidate) => candidate.name === source.name);
      if (!definition) continue;
      expect(definition.description).toBe(source.description);
      expect(definition.parameters).toEqual(parametersFor(source));
    }
    // A stored name is unique, so the factory takes the whole set.
    expect(() => buildToolSet(definitions, { services: toolServices })).not.toThrow();
  });

  it.each([
    ["an owner's bot", {}],
    [
      "a recruiting agent",
      { allowedBuiltinTools: ["memory", "ask_user", "delegate_work", "wait_for_work"] },
    ],
    ["a background run", { trigger: "routine" }],
    ["a chat-channel run", { messagingChannelRun: true }],
    ["a voice call on a screen", { voiceCall: true, graphicalToolsAllowed: true }],
  ])("load exactly the builtin names %s is offered", async (_case, options) => {
    const offered = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      cloudAgentEnabled: true,
      messagingChannelRun: false,
      ticketBoardEnabled: true,
      historyRetrievalEnabled: true,
      ...options,
    }).map((tool) => tool.name);
    const loaded = (
      await Promise.all(
        builtinCatalogs(builtinServices(), async () => offered).map((catalog) =>
          catalog.load(scope, []),
        ),
      )
    ).flat();
    expect(loaded.map((definition) => definition.name).sort()).toEqual(
      offered.filter((name) => !name.startsWith("recruiting_")).sort(),
    );
  });
});

describe("argument repairs", () => {
  it("move from session-tools.ts with their tools", () => {
    const definitions = builtinDefinitions(builtinServices());
    const repair = (name: string, raw: Record<string, unknown>) =>
      definitions.find((definition) => definition.name === name)!.prepareArguments!(raw);
    expect(repair("update_bot", { notify_on_finish: false, stray: 1 })).toEqual({
      notifyOnFinish: false,
    });
    expect(repair("archive_bot", { confirmName: "Scout", botId: "b1" })).toEqual({
      confirm_name: "Scout",
      bot_id: "b1",
    });
    // An unset computer mode stays unset: the enum accepts only "team" or "dedicated".
    expect(repair("spawn_bot", { name: "Scout", prompt: "research venues" })).not.toHaveProperty(
      "computer_mode",
    );
    expect(repair("spawn_bot", { name: "Scout", computer_mode: "team" })).toMatchObject({
      computer_mode: "team",
    });
    // A tool without its own repair keeps its arguments unless its schema forbids extras, as today.
    expect(repair("web_search", { query: "rust" })).toEqual({ query: "rust" });
  });
});

describe("a builtin's failure", () => {
  it("is thrown with its facts, never returned as an error result", () => {
    expect(() => orThrow({ error: "file not found" })).toThrow("file not found");
    expect(() => orThrow({ error: "file is too large", path: "a.txt" })).toThrow(
      JSON.stringify({ error: "file is too large", path: "a.txt" }),
    );
    expect(orThrow({ ok: true })).toEqual({ ok: true });
  });
});

describe("ask_user", () => {
  it("returns the posted card ID for a later resolve_questions call", async () => {
    const set = buildToolSet(builtinDefinitions(builtinServices()), { services: toolServices });
    const tool = set.tools.find((candidate) => candidate.name === "ask_user")!;
    const args = tool.prepareArguments!({ question: "When?", options: ["Today", "Tomorrow"], keepWorking: true });
    const result = await tool.execute("call", args, () => undefined, scope, invocation, context);
    expect(result.content).toMatchObject([{ type: "text", text: expect.stringContaining('"cardId":"message"') }]);
  });

  it.each(["user", "recruiting_research"] as const)(
    "retains the agent's question, options and wait on a %s turn",
    async (trigger) => {
      const env = operation();
      env.run.trigger = trigger;
      env.thread.activeRecruitingRoleId = "role";
      const pauseRunForInput = vi.fn(async () => true);
      const services = builtinServices({ events: { pauseRunForInput }, prisma: {} }, env);
      const set = buildToolSet(builtinDefinitions(services), { services: toolServices });
      const tool = set.tools.find((candidate) => candidate.name === "ask_user")!;
      const args = tool.prepareArguments!({
        question: "Which city?",
        options: ["Austin", "Remote"],
      });
      const result = await tool.execute("call", args, () => undefined, scope, invocation, context);
      expect(result).toMatchObject({
        content: [{ type: "text", text: "Waiting for the user's answer." }],
        terminate: true,
      });
      expect(pauseRunForInput).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run-1",
          blocks: [
            expect.objectContaining({
              kind: "ask",
              toolCallId: "call",
              text: "Which city?",
              actions: [
                { id: "choice-1", label: "Austin" },
                { id: "choice-2", label: "Remote" },
              ],
            }),
          ],
        }),
      );
    },
  );

  it("fails without a card when it has no options", async () => {
    const pauseRunForInput = vi.fn(async () => true);
    const set = buildToolSet(
      builtinDefinitions(builtinServices({ events: { pauseRunForInput } })),
      {
        services: toolServices,
      },
    );
    const tool = set.tools.find((candidate) => candidate.name === "ask_user")!;
    await expect(
      tool.execute(
        "call",
        { question: "Which city?" },
        () => undefined,
        scope,
        invocation,
        context,
      ),
    ).rejects.toThrow("two to four unique, non-empty options");
    expect(pauseRunForInput).not.toHaveBeenCalled();
  });
});

describe("request_takeover", () => {
  it("waits on control under the run's computer lease and pauses on its placeholder", async () => {
    const pauseRunForTakeover = vi.fn(async () => true);
    const get = vi.fn(async () => ({ id: "screen" }) as never);
    const env = operation();
    const services = builtinServices(
      { events: { pauseRunForTakeover }, prisma: {} },
      { ...env, computer: { ...env.computer, get } },
    );
    const set = buildToolSet(builtinDefinitions(services), { services: toolServices });
    const tool = set.tools.find((candidate) => candidate.name === "request_takeover")!;
    const args = tool.prepareArguments!({ reason: "Sign in with sk-secret" });
    const result = await tool.execute("call", args, () => undefined, scope, invocation, context);
    expect(result).toMatchObject({
      content: [{ type: "text", text: "Takeover requested." }],
      terminate: true,
    });
    expect(get).toHaveBeenCalledOnce();
    expect(pauseRunForTakeover).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        computerId: "computer",
        reason: expect.not.stringContaining("sk-secret"),
      }),
    );
    expect(publishMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "run-1" }),
      "bot",
      [expect.objectContaining({ kind: "computer", state: "Needs you" })],
    );
  });

  it("fails when the run can no longer wait", async () => {
    const pauseRunForTakeover = vi.fn(async () => false);
    const env = operation();
    const services = builtinServices(
      { events: { pauseRunForTakeover }, prisma: {} },
      { ...env, computer: { ...env.computer, get: async () => ({ id: "screen" }) as never } },
    );
    const set = buildToolSet(builtinDefinitions(services), { services: toolServices });
    const tool = set.tools.find((candidate) => candidate.name === "request_takeover")!;
    await expect(
      tool.execute("call", { reason: "Sign in" }, () => undefined, scope, invocation, context),
    ).rejects.toThrow("no longer live");
  });
});

describe("message_user", () => {
  it("posts each progress note of a run as its own numbered message", async () => {
    const services = builtinServices({
      prisma: {
        message: {
          findMany: async () => [
            { clientNonce: null },
            { clientNonce: userProgressClientNonce("run-1", 0) },
          ],
        },
      },
    });
    const definition = builtinDefinitions(services).find(
      (candidate) => candidate.name === "message_user",
    )!;
    expect(definition.family).toBe("coordination");
    if (definition.effect === "send") throw new Error("message_user is not a send");
    const call = {
      scope,
      invocationId: "inv-1",
      operationId: "run-1",
      signal: new AbortController().signal,
      progress: () => undefined,
      memo: invocation,
      services: toolServices,
    };
    await expect(definition.run({ message: "Searching now." }, call)).resolves.toEqual({
      ok: true,
    });
    expect(publishMessage).toHaveBeenCalledWith(
      services.deps,
      expect.objectContaining({ id: "run-1" }),
      "bot",
      [{ kind: "text", text: "Searching now." }],
      true,
      // The note after one already posted is the run's second (index 1).
      expect.stringMatching(/^user-progress:run-1:1:/),
    );
    await expect(definition.run({ message: " " }, call)).rejects.toThrow("message is required");
  });
});

describe("a builtin's operation", () => {
  it("is refused when its run belongs to another conversation", async () => {
    vi.mocked(publishMessage).mockClear();
    const other = operation();
    const services = builtinServices(
      { prisma: { message: { findMany: async () => [] } } },
      { ...other, run: { ...other.run, spaceId: "other-space" } },
    );
    const definition = builtinDefinitions(services).find(
      (candidate) => candidate.name === "message_user",
    )!;
    if (definition.effect === "send") throw new Error("message_user is not a send");
    const call = {
      scope,
      invocationId: "inv-1",
      operationId: "run-1",
      signal: new AbortController().signal,
      progress: () => undefined,
      memo: invocation,
      services: toolServices,
    };
    await expect(definition.run({ message: "Searching now." }, call)).rejects.toThrow(
      "does not belong to this conversation",
    );
    expect(publishMessage).not.toHaveBeenCalled();
  });
});

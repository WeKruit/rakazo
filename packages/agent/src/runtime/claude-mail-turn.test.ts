import { tmpdir } from "node:os";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { SkillRecord } from "@rakazo/core";
import { recordTypedCardAnswers } from "@rakazo/domain/conversations";
import { afterEach, expect, it, vi } from "vitest";
import * as attachments from "../input/message-attachments.js";
import { driveClaudeRecruitingSession } from "./claude-driver.js";
import { openClaudePeer, RoleMaterialConflict } from "./claude-peers.js";
import { createClaudeToolServer } from "./claude-tool-server.js";

const native = vi.hoisted(() => ({
  sourceFor: vi.fn(async (_to: string, message: string) => message),
  query: vi.fn(),
  compact: vi.fn(async function* (_options: unknown): AsyncGenerator<unknown> {}),
  prepareTool: vi.fn(async () => ({})),
  pending: vi.fn(),
  delivered: vi.fn(),
  stopped: vi.fn(),
  opened: vi.fn(),
  finish: vi.fn(),
  dispatch: vi.fn(),
  toolContext: vi.fn(async () => ({ ...key, roleId: "role-one", hideVendors: true })),
  approvalMailbox: vi.fn(),
  connectorTools: vi.fn((): { name: string }[] => []),
  skills: [] as SkillRecord[],
  currentSkills: vi.fn<() => Promise<SkillRecord[]>>(),
  capturedInput: vi.fn(),
  beforeFinish: vi.fn(),
  post: vi.fn(),
  stream: vi.fn(async () => {}),
  clear: vi.fn(),
  dropSteps: vi.fn(),
  unresolved: vi.fn(),
  title: "role-one",
  applyFlagSettings: vi.fn(async () => {}),
  openRequest: vi.fn(async (): Promise<string | null> => null),
  recheck: vi.fn(),
  judgeYes: vi.fn(async (): Promise<number | undefined> => undefined),
  runFacts: vi.fn(async (): Promise<unknown> => []),
  folded: vi.fn(async (..._args: unknown[]): Promise<string[]> => []),
  bind: vi.fn(async (_args: unknown) => ({ count: 1 })),
}));
vi.mock("./claude-peer-inbox.js", async (load) => ({
  ...(await load<typeof import("./claude-peer-inbox.js")>()),
  foldedSupervisorPrompts: native.folded,
}));
vi.mock("@rakazo/adapters/modules/recruiting/search/open-request-at-stop", () => ({ openRequestAtStop: native.openRequest }));
vi.mock("@rakazo/adapters/modules/recruiting/candidates/recheck-shown", () => ({ recheckShownPeople: native.recheck }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (load) => ({ ...(await load<typeof import("@anthropic-ai/claude-agent-sdk")>()), query: native.query }));
vi.mock("@rakazo/domain/conversations", async (load) => ({
  ...(await load<typeof import("@rakazo/domain/conversations")>()),
  acquireSessionLease: async () => ({ fence: 1 }),
  releaseSessionLease: vi.fn(),
  pendingSessionInputs: native.pending,
  markSessionInputDelivered: native.delivered,
  recordTypedCardAnswers: vi.fn(async () => null),
}));
vi.mock("./role-mail-evidence.js", async (load) => ({
  ...(await load<typeof import("./role-mail-evidence.js")>()),
  readRoleMailEvidence: native.approvalMailbox,
}));
vi.mock("@rakazo/adapters/modules/candidate-mail-disposition", () => ({
  roleMailDispositionProgress: native.unresolved,
}));
vi.mock("@rakazo/adapters/modules/send-confirmation", () => ({
  closeUnusedCardConfirmations: vi.fn(), offerCardConfirmation: vi.fn(),
}));
vi.mock("@rakazo/adapters/modules/deployment-model", () => ({
  RECRUITING_CLAUDE_MODEL: { id: "fake", provider: "anthropic", acceptsImages: true },
}));
vi.mock("./claude-effort.js", () => ({
  recruitingClaudeEffort: vi.fn(),
}));
vi.mock("./session-load.js", () => ({
  loadSessionConfig: async () => ({
    systemPrompt: "Assigned instructions.",
    toolContext: native.toolContext,
    skills: native.skills,
    storedToolName: (name: string) => name,
    currentSkills: async () => (await native.currentSkills()) ?? native.skills,
    runFacts: native.runFacts,
    toolSet: { tools: [{ name: "ask_user" }, { name: "mail__reply_to_email" }, { name: "recruiting_scheduling" }, ...native.connectorTools()] },
  }),
}));
vi.mock("./room-catchup.js", () => ({
  prismaCatchupSource: vi.fn(),
  roomCatchup: async () => ({ messages: [], seenThrough: 1 }),
}));
vi.mock("./claude-peers.js", async (load) => ({
  ...(await load<typeof import("./claude-peers.js")>()),
  openClaudePeer: vi.fn(async () => ({
    recruiting: true,
    title: native.title,
    nativeSessionId: "native",
    cwd: tmpdir(),
    configDir: tmpdir(),
    runtimeDir: tmpdir(),
    started: vi.fn(),
    closed: vi.fn(),
    addresses: async () => [],
    prepareSend: async (to: string) => to === "kruit",
    sourceFor: native.sourceFor,
    verifiedOrigin: async () => "kruit",
    receivedRecruiterSource: async () => ({ messageId: "original" }),
  })),
}));
vi.mock("./claude-tool-server.js", () => ({
  createClaudeToolServer: vi.fn(() => ({ before: native.prepareTool, catalogDigest: "a".repeat(64), capabilities: "assigned_tool: read" })),
  listenClaudeTools: async () => ({ close: vi.fn() }),
  claudeRecruitingSpecialists: vi.fn(),
}));
vi.mock("./claude-transcript.js", () => ({ claudeTranscript: vi.fn() }));
vi.mock("./run-projection.js", () => ({
  createRunProjection: () => ({
    openRun: native.opened,
    endTool: vi.fn(),
    finishRun: native.finish,
    postText: native.post,
    streamText: native.stream,
    clearPreview: native.clear,
    dropSteps: native.dropSteps,
  }),
}));
vi.mock("./session-driver.js", async (load) => ({
  ...(await load<typeof import("./session-driver.js")>()),
  runApprovedCall: native.dispatch,
  endStoppedSessionRun: native.stopped,
  runInputOf: () => ({ trigger: "recruiting_checkin" }),
}));
vi.mock("./session-host.js", () => ({
  inputMessage: () => ({}),
  SESSION_HOST_TIMING: { renewMs: 60_000 },
}));

const key = {
  sessionId: "session",
  threadId: "role-thread",
  botId: "bot",
  userId: "owner",
  spaceId: "space",
};
const mail = {
  id: "arrival",
  kind: "followUp",
  trigger: "recruiting_checkin",
  payload: {
    internal: true,
    wakeKey: "inbound-mail:inbox",
    checkinReplyIds: ["current", "earlier"],
    text: "A correction",
  },
};
const human = { id: "human", kind: "message", trigger: "user", payload: { text: "Hello" } };
const success = (id: string) => ({
  type: "result",
  subtype: "success",
  result: "Done",
  user_message_uuids: [id],
  uuid: "result",
});
function replayCard(tool_use_id: string, name = "ask_user", failed = false) {
  const hook_event_name = failed ? "PostToolUseFailure" : "PostToolUse";
  const tool_name = "mcp__recruiting__" + name;
  const rule = native.query.mock.lastCall![0].options.hooks[hook_event_name]
    .find((rule: { matcher: string }) => new RegExp(rule.matcher).test(tool_name));
  return rule.hooks[0]({ hook_event_name, session_id: "native", tool_use_id, tool_name,
    ...(failed ? { error: "Action unavailable." } : { tool_response: {} }) });
}
type Stop = (fields?: object) => Promise<Record<string, unknown>>;
type Scenario = (stop: Stop, next: () => Promise<string>, readInput: () => Promise<{ done?: boolean }>) => AsyncIterable<object>;
function worker(
  rows: { id: string }[],
  scenario: Scenario,
  state = new Map<string, unknown>(),
  signal = new AbortController().signal,
) {
  vi.stubEnv("ANTHROPIC_API_KEY", "local-test-only");
  const received = new Set<string>();
  native.pending.mockImplementation(async () => rows.filter((r) => !received.has(r.id)));
  native.delivered.mockImplementation(async (_db, _lease, id: string) => received.add(id));
  const db = {
    $queryRaw: async () => (state.has("waitingCard") ? [state.get("waitingCard")] : []),
    externalEffect: { findFirst: async () => state.get("approvedEffect") ?? null },
    botMcpServer: { findMany: async () => state.get("connectorAssignments") ?? [] },
    sessionEntry: {
      findFirst: async (args?: { where?: { body?: { path?: string[] }; id?: string } }) =>
        args?.where?.body?.path?.[1] === "stop_reason"
          ? (state.get("answeredAfter") ?? null)
          : state.has("waitingCard") || state.has("transcript")
            ? { id: "transcript" }
            : (state.get("transcriptInputs") as { id: string }[] | undefined)?.some((row) => row.id === args?.where?.id)
              ? { seq: 1 }
              : null,
      findMany: async () => state.get("transcriptInputs") ?? [],
    },
    sessionInput: { findFirst: async () => null, updateMany: native.bind },
    run: {
      update: async ({ data }: { data: object }) => state.set("runUpdate", data),
      count: async () => 0,
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { id: string } }) =>
        (state.get("runRows") as Record<string, { status: string }> | undefined)?.[where.id] ?? null,
    },
    message: { findMany: async () => [{ blocks: [{ kind: "ask", toolCallId: "ask" }] }] },
    conversationSession: {
      updateMany: async () => ({ count: 1 }),
      findUniqueOrThrow: async () => ({ nextSeq: 1 }),
    },
    sessionValue: {
      findUnique: async ({ where }: { where: { sessionId_namespace_key: { key: string } } }) => ({
        value: state.get(where.sessionId_namespace_key.key),
      }),
      upsert: async ({ create }: { create: { key: string; value: unknown } }) =>
        state.set(create.key, create.value),
      deleteMany: async ({ where }: { where: { key: string } }) => state.delete(where.key),
    },
    $transaction: async (cb: (tx: unknown) => unknown): Promise<unknown> => cb(db),
  };
  native.finish.mockImplementation(async (id, _error, settle) => {
    native.beforeFinish(id);
    await settle(db);
  });
  native.query.mockImplementation(({ prompt, options }) => {
    if (prompt === "/compact") return native.compact(options);
    options.spawnClaudeCodeProcess({
      command: process.execPath,
      args: ["-e", ""],
      cwd: tmpdir(),
      env: {},
    });
    const stop: Stop = (fields = {}) =>
      options.hooks.Stop[0].hooks[0]({
        hook_event_name: "Stop",
        session_id: "native",
        stop_hook_active: false,
        ...fields,
      });
    const stream = scenario(stop, async () => {
      const item = (await prompt.next()).value;
      native.capturedInput(item);
      return item.uuid;
    }, () => prompt.next());
    return {
      [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      initializationResult: vi.fn(),
      interrupt: vi.fn(),
      applyFlagSettings: native.applyFlagSettings,
      close: vi.fn(),
    };
  });
  return driveClaudeRecruitingSession(
    {
      prisma: { ...db, ...(state.get("draftDb") as object) },
      workerId: "worker",
      projection: state.get("projection") ?? {},
      load: state.get("load") ?? { judge: { resolve: async () => ({ yes: native.judgeYes }) } },
      runner: {},
      realtime: { subscribe: async () => () => {} },
    } as unknown as Parameters<typeof driveClaudeRecruitingSession>[0],
    key,
    signal,
  );
}
const partial = (event: object, fields: object = {}) => ({
  type: "stream_event", session_id: "native", parent_tool_use_id: null, event, ...fields,
});
const textStart = (id: string) => [
  partial({ type: "message_start", message: { id: "response" } }, { user_message_uuid: id }),
  partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
] as const;
const textDelta = (text: string, fields?: object) =>
  partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, fields);

it.each(["kruit", "role-one"])("supplies %s with assigned instructions and tool discovery without a second recruiting playbook", async (title) => {
  native.title = title;
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    yield success(await next());
  });
  const { systemPrompt, tools } = native.query.mock.lastCall![0].options;
  expect(tools).toEqual(expect.arrayContaining(["Skill", "ToolSearch", "SendMessage"]));
  expect(systemPrompt.append).toContain("Assigned instructions.");
  expect(systemPrompt.append).toContain("assigned_tool: read");
  // These belong to the actual tool definition and its assigned skill.
  expect(systemPrompt.append).not.toMatch(/new_role\.client|convert_interview_time|read_send_receipts|assignmentDispatched|NO_RESPONSE/);
});

it("delivers a live correction with SDK human priority and leaves an independently queued request for its own turn", async () => {
  const first = { ...human, messageId: "first" };
  const queued = { ...human, id: "queued", messageId: "later", kind: "followUp" };
  const steer = { ...human, id: "correction", messageId: "change", payload: { text: "/adjust @the-team" } };
  await worker([first, queued, steer], async function* (_stop, next) {
    const ids = [await next(), await next()];
    expect(ids).toEqual([first.id, steer.id]);
    const [initial, correction] = native.capturedInput.mock.calls.map(([item]) => item);
    expect(initial.priority).not.toBe("now");
    expect(correction).toMatchObject({
      uuid: steer.id, priority: "now", origin: { kind: "human" }, client_composed: true,
    });
    expect(correction.message.content).toContainEqual({ type: "text", text: steer.payload.text });
    const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
    expect((await active(steer.id)).promptMessageId).toBe("change");
    expect((await active(first.id)).promptMessageId).toBe("first");
    expect((await active(queued.id)).promptMessageId).toBeUndefined();
    yield { ...success(first.id), user_message_uuids: ids };
  });
  expect(native.delivered.mock.calls.map((call) => call[2])).toEqual([first.id, steer.id]);
});

it.each(["kruit", "role-one"])("selects only consumed recruiter messages in %s", async (title) => {
  native.title = title;
  const state = new Map<string, unknown>();
  const first = { ...human, messageId: "first" };
  const second = { ...human, id: "steer", messageId: "second", payload: { text: "Seattle" } };
  await worker([first, second], async function* (_stop, next) {
    const ids = [await next(), await next()];
    yield textStart(first.id)[0];
    const sources = vi.mocked(createClaudeToolServer).mock.lastCall![5];
    const source = await sources();
    expect(source()?.messageId).toBe("first");
    expect(source("second")).toBeUndefined();
    if (title === "kruit") yield partial({ type: "message_start" }, { user_message_uuids: ids });
    else state.set("transcriptInputs", [{ id: JSON.stringify(["claude", "", second.id]) }]);
    const consumed = await sources();
    expect(consumed()).toBeUndefined();
    expect(consumed("first")?.messageId).toBe("first");
    expect(consumed("second")?.messageId).toBe("second");
    expect(consumed("foreign")).toBeUndefined();
    yield { ...success(first.id), user_message_uuids: ids };
  }, state);
});

it("expires tool signals on stop without cancelling the next turn", async () => {
  const stop = { id: "stop", kind: "stop", payload: { runId: human.id } };
  const rows: { id: string }[] = [human];
  await worker(rows, async function* (_stop, next) {
    expect(await next()).toBe(human.id);
    const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
    const first = await active();
    rows.push(stop);
    await vi.waitFor(() => expect(native.stopped).toHaveBeenCalled(), { timeout: 3000 });
    expect(first.signal.aborted).toBe(true);
    rows.push({ ...human, id: "second" });
    yield success(human.id);
    expect(await next()).toBe("second");
    expect((await active()).signal.aborted).toBe(false);
    yield success("second");
  });
});

it("does not initiate a candidate recheck when the SDK finishes an unrelated turn", async () => {
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (stop, next) {
    const id = await next();
    expect(await stop()).toEqual({});
    yield success(id);
  });
  expect(native.recheck).not.toHaveBeenCalled();
  expect(native.openRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ threadId: key.threadId }), {
    messageId: input.messageId,
  });
});

it("passes the source of a background result through to the unfinished work check", async () => {
  const input = { id: "result", kind: "followUp", trigger: "recruiting_checkin",
    payload: { internal: true, text: "Results saved", recruitingRequestId: "request" } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    expect(await stop()).toEqual({});
    yield success(id);
  });
  expect(native.openRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
    recruitingRequestId: "request",
  });
});

it("streams only the recruiter's top-level text before posting one settled SDK entry", async () => {
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield* textStart(id);
    yield textDelta("private", { parent_tool_use_id: "child" });
    yield textDelta("other", { session_id: "other" });
    yield partial({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private" } });
    yield partial({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "secret" } });
    yield textDelta("N");
    yield textDelta("ow ");
    yield textDelta("ready.");
    expect(native.stream.mock.calls).toEqual([[id, "Now "], [id, "ready."]]);
    expect(native.post).not.toHaveBeenCalled();
    yield partial({ type: "content_block_stop", index: 0 });
    yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: "Now ready." }] } };
    yield { ...success(id), result: "Now ready." };
  });
  expect(native.query.mock.lastCall![0].options.includePartialMessages).toBe(true);
  expect(native.post.mock.calls).toEqual([[input.id, "Now ready.", "public"]]);
});

it("keeps fragmented silence, unbound streams and working notes after tools off the projection", async () => {
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield* textStart("other");
    yield textDelta("foreign");
    yield* textStart(id);
    yield textDelta("  NO_");
    yield textDelta("RESPONSE NO");
    yield textDelta("_RESPONSE ");
    yield partial({ type: "content_block_start", index: 1, content_block: { type: "tool_use" } });
    yield textDelta("tool");
    yield { type: "assistant", uuid: "tool", message: { content: [{ type: "tool_use", name: "lookup" }] } };
    yield* textStart(id);
    yield textDelta("working notes");
    yield { ...success(id), result: "NO_RESPONSE" };
  });
  expect(native.stream).not.toHaveBeenCalled();
  expect(native.post).not.toHaveBeenCalled();
});

it.each([
  ["forwarded", { ...human, messageId: "forward", payload: { forwarded: true } }],
  ["private", { ...human, messageId: "internal", payload: { internal: true } }],
  ["mail", mail],
] as const)("never previews %s input", async (_label, input) => {
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield* textStart(id);
    yield textDelta("not public");
    yield { ...success(id), result: "NO_RESPONSE" };
  });
  expect(native.stream).not.toHaveBeenCalled();
});

it("drops a direct preview when a native peer takes over the turn", async () => {
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield* textStart(id);
    yield textDelta("Checking.");
    yield {
      type: "user", uuid: "delivery", message: { role: "user", content: "role request" },
      origin: { kind: "peer", from: "kruit", verifiedPeerPid: 17, body: "role request" },
    };
    yield textDelta("peer content");
    yield* textStart("delivery");
    yield textDelta("handoff");
  });
  expect(native.stream.mock.calls).toEqual([[input.id, "Checking."]]);
  expect(native.clear).toHaveBeenCalledWith(input.id);
});

it("rejects a mixed prompt batch and an unstamped continuation", async () => {
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    const [start, block] = textStart(id);
    yield { ...start, user_message_uuids: ["unverified", id] };
    yield block;
    yield textDelta("mixed");
    yield partial({ type: "message_start", message: { id: "next" } });
    yield block;
    yield textDelta("continuation");
    yield success(id);
  });
  expect(native.stream).not.toHaveBeenCalled();
});

it("discards a preview on steer and ignores late partials from the first request", async () => {
  const first = { ...human, messageId: "typed" };
  const second = { ...human, id: "steer", messageId: "newer" };
  await worker([first, second], async function* (_stop, next) {
    const id = await next();
    yield* textStart(id);
    yield textDelta("First");
    const steer = await next();
    expect(native.clear).toHaveBeenCalledWith(id);
    yield textDelta("stale");
    yield* textStart(steer);
    yield textDelta("Second");
    yield { ...success(steer), user_message_uuids: [id, steer], result: "Second" };
  });
  expect(native.stream.mock.calls).toEqual([[first.id, "First"], [first.id, "Second"]]);
  expect(native.post.mock.calls).toEqual([[first.id, "Second", "result"]]);
});

it("clears the preview on abort even if the SDK still yields a late answer", async () => {
  const abort = new AbortController();
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    yield* textStart(await next());
    yield textDelta("First");
    abort.abort();
    yield textDelta("late");
    yield { type: "assistant", uuid: "late", message: { content: [{ type: "text", text: "Late answer" }] } };
    yield success(input.id);
  }, new Map(), abort.signal);
  expect(native.stream.mock.calls).toEqual([[human.id, "First"]]);
  expect(native.clear).toHaveBeenCalledWith(human.id);
  expect(native.post).not.toHaveBeenCalled();
});

it.each([true, false])("reopens the idle Claude query when Tab consent changes from %s", async (allowed) => {
  const rows = [{ ...human, messageId: "typed" }];
  const state = new Map<string, unknown>([
    ["load", { replySuggestions: true, readAccountSpend: async () => null }],
    ["draftDb", { aiDataConsent: { findUnique: async () => allowed
      ? { version: AI_DISCLOSURE_VERSION, grantedAt: new Date(100) } : null } }],
  ]);
  const before = allowed;
  let queries = 0;
  await worker(rows, async function* (_stop, next, readInput) {
    if (++queries === 1) {
      const id = await next();
      allowed = !before;
      rows.push({ ...human, id: "second", messageId: "follow-up" });
      yield { ...success(id), total_cost_usd: 0.01 };
      expect((await readInput()).done).toBe(true);
      return;
    }
    expect(await next()).toBe("second");
    yield { ...success("second"), total_cost_usd: 0.01 };
  }, state);
  expect(native.query.mock.calls.map(([request]) => request.options.promptSuggestions))
    .toEqual([before, !before]);
  expect(native.capturedInput).toHaveBeenCalledTimes(2);
});

it.each([false, true])("attaches a consenting recruiter’s native suggestion to the published reply (Stop continuation %s)", async (continued) => {
  const append = vi.fn();
  const state = new Map<string, unknown>([
    ["load", { replySuggestions: true, readAccountSpend: async () => null }],
    ["projection", { events: { append } }],
    ["draftDb", {
      aiDataConsent: { findUnique: async () => ({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(100) }) },
      message: { findMany: async () => [
        { id: "reply", botId: "bot", role: "bot", runId: "human", piEntryId: "public", blocks: [{ kind: "text", text: "Three" }] },
        { id: "typed", role: "user", blocks: [{ kind: "text", text: "How many?" }] },
      ] },
    }],
  ]);
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (stop, next) {
    const id = await next();
    const hint = { type: "prompt_suggestion", session_id: "native", suggestion: "Show the top three" };
    yield hint;
    yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: "Three" }] } };
    if (continued) {
      native.openRequest.mockResolvedValueOnce("Two remaining.");
      await stop();
      yield { type: "assistant", uuid: "echo", message: { content: [{ type: "text", text: "Three" }] } };
    }
    yield { ...success(id), result: "Three", total_cost_usd: 0.01 };
    yield { ...hint, session_id: "unrelated" };
    yield hint;
    yield hint;
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
  }, state);
  expect(native.query.mock.lastCall![0].options.promptSuggestions).toBe(true);
  expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "thread.suggestion", runId: "human", payload: { messageId: "reply", text: "Show the top three" },
  }));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  native.title = "role-one";
  native.skills = [];
  native.currentSkills.mockReset();
});

it.each([
  ["the recruiter's own message", { ...human, messageId: "recruiter-message" }, true],
  ["the recruiter's own message in Kruit's main chat", { ...human, messageId: "kruit-message" }, true, "kruit"],
  ["a request Kruit forwarded", { ...human, messageId: "role-copy", payload: { text: "Hello", forwarded: true } }, false],
  ["a hand-off or notice", human, false],
])("on %s, shows what a recruiting turn writes as it works only then, and its answer once", async (_case, input, showsWork, title?: string) => {
  if (title) native.title = title;
  const update = "已找到 4 人，继续找剩下的 46 人。";
  const answer = "已核实 4 人，还差 46 人。";
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "interim", message: { content: [{ type: "text", text: update }] } };
    yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: answer }] } };
    yield { ...success(id), result: answer };
  });
  // The final answer is published under the SDK message that wrote it (one row per message).
  expect(native.post.mock.calls).toEqual([
    ...(showsWork ? [[input.id, update, "interim"]] : []),
    [input.id, answer, "public"],
  ]);
});

// Round CY 12-13: a hidden background reply dropped the final "50 found" the recruiter asked for.
// A background job's result is a turn like any other (Claude Code shows the reply to a task
// notification); the role stays quiet only with the silent reply.
for (const [reply, posted] of [["All 50 found.", true], ["NO_RESPONSE", false]] as const)
  it(`${posted ? "posts" : "posts nothing for"} a role turn a background job started that replies ${reply}`, async () => {
    const notice = {
      id: "notice",
      kind: "followUp",
      trigger: "recruiting_research",
      payload: { internal: true, wakeKey: "recruiting-request:role:req:turn-ended:3", text: "Search done" },
    };
    await worker([notice], async function* (_stop, next) {
      const id = await next();
      yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: reply }] } };
      yield { ...success(id), result: reply };
    });
    if (posted) expect(native.post).toHaveBeenCalled();
    else {
      expect(native.post).not.toHaveBeenCalled();
      // Round BF: without a reply its tool steps stood alone as an empty-looking message.
      expect(native.dropSteps).toHaveBeenCalled();
    }
  });

// Round DC 12-13: the role answered a forwarded "向候选人确认" with a draft and two questions, the
// open request's Stop hook kept the turn going, and its final NO_RESPONSE erased the draft.
it("posts the answer a role wrote before its Stop hook continued the turn", async () => {
  native.openRequest.mockResolvedValueOnce("The recruiter authorized sourcing on request req and it is not complete.");
  const draft = "确认邮件草稿如下……你确认收件人和内容后我再发确认卡。";
  const input = { ...human, messageId: "role-copy", payload: { text: "向候选人确认", forwarded: true } };
  let blocked: Record<string, unknown> = {};
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "draft", message: { content: [{ type: "text", text: draft }] } };
    blocked = await stop();
    yield { type: "assistant", uuid: "silent", message: { content: [{ type: "text", text: "NO_RESPONSE" }] } };
    yield { ...success(id), result: "NO_RESPONSE" };
  });
  expect(blocked).toMatchObject({ decision: "block" });
  expect(native.post.mock.calls).toEqual([[input.id, draft, "draft"]]);
});

// set-zh 12-20: a note written after a tool result ("Verify.") went out at the Stop hook as the
// turn's answer, beside the final reply the role had just given.
it("posts the final reply, not a working note, when the Stop hook continues the turn", async () => {
  native.openRequest.mockResolvedValueOnce("The recruiter authorized sourcing on request req and it is not complete.");
  const reply = { message: "Mia 和 Leo 已经设成暂缓。", choices: [] };
  const input = { ...human, messageId: "hold", payload: { text: "Mia 和 Leo 先 hold" } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "open", message: { id: "r0", content: [{ type: "text", text: "好的，我先标记。" }, { type: "tool_use", id: "t0", name: "recruiting_candidates", input: {} }] } };
    yield { type: "assistant", uuid: "note", message: { id: "r1", content: [{ type: "text", text: "Verify." }] } };
    yield { type: "assistant", uuid: "call", message: { id: "r1", content: [{ type: "text", text: reply.message }] } };
    await stop();
    yield { type: "assistant", uuid: "silent", message: { content: [{ type: "text", text: "NO_RESPONSE" }] } };
    yield { ...success(id), result: "NO_RESPONSE" };
  });
  const posted = native.post.mock.calls.map((call) => call[1]);
  expect(posted).not.toContain("Verify.");
  expect(posted).toContain(reply.message);
});

it("keeps a provisional search summary private when the continuation updates the count", async () => {
  native.openRequest.mockResolvedValueOnce("Two remaining.");
  const input = { ...human, messageId: "typed", payload: { text: "Find ten people" } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "open", message: { content: [
      { type: "text", text: "I'll check the current results." },
      { type: "tool_use", id: "t1", name: "recruiting_candidates", input: {} },
    ] } };
    yield* textStart(id);
    yield textDelta("Found eight. Two remaining.");
    yield { type: "assistant", uuid: "interim", message: { content: [{ type: "text", text: "Found eight. Two remaining." }] } };
    expect(await stop()).toMatchObject({ decision: "block" });
    expect(native.post.mock.calls.map((call) => call[2])).toEqual(["open"]);
    yield { type: "assistant", uuid: "settled", message: { content: [{ type: "text", text: "All ten found." }] } };
    yield { ...success(id), result: "All ten found." };
  });
  expect(native.stream).not.toHaveBeenCalled();
  expect(native.post.mock.calls.map((call) => call[2])).toEqual(["open", "settled"]);
});

// A Stop continuation that starts background work reaches an idle result first; the draft
// waits for the true terminal result and is not repeated there.
it.each([
  ["a silent terminal result", "NO_RESPONSE", [["role-copy", "draft"]]],
  ["a real replacement", "All ten found.", [["role-copy", "settled"]]],
] as const)("keeps the stopped draft through background work until %s", async (_case, final, posts) => {
  native.openRequest.mockResolvedValueOnce("Two remaining.");
  const input = { ...human, id: "role-copy", messageId: "role-copy", payload: { text: "向候选人确认", forwarded: true } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "draft", message: { content: [{ type: "text", text: "Found eight. Draft below." }] } };
    expect(await stop()).toMatchObject({ decision: "block" });
    yield { type: "assistant", uuid: "bg", message: { content: [{ type: "tool_use", id: "t1", name: "recruiting_candidates", input: {} }] } };
    expect(await stop({ stop_hook_active: true, background_tasks: [{ id: "b" }] })).toEqual({});
    yield { ...success(id), result: "NO_RESPONSE", uuid: "idle" };
    expect(native.post).not.toHaveBeenCalled();
    yield { type: "assistant", uuid: "settled", message: { content: [{ type: "text", text: final }] } };
    expect(await stop({ stop_hook_active: true })).toEqual({});
    yield { ...success(id), result: final, uuid: "terminal" };
  });
  expect(native.post.mock.calls.map((call) => [call[0], call[2]])).toEqual(posts);
});

it("posts a reply shown before a backgrounded continuation once when the terminal result repeats it", async () => {
  native.openRequest.mockResolvedValueOnce("Two remaining.");
  const reply = "Searching for two more.";
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "first", message: { content: [{ type: "text", text: reply }] } };
    expect(await stop()).toMatchObject({ decision: "block" });
    yield { type: "assistant", uuid: "bg", message: { content: [{ type: "tool_use", id: "t1", name: "recruiting_candidates", input: {} }] } };
    expect(await stop({ stop_hook_active: true, background_tasks: [{ id: "b" }] })).toEqual({});
    yield { ...success(id), result: "NO_RESPONSE", uuid: "idle" };
    expect(await stop({ stop_hook_active: true })).toEqual({});
    yield { ...success(id), result: reply, uuid: "terminal" };
  });
  expect(native.post.mock.calls.filter((call) => call[1] === reply)).toHaveLength(1);
});

it.each([true, false])("keeps a stopped draft unless the silent continuation consumed the steer (consumed=%s)", async (consumed) => {
  native.openRequest.mockResolvedValueOnce("Two remaining.");
  const input = { ...human, id: "role-copy", messageId: "role-copy", payload: { text: "向候选人确认", forwarded: true } };
  const steer = { ...human, id: "steer", messageId: "second", payload: { text: "Stop, use another template" } };
  await worker([input, steer], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", session_id: "native", user_message_uuids: [id], uuid: "draft", message: { content: [{ type: "text", text: "Draft." }] } };
    expect(await stop()).toMatchObject({ decision: "block" });
    const second = await next();
    yield { type: "assistant", uuid: "silent", message: { content: [{ type: "text", text: "NO_RESPONSE" }] } };
    yield { ...success(id), result: "NO_RESPONSE", user_message_uuids: consumed ? [id, second] : [id] };
    if (!consumed) yield success(second);
  });
  expect(native.post.mock.calls.map((call) => call[1])).toEqual(consumed ? [] : ["Draft.", "Done"]);
});

// open-zh 12-20: the continuation wrote no new reply, so the result carried the same
// reply, and the recruiter saw it twice.
it("posts a reply given before a Stop-hook continuation once, when the result repeats it", async () => {
  native.openRequest.mockResolvedValueOnce("The recruiter authorized sourcing on request req and it is not complete.");
  const reply = { message: "只凭姓名没法确定，请给我邮箱。", choices: [] };
  const input = { ...human, messageId: "add", payload: { text: "把这四个人加进去" } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "call", message: { id: "r1", content: [{ type: "text", text: reply.message }] } };
    await stop();
    yield { ...success(id), result: reply.message };
  });
  expect(native.post.mock.calls.filter((call) => call[1] === reply.message)).toHaveLength(1);
});

// The SDK may echo the closing text in a new assistant message before returning the result.
// A projection is persisted once per message UUID, including across reconnects.
it.each([
  ["an echo", "Searching for two more.", false, ["first"]],
  ["a prefetched request", "Searching for two more.", "prefetched", ["first", "later"]],
  ["changed progress", "One more found.", false, ["first", "next"]],
  ["the same answer to a new steer", "Searching for two more.", "typed", ["first", "next"]],
  ["the same answer to a forwarded steer", "Searching for two more.", "forwarded", ["first", "next"]],
] as const)("projects %s during a Stop continuation", async (_case, text, steer, entries) => {
  native.openRequest.mockResolvedValueOnce("Two remaining.");
  const input = { ...human, messageId: "typed" };
  const followUp = {
    ...human, id: "steer", messageId: "second",
    payload: { text: "Any update?", forwarded: steer === "forwarded" },
  };
  await worker(steer ? [input, followUp] : [input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "first", message: { id: "r1", content: [{ type: "text", text: "Searching for two more." }] } };
    yield { type: "user", message: { content: [] } };
    expect(await stop()).toMatchObject({ decision: "block" });
    const second = steer ? await next() : undefined;
    const consumed = second && steer !== "prefetched" ? [id, second] : [id];
    yield { type: "assistant", session_id: "native", user_message_uuids: consumed, uuid: "next", message: { id: "r2", content: [{ type: "text", text }] } };
    await stop({ stop_hook_active: true });
    yield { ...success(id), result: text, user_message_uuids: consumed };
    if (second && steer === "prefetched") yield { ...success(second), uuid: "later" };
  });
  expect([...new Set(native.post.mock.calls.map((call) => call[2]))]).toEqual(entries);
});

// Stage 12-13 (prod test, fresh account): on a message the recruiter typed in the role, the draft
// was shown as the role wrote it, the Stop hook continued the turn, and its silent reply was
// posted as a chat message reading "NO_RESPONSE".
it("shows nothing for the silent reply on a turn the recruiter typed in the role", async () => {
  native.openRequest.mockResolvedValueOnce("The recruiter authorized sourcing on request req and it is not complete.");
  const draft = "Here is the first email to Sam.";
  const input = { ...human, messageId: "typed", payload: { text: "Write Sam a short first email" } };
  await worker([input], async function* (stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "draft", message: { content: [{ type: "text", text: draft }] } };
    await stop();
    yield { type: "assistant", uuid: "silent", message: { content: [{ type: "text", text: "NO_RESPONSE" }] } };
    yield { ...success(id), result: "NO_RESPONSE" };
  });
  expect(native.post.mock.calls.map((call) => call[1])).toContain(draft);
  expect(native.post.mock.calls.map((call) => call[1])).not.toContain("NO_RESPONSE");
});

it("leaves the response language to the model and posts its text verbatim", async () => {
  const input = { ...human, messageId: "typed", payload: { text: "这个人呢？" } };
  const text = "Here’s the update on 杨.";
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "answer", message: { id: "r1", content: [{ type: "text", text }] } };
    yield { ...success(id), result: text };
  });
  expect(native.query.mock.lastCall![0].options.settings?.language).toBeUndefined();
  expect(native.applyFlagSettings).not.toHaveBeenCalledWith(expect.objectContaining({ language: expect.anything() }));
  expect(native.post.mock.calls.map((call) => call[1])).toEqual([text]);
});

it("uses the SDK preset and accepts an ordinary reply without a question or output tool", async () => {
  const input = { ...human, messageId: "typed", payload: { text: "What do you call my team?" } };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "answer", message: { id: "r1", content: [{ type: "text", text: "Aurora" }] } };
    yield { ...success(id), result: "Aurora" };
  });
  const options = native.query.mock.lastCall![0].options;
  expect(options.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code", append: expect.any(String) });
  expect(options.systemPrompt.append).not.toContain("call get_message");
  expect(options.outputFormat).toBeUndefined();
  expect(native.post.mock.calls.map((call) => call[1])).toContain("Aurora");
});

it("keeps the agent's notes after a tool result out of the chat, showing its opening line and answer", async () => {
  // Stage 12-18: after a tool error the role posted "Try adding as a lead directly." in a Chinese chat.
  const input = { ...human, messageId: "typed", payload: { text: "给 Riley 发邮件" } };
  const reply = { message: "Riley 的邮件已经准备好，请在卡片上确认。", choices: [] };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "open", message: { id: "r1", content: [{ type: "text", text: "我来给 Riley 准备邮件。" }, { type: "tool_use", id: "t1", name: "ensure_role_campaign", input: {} }] } };
    yield { type: "assistant", uuid: "note", message: { id: "r2", content: [{ type: "text", text: "Try adding as a lead directly." }, { type: "tool_use", id: "t2", name: "add_shortlist_leads", input: {} }] } };
    yield { type: "assistant", uuid: "call", message: { id: "r3", content: [{ type: "text", text: reply.message }] } };
    yield { ...success(id), result: reply.message };
  });
  const posted = native.post.mock.calls.map((call) => call[1]);
  expect(posted).toContain("我来给 Riley 准备邮件。");
  expect(posted).toContain(reply.message);
  expect(posted).not.toContain("Try adding as a lead directly.");
});

it("points Kruit to role discovery when there is no recipient for the handoff", async () => {
  native.title = "kruit";
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const send = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    const result = await send.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "native", tool_name: "SendMessage",
      tool_use_id: "missing", tool_input: { to: "Outreach", message: "Review the draft." },
    });
    expect(result.hookSpecificOutput).toMatchObject({
      permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("recruiting_candidates"),
    });
    expect(native.sourceFor).not.toHaveBeenCalled();
    yield success(id);
  });
});

it.each([false, true])("reports a repeat SendMessage without sending again (material changed: %s)", async (changed) => {
  native.title = "kruit";
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    const peer = await vi.mocked(openClaudePeer).mock.results.at(-1)!.value;
    peer.prepareSend = async () => true;
    peer.deliverRecruiterMessage = async () => {
      if (changed) throw new RoleMaterialConflict();
      return { inputId: "opening", submitted: false };
    };
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const send = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    const result = await send.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "native", tool_name: "SendMessage",
      tool_use_id: "follow-up", tool_input: { to: "role-one", message: "Use the revised draft." },
    });
    expect(result.hookSpecificOutput).toMatchObject({
      permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(changed ? "material was not sent" : "note was not sent"),
    });
    yield success(id);
  });
});

it("preserves a delegated template in the final final reply across separate responses", async () => {
  native.title = "kruit";
  const input = { ...human, messageId: "typed", payload: { text: "帮我写一封面试后跟进邮件的模板" } };
  const template = "主题：面试后跟进\n\n您好，[候选人姓名]：\n\n感谢您参加[岗位名称]的面试。我们会在[日期]前告知后续安排。如有问题，欢迎回复。\n\n祝好，\n[招聘顾问姓名]";
  const reply = { message: template, choices: [] };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "delegate", message: { id: "r0", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { subagent_type: "outreach", prompt: input.payload.text } }] } };
    yield { type: "assistant", parent_tool_use_id: "agent", uuid: "private", message: { id: "sub", content: [{ type: "text", text: template }] } };
    yield { type: "assistant", uuid: "summary", message: { id: "r1", content: [{ type: "text", text: "模板已写好，尚未发送。" }] } };
    yield { type: "assistant", uuid: "call", message: { id: "r2", content: [{ type: "text", text: reply.message }] } };
    yield { ...success(id), result: reply.message };
    yield { type: "system", subtype: "session_state_changed", state: "idle" };
  });
  const posted = native.post.mock.calls.map((call) => call[1]);
  expect(native.finish.mock.calls.map((call) => call[1])).toEqual([undefined]);
  expect(posted).not.toContain("模板已写好，尚未发送。");
  expect(native.post.mock.calls).toContainEqual([input.id, template, "call"]);
  expect(posted.filter((text) => text === template)).toHaveLength(1);
  expect(posted.join("\n")).not.toContain("outreach");
  expect(native.dispatch).not.toHaveBeenCalled();
});

it("keeps the recruiter's run when a background task finishes during admission", async () => {
  let entered!: () => void;
  let resume!: () => void;
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  const release = new Promise<void>((resolve) => { resume = resolve; });
  const run = {
    async findUnique({ where }: { where: { id: string } }) {
      if (where.id === "second") {
        entered();
        await release;
      }
      return null;
    },
  };
  const rows = [human];
  await worker(rows, async function* (_stop, next) {
    const first = await next();
    rows.push({ ...human, id: "second" });
    yield success(first);
    await reading;
    setImmediate(resume);
    yield { type: "system", subtype: "task_notification", task_id: "background", status: "completed" };
    yield success(await next());
  }, new Map([["draftDb", { run }]]));
  expect(native.opened.mock.calls.map(([id]) => id)).toEqual([human.id, "second"]);
  expect(native.finish.mock.calls.map(([id]) => id)).toEqual([human.id, "second"]);
});

it.each(["Done", "NO_RESPONSE"])("settles a peer report and respects the SDK reply %s", async (result) => {
  native.title = "kruit";
  const rows: { id: string }[] = [human];
  await worker(rows, async function* (_stop, next) {
    yield success(await next());
    const peer = { id: "role-receipt", sender: "role-a", prompt: "entry", promptId: "hook" };
    const report = {
      id: "peer-input", kind: "followUp", trigger: "bot_message",
      payload: { internal: true, text: "Results are ready.", nativePeer: peer },
    };
    rows.push(report);
    const before = native.query.mock.lastCall![0].options.hooks.PreToolUse[0].hooks[0];
    const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
    const call = (prompt_id: string | undefined, session_id = "native") => before({
      hook_event_name: "PreToolUse", session_id, prompt_id,
      tool_name: "mcp__recruiting__recruiting_candidates", tool_use_id: "read",
    });
    await call("entry");
    await call(undefined);
    await call("hook", "another-session");
    await expect(active()).rejects.toThrow("no authenticated conversation");
    // The first hook read just before the receipt committed. Parallel waiters
    // must claim the new entry only once, even while its run is being created.
    native.pending.mockResolvedValueOnce([]);
    await Promise.all([call("hook"), call("hook"), call("hook")]);
    expect((await active()).id).toBe("entry");
    expect(native.opened.mock.calls.map(([id]) => id)).toEqual([human.id, "entry"]);
    yield { type: "assistant", uuid: "peer-answer", message: { content: [{ type: "text", text: result }] } };
    yield { ...success("entry"), result, origin: { kind: "peer", msg_id: peer.id } };
  });
  expect(native.finish.mock.calls.map(([id]) => id)).toEqual([human.id, "entry"]);
  expect(native.delivered.mock.calls.map((call) => call[2])).toEqual([human.id, "peer-input"]);
  expect(native.post.mock.calls.filter(([id]) => id === "entry")).toEqual(
    result === "NO_RESPONSE" ? [] : [["entry", result, "peer-answer"]],
  );
  expect(native.bind).toHaveBeenCalledTimes(result === "NO_RESPONSE" ? 0 : 1);
});

// The CLI journals a peer folded into an active Kruit turn as a queued command and echoes no
// live user frame. Only the answer whose own parent chain holds that receipt can settle it.
it.each([
  ["binds", ["queued"]],
  ["leaves unconsumed", []],
] as const)("%s a journaled peer receipt by the Kruit answer's parent chain", async (_case, folded) => {
  native.title = "kruit";
  native.folded.mockResolvedValueOnce([...folded]);
  const rows: { id: string }[] = [{ ...human, messageId: "typed" } as typeof human];
  const peer = {
    id: "peer-input", kind: "followUp", trigger: "bot_message",
    payload: { internal: true, text: "Private role result", nativePeer: { id: "msg", sender: "role-a", prompt: "queued" } },
  };
  await worker(rows, async function* (_stop, next) {
    const id = await next();
    rows.push(peer);
    yield { type: "assistant", uuid: "answer", message: { content: [{ type: "text", text: "Parent received." }] } };
    yield { ...success(id), result: "Parent received." };
  });
  expect(native.folded).toHaveBeenCalledWith(expect.anything(), "session", "answer", [human.id], ["queued"]);
  const delivered = native.delivered.mock.calls.map((call) => call[2]);
  if (folded.length) {
    expect(native.bind).toHaveBeenCalledExactlyOnceWith({
      where: { sessionId: "session", id: { in: [peer.id] }, deliveredAt: null },
      data: { piEntryId: "answer", operationId: human.id },
    });
    expect(delivered).toContain(peer.id);
  } else {
    expect(native.bind).not.toHaveBeenCalled();
    expect(delivered).not.toContain(peer.id);
  }
  expect(new Set(native.post.mock.calls.map((call) => JSON.stringify(call)))).toEqual(
    new Set([JSON.stringify([human.id, "Parent received.", "answer"])]),
  );
  expect(JSON.stringify(native.post.mock.calls)).not.toContain("Private role result");
});

it("reuses the streamed template identity when the final answer repeats it", async () => {
  native.title = "kruit";
  const input = { ...human, messageId: "typed" };
  const reply = { message: "主题：面试后跟进\n\n您好，感谢参加面试。\n祝好", choices: [] };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    yield { type: "assistant", uuid: "streamed", message: { id: "r1", content: [{ type: "text", text: reply.message }] } };
    yield { ...success(id), result: reply.message };
  });
  expect(native.post.mock.calls).toEqual([[input.id, reply.message, "streamed"]]);
});

it("starts a new run for an input whose earlier run already ended", async () => {
  // Stage round O 12-09: a worker failed mid-turn, its input stayed pending, and the next worker
  // reopened the failed run under the input's id; every later write was refused.
  const state = new Map<string, unknown>([["runRows", { [human.id]: { status: "failed" } }]]);
  await worker(
    [human],
    async function* (_stop, next) {
      const id = await next();
      yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: "On it." }] } };
      yield { ...success(id), result: "On it." };
    },
    state,
  );
  const [runId] = native.post.mock.calls[0]!;
  expect(runId).not.toBe(human.id);
  expect(native.finish.mock.calls[0]?.[0]).toBe(runId);
});

it("binds a message an earlier worker handed to Claude Code to its re-run, not a re-sent copy", async () => {
  // Stage 12-11: a preempted worker had handed the message over mid-turn; the next worker sent it
  // again under the same uuid, Claude Code dropped the copy, and the role never answered.
  const state = new Map<string, unknown>([
    ["transcriptInputs", [{ id: JSON.stringify(["claude", "", human.id]) }]],
  ]);
  await worker(
    [human],
    async function* () {
      yield { type: "system", subtype: "init", mcp_servers: [], tools: [] };
      yield { type: "assistant", uuid: "public", user_message_uuid: human.id, message: { content: [{ type: "text", text: "Picked up again." }] } };
      yield { ...success(human.id), result: "Picked up again." };
    },
    state,
  );
  expect(native.query.mock.lastCall![0].options.env).toMatchObject({ CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1" });
  expect(native.capturedInput).not.toHaveBeenCalled();
  expect(native.post.mock.calls).toEqual([[human.id, "Picked up again.", "public"]]);
  expect(native.delivered).toHaveBeenCalledWith(expect.anything(), expect.anything(), human.id, expect.anything());
});

it("sends a message whose turn a restart cut before it answered to Claude Code again", async () => {
  // Stage 12-12 solo play: a deploy cut the role's turn after one tool call, Claude Code started
  // no re-run, and the recruiter's question was settled unanswered after 30 s.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const state = new Map<string, unknown>([
      ["transcriptInputs", [{ id: JSON.stringify(["claude", "", human.id]) }]],
    ]);
    await worker(
      [human],
      async function* (_stop, next) {
        await vi.advanceTimersByTimeAsync(30_000);
        const uuid = await next();
        yield { type: "system", subtype: "init", mcp_servers: [], tools: [] };
        yield { type: "assistant", uuid: "public", message: { content: [{ type: "text", text: "72 people so far." }] } };
        yield { ...success(uuid), result: "72 people so far." };
      },
      state,
    );
    const resent = native.capturedInput.mock.calls[0]?.[0];
    expect(resent.uuid).not.toBe(human.id);
    expect(JSON.stringify(resent.message.content)).toContain(human.payload.text);
    expect(native.post.mock.calls).toEqual([[human.id, "72 people so far.", "public"]]);
    expect(native.finish.mock.calls[0]?.[1]).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("settles the interrupted message when a folded message takes over the re-run's echo", async () => {
  // Big-AY pause play 12-11: the recruiter's stop was folded into the re-run and its result
  // named only the stop; the interrupted notice stayed open and the next run waited forever.
  const state = new Map<string, unknown>([
    ["transcriptInputs", [{ id: JSON.stringify(["claude", "", human.id]) }]],
  ]);
  await worker(
    [human],
    async function* () {
      yield { type: "system", subtype: "init", mcp_servers: [], tools: [] };
      yield { ...success("folded-stop"), resume_reason: "container_recreated" };
    },
    state,
  );
  expect(native.delivered).toHaveBeenCalledWith(expect.anything(), expect.anything(), human.id, expect.anything());
});

it("keeps a plain send cancellation on the answered card and replies to the next user request", async () => {
  const cancel = { id: "cancel", kind: "cardAnswer", trigger: "user",
    payload: { effectId: "mail", toolCallId: "send", approved: false, cancellationShownOnCard: true } };
  const nextRequest = { ...human, messageId: "explicit-question" };
  const rows: { id: string }[] = [cancel];
  await worker(rows, async function* (_stop, next) {
    const first = await next();
    rows.push(nextRequest);
    yield { ...success(first), result: "Should I revise the cancelled message?" };
    const second = await next();
    yield { ...success(second), result: "Your requested inbox update." };
  });
  expect(native.post.mock.calls.map((call) => call[1])).toEqual(["Your requested inbox update."]);
  expect(native.dispatch).not.toHaveBeenCalled();
});

it("publishes the requested answer when a human question reached the same cancelled-card turn", async () => {
  const cancel = { id: "cancel", kind: "cardAnswer", trigger: "user",
    payload: { effectId: "mail", toolCallId: "send", approved: false, cancellationShownOnCard: true } };
  const other = { ...human, messageId: "pending-work-question" };
  await worker([cancel, other], async function* (_stop, next) {
    const card = await next(), question = await next();
    yield { ...success(card), user_message_uuids: [card, question], result: "The interview is tomorrow." };
  });
  expect(native.post.mock.calls.map((call) => call[1])).toEqual(["The interview is tomorrow."]);
});

it("returns each successful candidate subset from this role and run on its native message", async () => {
  const rows = [human];
  const nextHuman = { ...human, id: "next-human" };
  const first = {
    operation: "subset",
    roleId: "one",
    roleRevisionId: "rev",
    round: 2,
    criterion: "direct delivery experience",
    populationCount: 2,
    members: [{ candidateKey: "a", name: "Aya" }],
    otherReviewed: [{ candidateKey: "b", name: "Bea" }],
    count: 1,
    unresolvedKeys: [],
    complete: true,
  };
  const second = {
    ...first,
    criterion: "speaking experience",
    members: [],
    otherReviewed: first.members,
    count: null,
    unresolvedKeys: ["b"],
    complete: false,
  };
  const output = (details: unknown) => ({
    content: [{ type: "text" as const, text: "A model summary of unrelated amounts and counts." }],
    details,
  });
  const reports: string[] = [];
  await worker(rows, async function* (_stop, next) {
    expect(await next()).toBe(human.id);
    const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
    const oldRun = await active();
    await oldRun.ended("recruiting_candidates", "a", output(first), false);
    await oldRun.ended("recruiting_candidates", "b", output(second), false);
    await oldRun.ended("recruiting_candidates", "c", output({ ...first, roleId: "other" }), false);
    await oldRun.ended("recruiting_candidates", "d", output(first), true);
    await oldRun.ended("another_tool", "e", output(first), false);
    const config = native.query.mock.lastCall![0].options;
    const send = config.hooks.PreToolUse.find(
      (rule: { matcher?: string }) => rule.matcher === "SendMessage",
    ).hooks[0];
    const report = async (id: string) => {
      const result = await send({
        hook_event_name: "PreToolUse",
        session_id: "native",
        tool_name: "SendMessage",
        tool_use_id: id,
        tool_input: { to: "kruit", message: "Role update." },
      });
      expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
      reports.push(result.hookSpecificOutput.updatedInput.message);
    };
    await report("first-report");
    rows.push(nextHuman);
    yield success(human.id);
    expect(await next()).toBe(nextHuman.id);
    await oldRun.ended("recruiting_candidates", "late", output(first), false);
    await report("later-report");
    yield success(nextHuman.id);
  });
  expect(JSON.parse(reports[0]!.split("\n").at(-1)!)).toEqual([first, second]);
  expect(reports[1]).toBe("Role update.");
});

it("asks for the unresolved earlier original at native Stop and accepts its recorded disposition", async () => {
  native.unresolved.mockResolvedValue({ missing: ["earlier"], pendingClarification: false });
  await worker([mail], async function* (stop, next) {
    expect(await next()).toBe(mail.id);
    expect(await stop({ agent_id: "specialist" })).toEqual({});
    expect(await stop({ background_tasks: [{ id: "child" }] })).toEqual({});
    const block = await stop();
    expect(block.decision).toBe("block");
    expect(block.reason).toContain("earlier");
    expect(await stop({ stop_hook_active: true })).toEqual({});
    native.unresolved.mockResolvedValue({ missing: [], pendingClarification: false });
    yield success(mail.id);
  });
  expect(native.finish.mock.calls[0]?.[1]).toBeUndefined();
  expect(native.unresolved).toHaveBeenCalledWith(expect.anything(), key, mail.id);
});

it("shows one complete recruiter answer when mail filing interrupts an unpublished review", async () => {
  const original = "From: candidate@example.test — Could you share the role terms?";
  native.unresolved.mockResolvedValue({ missing: ["original"], pendingClarification: false });
  await worker([mail], async function* (stop, next) {
    const id = await next();
    yield {
      type: "assistant", uuid: "unpublished", user_message_uuid: id,
      message: { content: [{ type: "text", text: "Private working copy: " + original }] },
    };
    const blocked = await stop();
    expect(blocked.reason).toContain('["original"]');
    expect(native.post).not.toHaveBeenCalled();
    native.unresolved.mockResolvedValue({ missing: [], pendingClarification: false });
    yield {
      type: "assistant", uuid: "visible", user_message_uuid: id,
      message: { content: [{ type: "text", text: original }] },
    };
    yield { ...success(id), result: original };
  });
  expect(native.post.mock.calls).toEqual([[mail.id, original, "visible"]]);
});

it("publishes the complete SDK reply under its own ID when the original also has a shorter filing note", async () => {
  const update = "Mia asked about visa support.";
  const reply = [update, "Draft for Mia:", "Long original paragraph. ".repeat(45), "Final line: we can support the transfer."].join("\n\n");
  expect(reply.length).toBeGreaterThan(700);
  native.unresolved.mockResolvedValue({
    missing: [],
    pendingClarification: false,
    candidateUpdate: update,
  });
  await worker([mail], async function* (_stop, next) {
    const id = await next();
    yield { ...success(id), result: reply };
  });
  expect(native.post.mock.calls).toEqual([[mail.id, reply, "result"]]);
});

it("still delivers a successful result that bypassed Stop, keeping the consumed input's native receipt", async () => {
  native.unresolved.mockResolvedValue({
    missing: ["current", "earlier"],
    pendingClarification: false,
  });
  await worker([mail], async function* (_stop, next) {
    const id = await next();
    yield {
      type: "assistant",
      uuid: "answer",
      message: { content: [{ type: "text", text: "Everything is filed." }] },
    };
    expect(native.post).not.toHaveBeenCalled();
    yield success(id);
  });
  // A missing filing is a fact for the role, never a reason to drop its answer (standard 12).
  expect(native.post).toHaveBeenCalledTimes(1);
  expect(native.finish.mock.calls[0]?.[1]).toBeUndefined();
  expect(native.delivered).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    mail.id,
    expect.objectContaining({ operationId: mail.id }),
  );
});

it.each([
  ["role-one", human],
  ["kruit", mail],
] as const)("leaves unrelated %s inputs alone", async (title, input) => {
  native.title = title;
  await worker([input], async function* (stop, next) {
    const id = await next();
    expect(await stop()).toEqual({});
    yield success(id);
  });
  expect(native.unresolved).not.toHaveBeenCalled();
  expect(native.finish.mock.calls[0]?.[1]).toBeUndefined();
});

it("stops a replayed card without deferring it again or consuming an independent wake", async () => {
  const card = { id: "parked", name: "mcp__recruiting__ask_user", runId: "original" };
  const stop = { id: "stop", kind: "stop", payload: { runId: card.runId } };
  const state = new Map<string, unknown>([["deferred", card]]);
  await worker([mail, stop], async function* () {
    const { options } = native.query.mock.lastCall![0];
    const replay = await options.hooks.PreToolUse[0].hooks[0]({
      hook_event_name: "PreToolUse",
      session_id: "native",
      tool_name: card.name,
      tool_use_id: card.id,
    });
    expect(replay.hookSpecificOutput.permissionDecision).toBe("ask");
    const permission = options.canUseTool(card.name, {}, {
      toolUseID: card.id,
      signal: new AbortController().signal,
    });
    await expect(permission).rejects.toThrow();
    yield { type: "system", subtype: "init", tools: [] };
  }, state);
  expect(native.prepareTool).not.toHaveBeenCalled();
  expect(native.stopped).toHaveBeenCalledWith(expect.anything(), key, card.runId);
  expect(native.delivered.mock.calls.map((call) => call[2])).toEqual([stop.id]);
  expect(state.has("deferred")).toBe(false);
});

it("retains the original across a native card, worker restart, and repeated deferral", async () => {
  const state = new Map<string, unknown>();
  native.unresolved.mockResolvedValue({ missing: ["earlier"], pendingClarification: false });
  const defer = (id: string) => ({
    ...success(id),
    deferred_tool_use: { id: "ask", name: "mcp__recruiting__ask_user" },
  });
  await worker(
    [mail],
    async function* (_stop, next) {
      const id = await next();
      yield {
        type: "assistant",
        uuid: "premature",
        message: { content: [{ type: "text", text: "Filed" }] },
      };
      yield defer(id);
    },
    state,
  );
  expect(native.post).not.toHaveBeenCalled();
  expect(state.get("deferred")).toHaveProperty("mailInputId", mail.id);
  expect(native.unresolved).not.toHaveBeenCalled();
  const answer = {
    id: "first-answer",
    kind: "cardAnswer",
    trigger: "user",
    payload: { toolCallId: "ask" },
  };
  await worker(
    [answer],
    async function* () {
      yield defer(answer.id);
    },
    state,
  );
  expect(state.get("deferred")).toHaveProperty("mailInputId", mail.id);
  const finalAnswer = { ...answer, id: "second-answer" };
  native.beforeFinish.mockImplementationOnce(() => {
    expect(state.get("deferred")).toHaveProperty("mailInputId", mail.id);
  });
  await worker(
    [finalAnswer],
    async function* (stop) {
      expect(await stop()).toHaveProperty("decision", "block");
      yield success(finalAnswer.id);
    },
    state,
  );
  expect(native.finish.mock.calls.at(-1)?.[1]).toBeUndefined();
  expect(state.has("deferred")).toBe(false);
});

it("replaces a title-only SDK session after a crash and resumes its first saved turn", async () => {
  const state = new Map<string, unknown>([["nativeSessionId", "abandoned"]]);
  const turn = (id: string) =>
    worker([{ ...human, id }], async function* (_stop, next) {
      yield success(await next());
    }, state);
  await turn("first");
  const opened = vi.mocked(openClaudePeer).mock.lastCall![0];
  expect(opened.nativeSessionId).toBeTruthy();
  expect(opened.nativeSessionId).not.toBe("abandoned");
  expect(state.get("nativeSessionId")).toBe(native.query.mock.lastCall![0].options.sessionId);
  state.set("transcript", true);
  await turn("next");
  expect(vi.mocked(openClaudePeer).mock.lastCall![0].nativeSessionId).toBe("native");
  expect(native.query.mock.lastCall![0].options.resume).toBe("native");
});

it("retains the native session of a pending approval before its transcript arrives", async () => {
  const approval = { id: "call", runId: "original", effectId: "pending" };
  const state = new Map<string, unknown>([["nativeSessionId", "native"], ["deferred", approval]]);
  await worker([mail], async function* () {
    yield { type: "system", subtype: "init", tools: [] };
  }, state);
  expect(vi.mocked(openClaudePeer).mock.lastCall![0].nativeSessionId).toBe("native");
  expect(state.get("deferred")).toEqual(approval);
});

// Stage 12-13: roles opened before a release kept the old rules, because the SDK records a
// session's system prompt on its first request and reuses it until compaction.
it("gives a resumed session changed instructions once, in its next message", async () => {
  const changed = (call: unknown[] | undefined) =>
    JSON.stringify(call?.[0]).includes("instructions changed after its system prompt was recorded");
  const turn = (state: Map<string, unknown>, id: string) =>
    worker([{ ...human, id }], async function* (_stop, next) {
      yield success(await next());
    }, state);
  const resumed = new Map<string, unknown>([["transcript", true]]);
  await turn(resumed, "first");
  expect(changed(native.capturedInput.mock.calls.at(-1))).toBe(true);
  const held = resumed.get("instructions");
  expect(held).toMatch(/^[0-9a-f]{64}$/);
  await turn(resumed, "second");
  expect(changed(native.capturedInput.mock.calls.at(-1))).toBe(false);
  // A new session records the current instructions itself.
  const fresh = new Map<string, unknown>();
  await turn(fresh, "third");
  expect(changed(native.capturedInput.mock.calls.at(-1))).toBe(false);
  expect(fresh.get("instructions")).toBe(held);
});

// Stage 12-16: Kruit's watch had the skill that names recruiting_candidates "today", but its
// resumed session still listed the tool as recorded before the release, without that operation.
it("retries catalog refresh on the next session if the SDK did not compact", async () => {
  const state = new Map<string, unknown>([["transcript", true], ["tools", "old"]]);
  const turn = () => worker([human], async function* (_stop, next) { yield success(await next()); }, state);
  await turn();
  expect(state.get("tools")).toBe("old");
  native.compact.mockImplementationOnce(async function* () {
    yield { type: "system", subtype: "compact_boundary" };
  });
  await turn();
  expect(native.compact).toHaveBeenCalledTimes(2);
  expect(state.get("tools")).toBe("a".repeat(64));
});

it("compacts a resumed session whose tools changed, once, before its next turn", async () => {
  const turn = (state: Map<string, unknown>, id: string) =>
    worker([{ ...human, id }], async function* (_stop, next) {
      yield success(await next());
    }, state);
  native.compact.mockImplementationOnce(async function* () {
    yield { type: "system", subtype: "compact_boundary" };
  });
  const resumed = new Map<string, unknown>([["transcript", true], ["roleContext", "role@1"]]);
  await turn(resumed, "first");
  expect(native.compact).toHaveBeenCalledTimes(1);
  expect(native.compact.mock.calls[0]?.[0]).toMatchObject({ resume: expect.any(String), maxTurns: 1 });
  expect(resumed.get("tools")).toMatch(/^[0-9a-f]{64}$/);
  expect(resumed.get("roleContext")).toBeUndefined();
  await turn(resumed, "second");
  expect(native.compact).toHaveBeenCalledTimes(1);
  // A new session records its tools on its first request.
  const fresh = new Map<string, unknown>();
  await turn(fresh, "third");
  expect(native.compact).toHaveBeenCalledTimes(1);
  expect(fresh.get("tools")).toBe(resumed.get("tools"));
});

it("steers a message typed during a held card into an automatic SDK resume without vetoing its tools", async () => {
  const steer = { ...human, messageId: "message-about-other-work", payload: { text: "Also check Seattle" } };
  const state = new Map<string, unknown>([
    [
      "deferred",
      {
        id: "prior-question",
        name: "mcp__recruiting__ask_user",
        runId: "earlier",
        interruptedBeforeDeferral: true,
      },
    ],
  ]);
  await worker(
    [steer],
    async function* (_stop, next) {
      expect(await next()).toBe(steer.id);
      // The recruiter's words reach the SDK as a human steer with their own message.
      const [typed] = native.capturedInput.mock.calls.map(([item]) => item);
      expect(typed).toMatchObject({ uuid: steer.id, priority: "now", origin: { kind: "human" } });
      expect(typed.message.content).toContainEqual({ type: "text", text: steer.payload.text });
      const config = native.query.mock.calls.at(-1)![0].options;
      expect(config.settings?.language).toBeUndefined();
      const toolName = "mcp__recruiting__mail__reply_to_email";
      // The SDK invokes all matching PreToolUse hooks together.
      const hooks = config.hooks.PreToolUse
        .filter((rule: { matcher?: string }) =>
          !rule.matcher || new RegExp(rule.matcher).test(toolName),
        )
        .flatMap((rule: { hooks: ((event: object) => Promise<object>)[] }) => rule.hooks);
      const before = (id: string) => {
        const event = {
          hook_event_name: "PreToolUse",
          session_id: "native",
          tool_use_id: id,
          tool_name: toolName,
        };
        return Promise.all(hooks.map((hook: (event: object) => Promise<object>) => hook(event)));
      };
      await before("prior-question");
      expect(native.prepareTool).toHaveBeenCalledTimes(1);
      native.prepareTool.mockClear();
      // A later tool round is the agent's own choice. It reaches the recruiting tool's
      // own checks (cards, approvals, scope) instead of a host veto.
      expect(await before("new-decision")).not.toContainEqual(expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }),
      }));
      expect(native.prepareTool).toHaveBeenCalledTimes(1);
      // Text the automatic resume writes before the SDK echoes the recruiter's message stays private.
      yield {
        type: "assistant",
        uuid: "resume-note",
        message: { content: [{ type: "text", text: "Continuing the earlier step." }] },
      };
      yield {
        type: "assistant",
        user_message_uuid: steer.id,
        uuid: "human-response",
        message: { content: [] },
      };
      yield success(steer.id);
    },
    state,
  );
  expect(native.post).not.toHaveBeenCalledWith(expect.anything(), "Continuing the earlier step.", expect.anything());
  expect(native.post).toHaveBeenCalledWith(steer.id, "Done", expect.any(String));
  expect(native.delivered.mock.calls.map((call) => call[2])).toContain(steer.id);
});

it.each([false, true])("keeps unread text when the prior tool errors before resume (interrupted=%s)", async (interruptedBeforeDeferral) => {
  const steer = { ...human, messageId: "reply", payload: { text: "Only Seattle" } };
  const state = new Map<string, unknown>([["deferred", {
    id: "ask", name: "mcp__recruiting__ask_user", runId: "earlier", interruptedBeforeDeferral,
  }]]);
  await worker([steer], async function* () {
    yield { ...success("earlier"), is_error: true, terminal_reason: "api_error", result: "API Error: 503 Service unavailable" };
  }, state);
  expect(native.capturedInput).not.toHaveBeenCalled();
  expect(native.delivered.mock.calls.map(c => c[2])).not.toContain(steer.id);
});

it.each([
  ["API Error: 402 Payment required", true],
  ["API Error: 400 invalid model", true],
  ["API Error: 503 Service unavailable", false],
])("keeps the card a typed resume never reached when the model fails (%s)", async (result, blocked) => {
  const { offerCardConfirmation } = await import("@rakazo/adapters/modules/send-confirmation");
  const typed = { ...human, id: "typed-b", messageId: "message-b", payload: { text: "Yes, send it" } };
  const state = new Map<string, unknown>([["deferred", { id: "ask-a", name: "mcp__recruiting__ask_user", runId: "earlier" }]]);
  await worker([typed], async function* (_stop, next, readInput) {
    // The replayed call hands the typed reply to the SDK; the model call fails before reading it.
    const written = replayCard("ask-a");
    expect(await next()).toBe(typed.id);
    void readInput();
    await written;
    yield { ...success("earlier"), user_message_uuids: [], is_error: true, terminal_reason: "api_error", result };
  }, state);
  expect(native.finish.mock.calls.at(-1)?.[1]?.message).toBe(result);
  // A blocked model ends this input (no automatic replay); a transient failure leaves it pending.
  expect(state.get("runUpdate")).toEqual(blocked ? { stopKind: "model_blocked" } : undefined);
  expect(native.delivered.mock.calls.map((c) => c[2])).toEqual(blocked ? [typed.id] : []);
  // The SDK never read the reply: the paused card still waits for one.
  expect(state.get("deferred")).toHaveProperty("id", "ask-a");

  // A later approval card C is now waiting. The next reply resumes it; B's older words cannot approve it.
  const later = { ...human, id: "reply-d", messageId: "message-d", payload: { text: "Send C" } };
  state.set("waitingCard", {
    id: "send-c", effectId: "effect-c", name: "mcp__recruiting__mail__reply_to_email", runId: "run-c",
    cursor: "pause-c", beforeCard: blocked ? [] : [typed.id],
  });
  vi.mocked(offerCardConfirmation).mockClear();
  vi.mocked(recordTypedCardAnswers).mockClear();
  native.delivered.mockClear();
  native.capturedInput.mockClear();
  await worker(blocked ? [later] : [typed, later], async function* (_stop, next) {
    const resumed = await vi.mocked(createClaudeToolServer).mock.lastCall![3]();
    expect(resumed.answer).toMatchObject(blocked ? { typed: true, messageId: later.messageId } : { typed: "before_card" });
    yield success("run-c");
    const first = await next();
    expect(first).toBe(blocked ? later.id : typed.id);
    yield { type: "assistant", user_message_uuid: first, uuid: "answer", message: { content: [] } };
    yield success(first);
  }, state);
  const confirmations = vi.mocked(offerCardConfirmation).mock.calls.map((c) => c[2]);
  expect(confirmations).not.toContainEqual(expect.objectContaining({ messageId: typed.messageId, effectIds: ["effect-a"] }));
  if (blocked) expect(confirmations).not.toContainEqual(expect.objectContaining({ messageId: typed.messageId }));
  expect(JSON.stringify(vi.mocked(recordTypedCardAnswers).mock.calls)).not.toContain(typed.messageId);
  expect(native.capturedInput.mock.calls.map(([item]) => item.uuid)).toContain(blocked ? later.id : typed.id);
  expect(native.delivered.mock.calls.map((c) => c[2])).toContain(blocked ? later.id : typed.id);
});

it("ends a blocked resume the SDK never pulled without claiming its reply was read", async () => {
  const typed = { ...human, id: "typed-b", messageId: "message-b", payload: { text: "Yes, send it" } };
  const state = new Map<string, unknown>([["deferred", { id: "ask-a", name: "mcp__recruiting__ask_user", runId: "earlier" }]]);
  const result = "API Error: 402 Payment required";
  // The replay of the prior turn is refused before the SDK pulls the typed reply.
  await worker([typed], async function* () {
    yield { ...success("earlier"), user_message_uuids: [], is_error: true, terminal_reason: "api_error", result };
  }, state);
  // The recruiter sees the failed run, and the stop is terminal: no automatic replay loop.
  expect(native.finish.mock.calls.at(-1)?.[1]?.message).toBe(result);
  expect(state.get("runUpdate")).toEqual({ stopKind: "model_blocked" });
  expect(native.delivered.mock.calls.map((c) => [c[2], c[3]?.piEntryId])).toEqual([[typed.id, undefined]]);
  expect(native.capturedInput.mock.calls.map(([item]) => item.uuid)).not.toContain(typed.id);
  expect(state.get("deferred")).toHaveProperty("id", "ask-a");
});

it("keeps a typed message pending when another card defers the resume before the SDK echoes it", async () => {
  const steer = { ...human, messageId: "message-about-other-work", payload: { text: "Use the other mailbox" } };
  const state = new Map<string, unknown>([
    ["deferred", { id: "prior-question", name: "mcp__recruiting__ask_user", runId: "earlier", interruptedBeforeDeferral: true }],
  ]);
  await worker(
    [steer],
    async function* (_stop, next) {
      expect(await next()).toBe(steer.id);
      // A sibling card from the automatic resume suspends the session again before the SDK
      // reads the recruiter's message: no frame names it as consumed.
      yield { ...success(steer.id), user_message_uuids: [], deferred_tool_use: { id: "ask", name: "mcp__recruiting__ask_user" } };
    },
    state,
  );
  expect(native.delivered.mock.calls.map((call) => call[2])).not.toContain(steer.id);
  expect(state.get("deferred")).toHaveProperty("id", "ask");
  // The next worker delivers the message independently. It predates this second card.
  state.set("runRows", { [steer.id]: { status: "waiting_input" } });
  native.opened.mockClear();
  vi.mocked(recordTypedCardAnswers).mockClear();
  // A further interruption gives the waiting run its own ID. The same message still
  // cannot be the answer to any question published during that run.
  state.set("deferred", { ...(state.get("deferred") as object), interruptedBeforeDeferral: true });
  await worker([steer], async function* (_stop, next) {
    expect(await next()).toBe(steer.id);
    yield { ...success(steer.id), user_message_uuids: [], deferred_tool_use: { id: "ask", name: "mcp__recruiting__ask_user" } };
  }, state);
  expect(native.delivered.mock.calls.map((call) => call[2])).not.toContain(steer.id);
  native.capturedInput.mockClear();
  await worker(
    [steer],
    async function* (_stop, next) {
      // The restored card finishes; its typed reply then goes to the SDK.
      yield { ...success(steer.id), user_message_uuids: [] };
      expect(await next()).toBe(steer.id);
      const [typed] = native.capturedInput.mock.calls.map(([item]) => item);
      expect(typed).toMatchObject({ uuid: steer.id, origin: { kind: "human" } });
      expect(typed.message.content).toContainEqual({ type: "text", text: steer.payload.text });
      yield { type: "assistant", user_message_uuid: steer.id, uuid: "reply", message: { content: [] } };
      yield success(steer.id);
    },
    state,
  );
  expect(native.opened.mock.calls[0]?.[0]).not.toBe(steer.id);
  expect(recordTypedCardAnswers).not.toHaveBeenCalled();
  expect(native.delivered.mock.calls.map((call) => call[2])).toContain(steer.id);
});

it("closes an approval card published before the SDK read the message, without that message answering it", async () => {
  const { offerCardConfirmation } = await import("@rakazo/adapters/modules/send-confirmation");
  vi.mocked(offerCardConfirmation).mockClear();
  const steer = { ...human, messageId: "written-before-card", payload: { text: "Yes, send the first one" } };
  // The resume of this message published the approval card before the SDK read the message.
  const state = new Map<string, unknown>([["deferred", {
    id: "send", name: "mcp__recruiting__mail__reply_to_email", runId: "earlier", effectId: "effect-b",
    sourceMessageId: steer.messageId, interruptedBeforeDeferral: true,
  }]]);
  await worker([steer], async function* (_stop, next) {
    expect(await next()).toBe(steer.id);
    yield { type: "assistant", user_message_uuid: steer.id, uuid: "reply", message: { content: [] } };
    yield success(steer.id);
  }, state);
  // The card's paused call returned unanswered. Its effect is offered to this run only so the run's
  // end closes it; the confirmation refuses a message older than the card (before_card).
  expect(offerCardConfirmation).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
    messageId: steer.messageId, effectIds: ["effect-b"],
  }));
  expect(recordTypedCardAnswers).not.toHaveBeenCalled();
  // The paused call already returned: nothing keeps waiting on this card.
  expect(state.get("deferred")).toBeFalsy();
});

it("delivers an unread follow-up independently when a different input opened the next question", async () => {
  const steer = { ...human, messageId: "earlier", payload: { text: "Also check the second profile" } };
  const state = new Map<string, unknown>([["waitingCard", {
    id: "ask", name: "mcp__recruiting__ask_user", runId: "prior", cursor: "pause",
    sourceMessageId: "opening-message", beforeCard: [steer.id],
  }]]);
  await worker([steer], async function* (_stop, next) {
    yield success("prior");
    expect(await next()).toBe(steer.id);
    yield success(steer.id);
  }, state);
  expect(recordTypedCardAnswers).not.toHaveBeenCalled();
  expect(native.delivered.mock.calls.map((call) => call[2])).toContain(steer.id);
});

it("dispatches a later approved reply in the same worker after the preceding card settled", async () => {
  const earlier = { ...human, messageId: "show-the-second-candidate" };
  const answer = {
    id: "second-candidate-decision", kind: "cardAnswer", trigger: "user",
    payload: { approved: true, text: "Send", runId: earlier.id, toolCallId: "second-call", effectId: "second-effect" },
  };
  const rows: { id: string }[] = [earlier];
  const state = new Map<string, unknown>([["deferred", {
    id: "first-question", name: "mcp__recruiting__ask_user", runId: "first-run",
    interruptedBeforeDeferral: true,
  }]]);
  native.dispatch.mockResolvedValue({ content: [{ type: "text", text: "second receipt" }] });
  await worker(
    rows,
    async function* (_stop, next) {
      expect(await next()).toBe(earlier.id);
      yield {
        type: "assistant",
        uuid: "review",
        user_message_uuid: earlier.id,
        message: { content: [] },
      };
      rows.push(answer);
      yield success(earlier.id);
      expect(await next()).toBe(answer.id);
      expect(native.dispatch.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        [answer.id, "second-effect"],
      ]);
      yield success(answer.id);
    },
    state,
  );
  expect(new Set(native.delivered.mock.calls.map((call) => call[2]))).toEqual(
    new Set([earlier.id, answer.id]),
  );
  // The agent's own report of the send result is posted, not a code-written receipt.
  expect(native.post).toHaveBeenCalledWith(answer.id, "Done", expect.any(String));
});

it("keeps a second arrival pending when only the first mail and a live steer were consumed", async () => {
  const second = { ...mail, id: "later-mail" };
  native.unresolved.mockResolvedValue({ missing: ["earlier"], pendingClarification: false });
  await worker([mail, human, second], async function* (_stop, next) {
    const first = await next();
    const steer = await next();
    yield { ...success(first), user_message_uuids: [first, steer] };
  });
  expect(native.unresolved.mock.calls.map((c) => c[2])).toEqual([mail.id]);
  const received = new Set(native.delivered.mock.calls.map((c) => c[2]));
  expect(received).toEqual(new Set([mail.id, human.id]));
});

it("keeps a provider failure on the run and suppresses unverified material claims", async () => {
  await worker([mail], async function* (_stop, next) {
    const id = await next();
    yield {
      type: "assistant",
      uuid: "answer",
      message: { content: [{ type: "text", text: "Filed" }] },
    };
    yield { ...success(id), is_error: true, result: "API failure" };
  });
  expect(native.finish.mock.calls.at(-1)?.[1]?.message).toBe("API failure");
  expect(native.post).not.toHaveBeenCalled();
  expect(native.unresolved).not.toHaveBeenCalled();
});

it("suppresses a speculative answer after a proven pending clarification is surfaced", async () => {
  native.unresolved.mockResolvedValue({ missing: ["earlier"], pendingClarification: false });
  await worker([mail], async function* (stop, next) {
    const id = await next();
    yield {
      type: "assistant",
      uuid: "premature",
      message: { content: [{ type: "text", text: "Everything is filed." }] },
    };
    expect(await stop()).toHaveProperty("decision", "block");
    native.unresolved.mockResolvedValue({ missing: [], pendingClarification: true });
    yield {
      type: "assistant",
      uuid: "final",
      message: { content: [{ type: "text", text: "Which profile owns the file?" }] },
    };
    yield { ...success(id), result: "Which profile owns the file?" };
  });
  expect(native.post).not.toHaveBeenCalled();
  expect(native.finish.mock.calls.at(-1)?.[1]).toBeUndefined();
});

it("preserves a separately consumed recruiter's answer while a verified clarification is pending", async () => {
  native.unresolved.mockResolvedValue({ missing: [], pendingClarification: true });
  const steer = { ...human, messageId: "recruiter-message" };
  await worker([mail, steer], async function* (_stop, next) {
    const first = await next();
    const second = await next();
    yield {
      ...success(first),
      user_message_uuids: [first, second],
      result: "The interview is on Thursday.",
    };
  });
  expect(native.post.mock.calls).toEqual([[mail.id, "The interview is on Thursday.", "result"]]);
});

it("replaces the stale native checkpoint with the exact second card after an interrupted suspension", async () => {
  const state = new Map<string, unknown>([
    [
      "deferred",
      {
        id: "first-call",
        effectId: "first-effect",
        runId: "initial",
        name: "mcp__recruiting__mail__reply_to_email",
        cursor: "first-cursor",
      },
    ],
    [
      "waitingCard",
      {
        id: "second-call",
        effectId: "second-effect",
        name: "mcp__recruiting__mail__reply_to_email",
        runId: "first-answer",
        cursor: null,
        assistantCursor: "second-assistant",
      },
    ],
  ]);
  const answer = (id: string, call: string, effect: string, runId: string) => ({
    id,
    kind: "cardAnswer",
    trigger: "user",
    payload: { approved: true, toolCallId: call, effectId: effect, runId },
  });
  const first = answer("first-answer", "first-call", "first-effect", "initial");
  const second = answer("second-answer", "second-call", "second-effect", "first-answer");
  native.dispatch.mockResolvedValue({
    content: [{ type: "text", text: "confirmed test delivery" }],
  });
  await worker(
    [first, second],
    async function* () {
      expect(native.dispatch.mock.calls.map((call) => call[3])).toEqual(["second-effect"]);
      yield success(second.id);
    },
    state,
  );
  expect(new Set(native.delivered.mock.calls.map((c) => c[2]))).toEqual(
    new Set([first.id, second.id]),
  );
});

it.each([false, true])("stops the resumed reply without restarting it or consuming a later request (queued=%s)", async (queued) => {
  const input = { ...human, messageId: "answer" };
  const rows: { id: string }[] = [input];
  const state = new Map<string, unknown>([["deferred", {
    id: "ask", name: "mcp__recruiting__ask_user", runId: "previous",
  }]]);
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const read = vi.spyOn(attachments, "messageAttachmentContent").mockImplementation(async () => {
    if (!queued) await ready;
    return [];
  });
  try {
    await worker(rows, async function* (_stop, _next, readInput) {
      const written = replayCard("ask");
      const pending = readInput();
      if (queued) {
        await pending;
        void readInput();
        await written;
      } else await vi.waitFor(() => expect(read).toHaveBeenCalled());
      const stop = { id: "stop", kind: "stop", payload: { runId: input.id } };
      rows.push(stop, mail);
      await vi.waitFor(() => expect(native.stopped).toHaveBeenCalled(), { timeout: 3000 });
      release();
      if (!queued) {
        void readInput();
        await written;
        expect((await pending).done).toBe(true);
      }
      yield { type: "result", subtype: "error_during_execution", terminal_reason: "aborted_streaming",
        queued_turn_count: queued ? 1 : 0, errors: [], uuid: "interrupted" };
    }, state);
    expect(native.delivered.mock.calls.map((call) => call[2]).sort()).toEqual(["human", "stop"]);
    expect(native.delivered.mock.calls.find((call) => call[2] === input.id)?.[3]?.piEntryId).toBeUndefined();
    expect(state.has("deferred")).toBe(false);
    expect(native.post).not.toHaveBeenCalled();
  } finally { read.mockRestore(); }
});

it.each(["skipped", "replayed", "withdrawn", "interrupted"])("delivers the recruiter's own attachment and answer when a paused call is %s", async (mode) => {
  const input = { ...human, messageId: "question", payload: { text: "Is that the right date? Don't send." } };
  const name = mode === "withdrawn" ? "former_tool" : "mail__reply_to_email";
  const state = new Map<string, unknown>([["deferred", {
    id: "original-call", effectId: "original-effect", runId: "earlier", mailInputId: mail.id,
    name: "mcp__recruiting__" + name, cursor: "native-pause",
    interruptedBeforeDeferral: mode === "interrupted",
  }]]);
  const file = { type: "text" as const, text: "Attached calendar: Thursday" };
  const read = vi.spyOn(attachments, "messageAttachmentContent").mockResolvedValue([file]);
  native.unresolved.mockResolvedValue({ missing: [], pendingClarification: true });
  try {
    await worker([input], async function* (_stop, next, readInput) {
      if (mode === "skipped") {
        yield { ...success("earlier"), result: "Old tool result" };
        expect(native.delivered).not.toHaveBeenCalled();
      }
      const replayed = mode === "replayed" || mode === "withdrawn";
      if (replayed) await replayCard("unrelated", name, mode === "withdrawn");
      const written = replayed ? replayCard("original-call", name, mode === "withdrawn") : undefined;
      const uuid = await next();
      if (written) void readInput();
      await written;
      expect(uuid).toBe(input.id);
      expect(native.capturedInput.mock.calls[0]![0].priority).toBe("now");
      if (replayed) {
        // The SDK ended the old turn and queued the reply. No new submit is needed.
        yield { type: "result", subtype: "error_during_execution", terminal_reason: "aborted_streaming",
          queued_turn_count: 1, errors: [], uuid: "earlier-result" };
        expect(native.delivered).not.toHaveBeenCalled();
        expect(native.finish).not.toHaveBeenCalled();
      }
      yield { ...success(uuid), result: "Thursday." };
    }, state);
    expect(native.post.mock.calls).toEqual([[input.id, "Thursday.", "result"]]);
    expect(native.dispatch).not.toHaveBeenCalled();
    expect(new Set(native.delivered.mock.calls.map((call) => call[2]))).toEqual(new Set([input.id]));
    expect(native.capturedInput).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(),
      { messageId: input.messageId, threadId: key.threadId });
    const blocks = native.capturedInput.mock.calls[0]![0].message.content;
    expect(blocks).toEqual([{ type: "text", text: input.payload.text }, file]);
  } finally {
    read.mockRestore();
  }
});

it("completes the approved action when native resume returns without replaying the card", async () => {
  const answer = {
    id: "human-decision",
    kind: "cardAnswer",
    trigger: "user",
    payload: { approved: true, toolCallId: "original-call", effectId: "original-effect" },
  };
  const state = new Map<string, unknown>([["waitingCard", {
    id: "original-call", effectId: "original-effect", runId: "original-run",
    name: "mcp__recruiting__mail__reply_to_email", cursor: "native-pause", assistantCursor: "tool-call",
  }]]);
  native.dispatch.mockResolvedValue({ content: [{ type: "text", text: "provider receipt" }] });
  await worker([answer], async function* (_stop, next) {
    yield success("native-resume");
    expect(native.dispatch.mock.calls.map((call) => call[3])).toEqual(["original-effect"]);
    expect(native.toolContext).toHaveBeenCalledExactlyOnceWith();
    expect(native.dispatch.mock.calls[0]![0].scope).toEqual({ ...key, roleId: "role-one", hideVendors: true });
    expect(native.delivered).not.toHaveBeenCalled();
    const input = await next();
    for (const [uuid, text] of [["progress", "I have the receipt."], ["final", "Ethan's original was sent."]]) {
      yield { type: "assistant", uuid, user_message_uuid: input, message: { content: [{ type: "text", text }] } };
    }
    yield { ...success(input), result: "Ethan's original was sent." };
  }, state);
  expect(native.delivered.mock.calls.map((call) => call[2])).toContain(answer.id);
  expect(native.post.mock.calls).toEqual([[answer.id, "Ethan's original was sent.", "final"]]);
});

it("reports the approved calendar action once without importing another candidate’s inbox activity", async () => {
  const original = { id: "calendar-call", effectId: "calendar-effect", runId: "planning",
    name: "mcp__recruiting__recruiting_scheduling", cursor: "pause", assistantCursor: "call" };
  const answer = { id: "approve-event", kind: "cardAnswer", trigger: "user",
    payload: { approved: true, toolCallId: original.id, effectId: original.effectId } };
  native.approvalMailbox.mockResolvedValue({ scope: "stored role inbox", asOf: "2026-12-01T21:14:23Z",
    receivedMessagesInViewBySender: { "leo@example.test": 3 } });
  native.dispatch.mockResolvedValue({ content: [{ type: "text", text: "Calendar event booked" }] });
  await worker([answer], async function* (_stop, next) {
    yield success("native-resume");
    const input = await next();
    yield { ...success(input), result: "Your interview is booked." };
  }, new Map<string, unknown>([["waitingCard", original], ["approvedEffect", { result: {} }]]));
  expect(native.approvalMailbox).not.toHaveBeenCalled();
  expect(native.dispatch.mock.calls.map((call) => call[3])).toEqual([original.effectId]);
  const visible = JSON.stringify(native.capturedInput.mock.calls);
  expect(visible).not.toContain("leo@example.test");
  expect(visible).toContain("Calendar event booked");
  expect(native.post.mock.calls.map((call) => [call[0], call[1]])).toEqual([
    [answer.id, "Your interview is booked."],
  ]);
});

it("inherits mail provenance only from the exact checkpoint that the recovered run continued", async () => {
  const { currentClaudeCard } = await import("./claude-card-checkpoint.js");
  const saved = {
    id: "old-call",
    runId: "old",
    mailInputId: "old-mail",
    resumingInputId: "typed-answer",
  };
  const card = {
    id: "current-call",
    effectId: "current-effect",
    name: "mcp__recruiting__ask_user",
    runId: "different",
    cursor: null,
    assistantCursor: "assistant",
  };
  const read = (row: object) =>
    currentClaudeCard(
      { $queryRaw: async () => [row] } as unknown as Parameters<typeof currentClaudeCard>[0],
      key,
      saved,
    );
  expect((await read(card))?.mailInputId).toBeUndefined();
  expect((await read({ ...card, runId: "typed-answer" }))?.mailInputId).toBe("old-mail");
  expect((await read({ ...card, resumedCall: "old-call" }))?.mailInputId).toBe("old-mail");
});

it.each(["error", "end"])(
  "records a consumed mail turn when its native stream closes with %s before a result",
  async (how) => {
    const error = worker([mail], async function* (_stop, next) {
      const id = await next();
      yield {
        type: "assistant",
        uuid: "answer",
        user_message_uuid: id,
        message: { content: [{ type: "text", text: "Filed." }] },
      };
      if (how === "error") throw new Error("Transport closed");
    });
    await expect(error).rejects.toThrow();
    expect(native.finish.mock.calls.at(-1)?.[1]).toBeInstanceOf(Error);
    expect(native.delivered.mock.calls.some((c) => c[2] === mail.id)).toBe(true);
    expect(native.post).not.toHaveBeenCalled();
  },
);


it.each([true, false])("binds return only for a server-forwarded role input (forwarded %s)", async (forwarded) => {
  const state = new Map<string, unknown>();
  const row = { ...human, messageId: "copy", payload: { text: "Review these people", forwarded } };
  await worker([row], async function* (stop, next) {
    const id = await next();
    const decision = await stop();
    if (forwarded) {
      expect(state.get("peerReturn")).toMatchObject({
        runId: id, sourceMessageId: row.messageId, replyAddress: "kruit", request: row.payload.text,
      });
      expect(decision).toMatchObject({ decision: "block", reason: expect.stringContaining("SendMessage") });
    } else {
      expect(state.has("peerReturn")).toBe(false);
      expect(decision).toEqual({});
    }
    yield success(id);
  }, state);
});

it("relays the note receipt for a direct role correction with a distinct SDK hook prompt id", async () => {
  const row = { ...human, messageId: "correction" };
  await worker([row], async function* (_stop, next) {
    const id = await next();
    yield {
      type: "assistant", session_id: "native", uuid: "write", parent_tool_use_id: null,
      user_message_uuid: id, user_message_uuids: [id], message: { content: [] },
    };
    const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
    const tool = await active("sdk-prompt");
    const note = {
      id: "direct-note", roleId: "one", candidateKey: "sourced:key", body: "private", attachments: [],
      createdBy: "agent", createdAt: "2026-12-20T12:00:00Z", updatedAt: "2026-12-20T12:00:00Z",
    };
    await tool.ended("recruiting_notes", "save", { content: [], details: note }, false,
      { operation: "create", candidateKey: note.candidateKey });
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    await pre.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "native", tool_name: "SendMessage",
      tool_use_id: "send", tool_input: { to: "kruit", message: "Updated" },
    });
    expect(native.sourceFor.mock.lastCall?.[1]).toContain('"sourceMessageId":"correction"');
    expect(native.sourceFor.mock.lastCall?.[1]).not.toContain(note.body);
    yield success(id);
  });
});

it("does not bind a direct answer or its compaction to a queued forward", async () => {
  const state = new Map<string, unknown>();
  const direct = { ...human, id: "a", messageId: "direct" };
  const queued = { ...human, id: "b", messageId: "copy-b", payload: { text: "b", forwarded: true, materialRef: "file-b" } };
  await worker([direct, queued], async function* (stop, next) {
    const a = await next();
    const b = await next();
    yield {
      type: "assistant", session_id: "native", uuid: "first", parent_tool_use_id: null,
      user_message_uuid: a, user_message_uuids: [a],
      message: { content: [{ type: "text", text: "One update" }] },
    };
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const result = await hooks.SessionStart[0].hooks[0]({ hook_event_name: "SessionStart", source: "compact", session_id: "native" });
    expect(JSON.stringify(result)).not.toContain("file-b");
    const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    await pre.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "native", tool_name: "SendMessage",
      tool_use_id: "send", tool_input: { to: "kruit", message: "Role update." },
    });
    expect(JSON.stringify(native.sourceFor.mock.lastCall)).not.toContain("copy-b");
    expect(state.has("peerReturn")).toBe(false);
    expect(await stop()).toEqual({});
    yield success(a);
    expect(state.get("peerReturn")).toMatchObject({ runId: b, sourceMessageId: "copy-b" });
    yield success(b);
  }, state);
});

it.each(["forward", "direct", "restart", "combined", "unconfirmed", "prefetched", "folded"])("reports late SDK consumption without replay (%s)", async (mode) => {
  const restart = mode === "restart";
  const combined = mode === "combined" || mode === "folded";
  const prefetched = mode === "prefetched";
  const fromKruit = mode === "forward";
  const rows = ["a", "b", "c"].map(id => ({
    ...human, id, messageId: "copy-" + id, payload: { text: id, forwarded: fromKruit || id !== "a" },
  }));
  const state = new Map<string, unknown>();
  if (combined || prefetched)
    rows.push({ ...human, id: "d", messageId: "copy-d", payload: { text: "and tomorrow?", forwarded: mode === "folded" } });
  if (restart) state.set("peerReturn", {
    runId: "a", replyAddress: "kruit", sourceMessageId: "copy-b",
    consumed: [{ inputId: "a" }, { inputId: "b", reportMessageId: "copy-b" }, { inputId: "c", reportMessageId: "copy-c" }],
  });
  await worker(rows, async function* (stop, next) {
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const send = async (id: string) => {
      const event = {
        session_id: "native", tool_name: "SendMessage", tool_use_id: id,
        tool_input: { to: "kruit", message: id },
      };
      const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
      const post = hooks.PostToolUse.find((rule: { matcher: string }) => rule.matcher === "^SendMessage$");
      await pre.hooks[0]({ ...event, hook_event_name: "PreToolUse" });
      await post.hooks[0]({ ...event, hook_event_name: "PostToolUse",
        tool_response: { success: true, msg_id: "receipt-" + id } });
    };
    if (!restart) {
      for (const row of rows) expect(await next()).toBe(row.id);
      yield {
        type: "assistant", uuid: "first", session_id: "native", parent_tool_use_id: null,
        user_message_uuids: ["a"], message: { content: [] },
      };
      if (fromKruit) await send("first");
      expect(await stop()).toEqual({});
      yield { ...success("a"), user_message_uuids: ["a", "b", "c"] };
    }
    expect(state.get("peerReturn")).toMatchObject({ sourceMessageId: "copy-b" });
    const receipt = await next();
    expect(native.capturedInput.mock.lastCall?.[0].origin.kind).toBe("coordinator");
    if (prefetched) {
      yield { ...success("d"), result: "Tomorrow works." };
      expect(native.finish).not.toHaveBeenCalled();
    }
    if (mode === "folded") yield {
      type: "assistant", uuid: "follow", session_id: "native", parent_tool_use_id: null,
      user_message_uuids: [receipt, "d"], message: { content: [] },
    };
    if (mode === "unconfirmed") {
      expect(await stop({ stop_hook_active: true })).toEqual({});
      yield { ...success(receipt), result: "NO_RESPONSE" };
      expect(state.get("peerReturn")).toMatchObject({ sourceMessageId: "copy-b" });
      expect(state.get("peerReturn")).not.toHaveProperty("receipt");
      expect(native.finish.mock.calls.at(-1)?.[1]).toBeInstanceOf(Error);
      return;
    }
    await send("remaining");
    expect(native.sourceFor.mock.lastCall).toEqual([
      "kruit", "remaining", { messageId: "copy-b" }, mode === "folded" ? ["copy-b", "copy-c", "copy-d"] : ["copy-b", "copy-c"],
    ]);
    const text = combined ? "Tomorrow works." : "I passed that to Kruit.";
    const ids = combined ? [receipt, "d"] : [receipt];
    yield { type: "assistant", uuid: "coord-answer", user_message_uuids: ids,
      message: { content: [{ type: "text", text }] } };
    yield { ...success(receipt), user_message_uuids: ids, result: text };
  }, state);
  expect(native.capturedInput).toHaveBeenCalledTimes(restart ? 1 : rows.length + 1);
  expect(new Set(native.delivered.mock.calls.map((call) => call[2]))).toEqual(new Set(rows.map(row => row.id)));
  const visible = restart ? [] : combined || prefetched ? ["Done", "Tomorrow works."] : ["Done"];
  expect(native.post.mock.calls.map((call) => call[1])).toEqual(visible);
  expect(native.finish).toHaveBeenCalledTimes(1);
});

it("keeps the return for a forwarded steer consumed after Kruit's first receipt", async () => {
  const state = new Map<string, unknown>();
  const rows = ["a", "b"].map(id => ({
    ...human, id, messageId: "copy-" + id, payload: { text: id, forwarded: true },
  }));
  await worker(rows, async function* (stop, next) {
    const a = await next();
    const b = await next();
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const event = {
      session_id: "native", tool_name: "SendMessage", tool_use_id: "send",
      tool_input: { to: "kruit", message: "First update." },
    };
    const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    const post = hooks.PostToolUse.find((rule: { matcher: string }) => rule.matcher === "^SendMessage$");
    await pre.hooks[0]({ ...event, hook_event_name: "PreToolUse" });
    await post.hooks[0]({ ...event, hook_event_name: "PostToolUse",
      tool_response: { success: true, msg_id: "receipt" } });
    expect(await stop()).toEqual({});
    state.set("transcriptInputs", [{ id: JSON.stringify(["claude", "", b]) }]);
    expect(await stop()).toMatchObject({ decision: "block" });
    expect(state.get("peerReturn")).toMatchObject({ sourceMessageId: "copy-b" });
    yield { ...success(a), user_message_uuids: [a, b] };
  }, state);
});

it("includes a forward consumed between tool rounds even if the first frame named only the opening", async () => {
  const state = new Map<string, unknown>();
  const rows = ["a", "b"].map(id => ({
    ...human, id, messageId: "copy-" + id, payload: { text: id, forwarded: true, materialRef: "file-" + id },
  }));
  await worker(rows, async function* (_stop, next) {
    const a = await next();
    const b = await next();
    yield {
      type: "assistant", session_id: "native", uuid: "first", parent_tool_use_id: null,
      user_message_uuid: a, user_message_uuids: [a], message: { content: [] },
    };
    const hooks = native.query.mock.lastCall![0].options.hooks;
    const compact = async () => (await hooks.SessionStart[0].hooks[0]({
      hook_event_name: "SessionStart", source: "compact", session_id: "native",
    })).hookSpecificOutput?.additionalContext;
    expect(await compact()).toContain("file-a");
    yield { type: "system", subtype: "compact_boundary" };
    state.set("transcriptInputs", [{ id: JSON.stringify(["claude", "", b]) }]);
    yield {
      type: "assistant", session_id: "native", uuid: "second", parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", name: "SendMessage", id: "call" }] },
    };
    expect(await compact()).toContain("file-b");
    const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
    await pre.hooks[0]({
      hook_event_name: "PreToolUse", session_id: "native", tool_name: "SendMessage",
      tool_use_id: "call", tool_input: { to: "kruit", message: "Update" },
    });
    expect(native.sourceFor).toHaveBeenCalledWith("kruit", "Update", { messageId: "copy-a" }, ["copy-a", "copy-b"]);
    yield { ...success(a), user_message_uuids: [a, b] };
  }, state);
});

it.each([["a"], ["a", "b"]].map(consumed => ({ consumed })))(
  "cites only SDK-consumed forwards in a combined role update ($consumed)",
  async ({ consumed }) => {
    const inputs = ["a", "b"].map(id => ({
      ...human, id, messageId: "copy-" + id, payload: { text: id, forwarded: true },
    }));
    await worker(inputs, async function* (_stop, next) {
      for (const row of inputs) expect(await next()).toBe(row.id);
      const event = {
        session_id: "native", tool_name: "SendMessage", tool_use_id: "send",
        tool_input: { to: "kruit", message: "Role update." },
      };
      yield {
        type: "assistant", session_id: "native", uuid: "combined", parent_tool_use_id: null,
        user_message_uuid: consumed.at(-1), user_message_uuids: consumed,
        message: { content: [{ type: "tool_use", name: event.tool_name, id: event.tool_use_id }] },
      };
      const active = vi.mocked(createClaudeToolServer).mock.lastCall![3];
      const note = {
        id: "note", roleId: "one", candidateKey: "sourced:key", body: "private", attachments: [],
        createdBy: "agent", createdAt: "2026-12-20T12:00:00Z", updatedAt: "2026-12-20T12:00:00Z",
      };
      await (await active("a")).ended("recruiting_notes", "create", { content: [], details: note }, false,
        { operation: "create", candidateKey: note.candidateKey });
      const hooks = native.query.mock.lastCall![0].options.hooks;
      const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
      await pre.hooks[0]({ ...event, hook_event_name: "PreToolUse" });
      expect(native.sourceFor).toHaveBeenCalledWith(
        "kruit", expect.stringContaining('"toolCallId":"create"'), { messageId: "copy-a" }, consumed.map(id => "copy-" + id),
      );
      expect(native.sourceFor.mock.lastCall?.[1]).not.toContain(note.body);
      const post = hooks.PostToolUse.find((rule: { matcher: string }) => rule.matcher === "^SendMessage$");
      await post.hooks[0]({ ...event, hook_event_name: "PostToolUse",
        tool_response: { success: true, msg_id: "receipt" } });
      yield { ...success("a"), user_message_uuids: consumed };
    });
  },
);

it.each([[1, 2], [2, 2], [1, 3], [2, 3], [3, 3]])(
  "rebinds unconsumed forwards after a partial result (%i before reservation, %i total)",
  async (count, total) => {
    const state = new Map<string, unknown>();
    const inputs = ["a", "b", "c"].slice(0, total).map(id => ({
      ...human, id, messageId: "copy-" + id, payload: { text: id, forwarded: true },
    }));
    const rows: { id: string }[] = inputs.slice(0, count);
    await worker(rows, async function* (stop, next) {
      for (const row of rows) expect(await next()).toBe(row.id);
      const hooks = native.query.mock.lastCall![0].options.hooks;
      const event = {
        session_id: "native", tool_name: "SendMessage", tool_use_id: "send-a",
        tool_input: { to: "kruit", message: "Role update." },
      };
      const pre = hooks.PreToolUse.find((rule: { matcher: string }) => rule.matcher === "SendMessage");
      const result = await pre.hooks[0]({ ...event, hook_event_name: "PreToolUse" });
      expect(result.hookSpecificOutput.permissionDecision).toBe("allow");
      rows.push(...inputs.slice(count));
      for (const row of inputs.slice(count)) expect(await next()).toBe(row.id);
      const post = hooks.PostToolUse.find((rule: { matcher: string }) => rule.matcher === "^SendMessage$");
      await post.hooks[0]({
        ...event, hook_event_name: "PostToolUse",
        tool_response: { success: true, msg_id: "receipt-a" },
      });
      // A queued request has not entered this turn. Only its own turn owes the reply.
      expect(await stop()).toEqual({});
      yield success("a");
      expect(new Set(native.delivered.mock.calls.map(call => call[2]))).toEqual(new Set(["a"]));
      expect(state.get("peerReturn")).toMatchObject({ runId: "b", sourceMessageId: "copy-b" });
      expect(await stop()).toMatchObject({ decision: "block" });
      if (total === 3) {
        yield success("b");
        expect(state.get("peerReturn")).toMatchObject({ runId: "c", sourceMessageId: "copy-c" });
      }
      if (count !== 1 || total !== 3) return;
      const runId = inputs.at(-1)!.id;
      const cancel = { id: "stop", kind: "stop", payload: { runId } };
      rows.push(cancel);
      await vi.waitFor(() => expect(state.has("peerReturn")).toBe(false), { timeout: 3000 });
      yield success(runId);
    }, state);
    if (count === 2 && total === 2) {
      await worker(inputs.slice(1), async function* (stop, next) {
        expect(await next()).toBe("b");
        expect(state.get("peerReturn")).toMatchObject({ runId: "b", sourceMessageId: "copy-b" });
        expect(await stop()).toMatchObject({ decision: "block" });
        yield success("b");
      }, state);
    }
  },
);

it("resumes a forwarded input from its durable copy before a return call was submitted", async () => {
  const row = { ...human, messageId: "copy", payload: { text: "Review the files", forwarded: true } };
  const state = new Map<string, unknown>([
    ["peerReturn", { runId: row.id, sourceMessageId: row.messageId, replyAddress: "kruit", request: row.payload.text }],
  ]);
  await worker([row], async function* (_stop, next) {
    const id = await next();
    expect(id).toBe(row.id);
    expect(state.get("peerReturn")).toMatchObject({ runId: id, sourceMessageId: row.messageId });
    yield success(id);
  }, state);
  expect(native.capturedInput).toHaveBeenCalledTimes(1);
  expect(native.delivered).toHaveBeenCalledWith(expect.anything(), expect.anything(), row.id, expect.anything());
});

it("reloads newly granted tools for an idle role receiving the original native handoff", async () => {
  const state = new Map<string, unknown>();
  let attempts = 0;
  await worker([], async function* (_stop, next) {
    if (++attempts === 1) {
      state.set("connectorAssignments", [{ serverId: "new-account-connector", revision: 1 }]);
      yield {
        type: "user", uuid: "delivery", message: { role: "user", content: "contact the selected person" },
        origin: { kind: "peer", from: "kruit", verifiedPeerPid: 17, body: "contact the selected person" },
      };
      return;
    }
    await next();
  }, state);
  expect(attempts).toBe(2);
  const resumed = native.capturedInput.mock.calls[0]?.[0];
  expect(resumed?.message.content).toContain("contact the selected person");
  expect(state.get("peerReturn")).toMatchObject({ runId: "delivery", sourceMessageId: "original" });
});

it("reloads the granted catalog before delivering a verified connection after its native call finished", async () => {
  const state = new Map<string, unknown>();
  const earlier = { ...human, id: "earlier" };
  const drafts = [{ to: ["person@example.test"], subject: "Introduction", body: "Hello" }];
  const connected = {
    id: "connection-result", kind: "cardAnswer", trigger: "user",
    payload: { text: "connected", toolCallId: "original-call", result: { connected: true, app: "Mail", drafts } },
  };
  const rows: { id: string }[] = [earlier];
  const grantedTool = { name: "account_mail_send" };
  native.connectorTools.mockImplementationOnce(() => []).mockImplementationOnce(() => [grantedTool]);
  let queries = 0;
  await worker(rows, async function* (_stop, next, readInput) {
    if (++queries === 1) {
      const id = await next();
      state.set("connectorAssignments", [{ serverId: "mail", server: { revision: 2 } }]);
      rows.push(connected);
      yield success(id);
      expect((await readInput()).done).toBe(true);
      return;
    }
    expect(vi.mocked(createClaudeToolServer).mock.lastCall?.[0].toolSet.tools).toContainEqual(grantedTool);
    expect(await next()).toBe(connected.id);
    const input = native.capturedInput.mock.lastCall?.[0];
    expect(JSON.parse(input.message.content[0].text)).toMatchObject({
      preservedEmailDrafts: drafts, sendingRequiresSeparateApproval: true,
    });
    yield success(connected.id);
  }, state);
  expect(queries).toBe(2);
  expect(native.delivered.mock.calls.filter((call) => call[2] === connected.id)).toHaveLength(1);
  expect(native.dispatch).not.toHaveBeenCalled();
});

it("reopens the same suspended connection when authorization commits during catalog loading", async () => {
  const checkpoint = { id: "connect", name: "mcp__recruiting__request_connection", runId: "prior" };
  const state = new Map<string, unknown>([["deferred", checkpoint]]);
  const connected = {
    id: "authorized", kind: "cardAnswer", trigger: "user",
    payload: { toolCallId: checkpoint.id, runId: checkpoint.runId, result: { connected: true, app: "Calendar" } },
  };
  const connect = { name: "request_connection" };
  const granted = { name: "calendar_list" };
  native.connectorTools.mockImplementationOnce(() => {
    state.set("connectorAssignments", [{ serverId: "calendar", server: { revision: 2 } }]);
    return [connect];
  }).mockImplementationOnce(() => [connect, granted]);
  await worker([connected], async function* () {
    expect(vi.mocked(createClaudeToolServer).mock.lastCall?.[0].toolSet.tools).toContainEqual(granted);
    yield success(connected.id);
  }, state);
  expect(native.query).toHaveBeenCalledTimes(1);
  expect(native.delivered.mock.calls.filter((call) => call[2] === connected.id)).toHaveLength(1);
  expect(native.dispatch).not.toHaveBeenCalled();
});

it("reopens an idle session with the changed skill catalog before consuming the pending message", async () => {
  const input = { ...human, messageId: "typed" };
  native.skills = [{ id: "archived", name: "Review", readOnly: false, source: "user", description: "Review", content: "saved" }];
  native.currentSkills.mockImplementationOnce(async () => (native.skills = []));
  let attempts = 0;
  await worker([input], async function* (_stop, next, read) {
    if (++attempts === 1) {
      expect((await read()).done).toBe(true);
      return;
    }
    expect(native.query.mock.lastCall![0].options.skills).toEqual([]);
    yield success(await next());
  });
  expect(attempts).toBe(2);
  expect(native.delivered).toHaveBeenCalledTimes(1);
});

it("reconstructs the bound brief and currently assigned skill references without copying procedure bodies on compact", async () => {
  const product: SkillRecord = {
    name: "Role documents", description: "Documents", content: "PRIVATE BODY", source: "builtin", readOnly: true,
  };
  const privateSkill: SkillRecord = { ...product, id: "mine", revision: 3, source: "user", readOnly: false };
  native.skills = [product, privateSkill];
  const input = { ...human, messageId: "copy", payload: { forwarded: true, materialRef: "file-a", text: "Both jobs" } };
  const steer = { ...human, id: "adjust", messageId: "change" };
  await worker([input, steer], async function* (_stop, next) {
    const id = await next();
    const { hooks, skills } = native.query.mock.lastCall![0].options;
    const read = async () => {
      const output = await hooks.SessionStart[0].hooks[0]({ hook_event_name: "SessionStart", source: "compact", session_id: "native" });
      return output.hookSpecificOutput?.additionalContext ?? "";
    };
    const first = await read();
    expect(first).toContain("file-a");
    expect(first).toContain(skills[0]);
    expect(first).toContain(skills[1]);
    expect(first).not.toContain(product.content);
    yield { type: "system", subtype: "compact_boundary" };
    expect(await next()).toBe(steer.id);
    native.currentSkills.mockResolvedValue([product]);
    const second = await read();
    expect(second).toContain("file-a");
    expect(second).toContain(skills[0]);
    expect(second).not.toContain(skills[1]);
    const guard = hooks.PreToolUse.find((hook: { matcher: string }) => hook.matcher === "Skill");
    expect(await guard.hooks[0]({ hook_event_name: "PreToolUse", tool_input: { skill: skills[1] } }))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    yield { ...success(id), user_message_uuids: [id, steer.id] };
  });
});

it("rereads the current state for each SDK compaction even when two occur within seconds", async () => {
  let revision = 1;
  native.runFacts.mockImplementation(async () => [{ role: "user", content: "role revision " + revision }]);
  const input = { ...human, messageId: "typed" };
  await worker([input], async function* (_stop, next) {
    const id = await next();
    const { hooks } = native.query.mock.lastCall![0].options;
    for (revision of [2, 3]) {
      const args = { hook_event_name: "SessionStart", source: "compact", session_id: "native" };
      const partials = await Promise.all(hooks.SessionStart.map((rule: { hooks: ((e: object) => Promise<unknown>)[] }) => rule.hooks[0]!(args)));
      expect(partials[0].hookSpecificOutput.additionalContext).toContain("role revision " + revision);
      yield { type: "system", subtype: "compact_boundary" };
    }
    yield success(id);
  });
  expect(native.runFacts).toHaveBeenCalledTimes(3);
});

it("reads the run's facts again from the records when a compaction happens inside the run", async () => {
  // The facts reflect the records at the time they are read: the count moved during the run.
  let counted = 4;
  native.runFacts.mockImplementation(async () => [
    { role: "user", content: [{ type: "text", text: `Recruiter's words: find 15. Counted: ${counted}.` }] },
  ]);
  let afterCompaction: unknown;
  const typed = { ...human, messageId: "typed" };
  await worker([typed], async function* (_stop, next) {
    const id = await next();
    counted = 12;
    const { options } = native.query.mock.lastCall![0];
    const rule = options.hooks.SessionStart.find((r: { matcher?: string }) => r.matcher === "compact");
    afterCompaction = await rule.hooks[0]({ hook_event_name: "SessionStart", source: "compact", session_id: "native" });
    yield { ...success(id), total_cost_usd: 0.01 };
  });
  expect(afterCompaction).toEqual({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: "Recruiter's words: find 15. Counted: 12.",
    },
  });
});

it("re-adds long facts after a compaction in parts under the SDK's per-hook cap, nothing cut", async () => {
  // Stage 12-19: one 21.9 KB additionalContext became a file path and a 2 KB preview, so the
  // recruiter's words were gone after the compaction (hooks doc: 10,000 characters per hook).
  const words = Array.from({ length: 400 }, (_, i) => `- recruiter line ${i}: ${"x".repeat(60)}`).join("\n");
  native.runFacts.mockImplementation(async () => [{ role: "user", content: [{ type: "text", text: words }] }]);
  let outputs: { hookSpecificOutput?: { additionalContext: string } }[] = [];
  const typed = { ...human, messageId: "typed" };
  await worker([typed], async function* (_stop, next) {
    const id = await next();
    const { options } = native.query.mock.lastCall![0];
    const rules = options.hooks.SessionStart.filter((r: { matcher?: string }) => r.matcher === "compact");
    const event = { hook_event_name: "SessionStart", source: "compact", session_id: "native" };
    outputs = await Promise.all(rules.map((rule: { hooks: ((e: object) => Promise<never>)[] }) => rule.hooks[0]!(event)));
    yield { ...success(id), total_cost_usd: 0.01 };
  });
  const parts = outputs.flatMap((o) => (o.hookSpecificOutput ? [o.hookSpecificOutput.additionalContext] : []));
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.every((part) => part.length <= 10_000)).toBe(true);
  expect(parts.join("")).toBe(words);
  expect(native.runFacts).toHaveBeenCalledTimes(2);
});

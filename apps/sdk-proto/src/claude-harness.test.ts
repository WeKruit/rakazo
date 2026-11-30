import { setImmediate } from "node:timers/promises";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { claudeHarness } from "./claude-harness.ts";
import type { HarnessSessionInput } from "./harness.ts";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));
vi.mock("pg", () => ({
  Pool: class {
    async end() {}
  },
}));
vi.mock("./vendor/PostgresSessionStore.ts", () => ({
  PostgresSessionStore: class {
    async ensureSchema() {}
  },
}));

async function open() {
  let input!: AsyncIterator<SDKUserMessage>;
  let emit!: (message: Partial<SDKMessage> | null) => void;
  query.mockImplementation(({ prompt }) => {
    input = prompt[Symbol.asyncIterator]();
    return {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const message = await new Promise<Partial<SDKMessage> | null>((r) => {
            emit = r;
          });
          if (!message) return;
          yield message;
        }
      },
      close() {
        emit(null);
      },
    };
  });
  const session = await claudeHarness.open({
    cwd: "/tmp",
    model: "offline",
    sessionId: "test",
    plugins: [],
    mcp: {},
  } as unknown as HarnessSessionInput);
  return {
    session,
    input,
    result: async (message: Partial<SDKMessage>) => {
      emit(message);
      await setImmediate();
    },
  };
}
function observe(promise: Promise<void>) {
  let state = "pending";
  void promise.then(
    () => {
      state = "resolved";
    },
    (error: Error) => {
      state = error.message;
    },
  );
  return () => state;
}
describe("Claude streaming input completion receipts", () => {
  it("settles only the consumed UUIDs, including messages merged into the same turn", async () => {
    const { session, input, result } = await open();
    try {
      const a = observe(session.send("A"));
      const first = (await input.next()).value;
      const b = observe(session.send("B"));
      const c = observe(session.send("C"));
      await result({ type: "result", subtype: "success", is_error: false });
      expect([a(), b(), c()]).toEqual(["pending", "pending", "pending"]);
      await result({
        type: "result",
        subtype: "success",
        is_error: false,
        user_message_uuid: first.uuid,
      });
      expect([a(), b(), c()]).toEqual(["resolved", "pending", "pending"]);
      const second = (await input.next()).value;
      const third = (await input.next()).value;
      expect(new Set([first.uuid, second.uuid, third.uuid]).size).toBe(3);
      await result({
        type: "result",
        subtype: "success",
        is_error: false,
        user_message_uuid: first.uuid,
      });
      expect([b(), c()]).toEqual(["pending", "pending"]);
      await result({
        type: "result",
        subtype: "success",
        is_error: false,
        user_message_uuid: third.uuid,
        user_message_uuids: [second.uuid, third.uuid],
      });
      expect([b(), c()]).toEqual(["resolved", "resolved"]);
    } finally {
      await session.close();
    }
  });

  it("rejects the failed turn even when its result subtype is success, and keeps the next send pending", async () => {
    const { session, input, result } = await open();
    try {
      const a = observe(session.send("A")),
        b = observe(session.send("B"));
      const first = (await input.next()).value,
        second = (await input.next()).value;
      await result({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "upstream failure",
        user_message_uuid: first.uuid,
      });
      expect(a()).toContain("upstream failure");
      expect(b()).toBe("pending");
      await result({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        errors: ["too many turns"],
        user_message_uuid: second.uuid,
      });
      expect(b()).toContain("too many turns");
    } finally {
      await session.close();
    }
  });

  it("rejects consumed and unread submissions on a session-level error, even without an assistant error frame", async () => {
    const { session, input, result } = await open();
    try {
      const a = observe(session.send("A"));
      await input.next();
      const b = observe(session.send("B"));
      await result({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["startup failure"],
      });
      expect(a()).toContain("startup failure");
      expect(b()).toContain("startup failure");
      expect((await input.next()).done).toBe(true);
      await expect(session.send("C")).rejects.toThrow("startup failure");
    } finally {
      await session.close();
    }
  });
});

describe("normal Claude recruiting peer transport", () => {
  it("authorizes only the account lead and its open role, and waits for the actual receiving result", async () => {
    const { allowedRecruitingPeer, observeNativePeers } = await import("./harness.ts");
    const lead = "kruit-space-a", role = "role-database-1", other = "role-database-2";
    const active = vi.fn(async (id: string) => id === "database-1");
    const received = vi.fn();
    const observer = observeNativePeers((from, to) => allowedRecruitingPeer(lead, from, to, active), received);
    const main = observer.endpoint(lead, "/account-a"), peer = observer.endpoint(role, "/account-a");
    const archived = observer.endpoint(other, "/account-a");
    main.started(82); peer.started(91); archived.started(97);
    expect(await main.sending("foreign", "kruit-space-b", "wrong")).toBe(false);
    expect(await main.sending("alias", "Engineer", "two display names collide")).toBe(false);
    expect(await main.sending("closed", other, "archived")).toBe(false);
    expect(await archived.sending("closed-source", lead, "archived response")).toBe(false);
    expect(await peer.sending("sibling", other, "forbidden")).toBe(false);
    expect(await main.sending("t1", role, "Update the brief.")).toBe(true);
    const waiting = observe(observer.settle(500));
    await setImmediate();
    expect(waiting()).toBe("pending");
    expect(await peer.sending("t2", lead, "Saved the revised brief.")).toBe(true);
    peer.received("Update the brief.", 82);
    await setImmediate();
    expect(waiting()).toBe("pending");
    main.received("Saved the revised brief.", 91);
    await setImmediate();
    expect(waiting()).toBe("resolved");
    expect(received.mock.calls.map(([r]) => r.id)).toEqual(["t1","t2"]);
  });

  it.each([
    ["correct", undefined], ["correct", 333], ["another body", 101],
  ] as const)("rejects a receiver result that cannot be tied to the sender and exact bytes", async (body, pid) => {
    const { observeNativePeers } = await import("./harness.ts");
    const record = vi.fn();
    const observer = observeNativePeers(async () => true, record);
    const sender = observer.endpoint("sender", "a"), recipient = observer.endpoint("receiver", "a");
    sender.started(101); recipient.started(202);
    expect(await sender.sending("t1", "receiver", "correct")).toBe(true);
    recipient.received(body, pid);
    await expect(observer.settle(50)).rejects.toThrow("did not match");
    expect(record).not.toHaveBeenCalled();
  });
});

describe("peer handoff content at the recipient", () => {
  it("keeps successful transport, original words, file contents and the later selection distinct", async () => {
    const { auditPeerMaterials } = await import("./harness.ts");
    const request = { required: true, parts: [
      {kind: "words" as const, text: "Please draft for Casey. Do not contact her until I approve.", at: 5},
      {kind: "filename" as const, text: "brief.pdf", at: 5},
      {kind: "fileContent" as const, text: "Casey selected Seattle, not Austin.", at: 5},
      {kind: "choice" as const, text: "Platform, not Payments", at: 12},
    ] };
    const receipt = { id: "summary", to: "role-db-id", from: "lead", verifiedPid: 91, sentAt: 15,
      body: "Draft for Casey. See brief.pdf." };
    const early = { ...receipt, id: "before-answer", sentAt: 6, body: request.parts.map(p => p.text).join("\n") };
    const [summary] = auditPeerMaterials("lead", [receipt, early], [request]);
    expect(summary?.wholeRequestReceipts).toEqual([]);
    expect(summary?.parts.find(p => p.kind === "choice")?.recipientReceipts).toEqual([]);
    expect(summary?.parts.find(p => p.kind === "filename")?.recipientReceipts).toContain("summary");
    const full = { ...early, id: "after-answer", sentAt: 16 };
    expect(auditPeerMaterials("lead", [receipt, early, full], [request])[0]?.wholeRequestReceipts).toEqual(["after-answer"]);
  });
});

it("settles folded native replies on the recipient's completed SDK turn and counts idle receipts once", async () => {
  const { observePeerTurn } = await import("./claude-harness.ts");
  const received = vi.fn();
  const observe = observePeerTurn({ received } as never);
  const origin = {kind:"peer", body:"Actual reply", verifiedPeerPid:37};
  observe({type:"user", uuid:"u", origin} as never);
  observe({type:"assistant", message:{content:[]}} as never);
  expect(received).not.toHaveBeenCalled();
  observe({type:"result", subtype:"success", is_error:false, uuid:"result-1"} as never);
  observe({type:"user", uuid:"v", origin} as never);
  observe({type:"result", subtype:"success", is_error:false, uuid:"result-2", origin} as never);
  expect(received.mock.calls).toEqual([
    ["Actual reply", 37, {mechanism:"mergedUserReplay", resultId:"result-1", replayId:"u"}],
    ["Actual reply", 37, {mechanism:"resultOrigin", resultId:"result-2", replayId:"v"}],
  ]);
});

it("credits the delegated upload only for the receiving role's matching SDK tool result", async () => {
  const { auditPeerMaterials, observeNativePeers } = await import("./harness.ts");
  const { observeSourceReads } = await import("./claude-harness.ts");
  const source = { words: "开岗，保留  空格。", filename: "JD.pdf", fileContent: "line 1\r\nline 2，end" };
  const id = "a0000000-0000-4000-8000-000000000001";
  const request = { artifactId: id, parts: Object.entries(source).map(([kind,text]) => ({kind: kind as keyof typeof source, text, at: 1})) };
  const receipt = { id: "sender-tool", from: "lead", to: "role-a", body: `Read source:${id}`, sentAt: 2, verifiedPid: 12 };
  const reads: import("./harness.ts").SourceRead[] = [];
  const peer = observeNativePeers(async () => true, () => {});
  const lead = peer.endpoint("lead","scope");
  lead.started(12); peer.endpoint("role-a","scope").started(13); peer.endpoint("role-b","scope").started(14);
  expect(peer.sourceActions("lead", "role-a", id, [])).toEqual([]);
  await lead.sending(receipt.id, receipt.to, receipt.body);
  expect(peer.sourceActions("lead", "role-a", id, [])).toEqual([receipt.id]);
  expect(peer.sourceActions("lead", "role-b", id, [])).toEqual([]);
  await lead.sending("another-send", receipt.to, receipt.body);
  expect(peer.sourceActions("lead", "role-a", id, [])).toEqual([receipt.id,"another-send"]);
  const read = observeSourceReads("role-a", r => reads.push(r));
  const called = {type:"assistant", message:{content:[{type:"tool_use",name:"mcp__plugin_kruit-recruiting_recruiting__artifact_read",id:"read-tool",input:{artifactId:id}}]}} as never;
  const output = (toolId: string, fileContent = source.fileContent) => ({type:"user",message:{content:[{type:"tool_result",tool_use_id:toolId,content:[{type:"text",text:JSON.stringify({ artifactId:id,delegationId:receipt.id,...source,fileContent })}]}]}} as never);
  read(called); read(output("other-tool")); expect(reads).toHaveLength(0);
  read(output("read-tool",source.fileContent.replace("，",",")));
  const coverage = (data: typeof reads) => auditPeerMaterials("lead",[receipt],[request],data)[0]!;
  expect(coverage(reads).wholeRequestReceipts).toEqual([]);
  read(called); read(output("read-tool"));
  expect(coverage(reads).wholeRequestReceipts).toEqual([receipt.id]);
  expect(coverage(reads.map(r => ({...r,role:"role-b"}))).wholeRequestReceipts).toEqual([]);
  expect(coverage(reads.map(r => ({...r,delegationId:"other-action"}))).wholeRequestReceipts).toEqual([]);
  expect(coverage(reads).sourceReads.at(-1)?.fields.fileContent?.utf8Bytes).toBe(Buffer.byteLength(source.fileContent));
});

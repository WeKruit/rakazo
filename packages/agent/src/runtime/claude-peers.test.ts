import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Prisma, type PrismaClient } from "@rakazo/db"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles"
import { submitConversationInput } from "@rakazo/domain/conversations";
import { afterEach, expect, it, vi } from "vitest";
import { peerBodyHash, recordSupervisorInput } from "./claude-peer-inbox.js";
import { openClaudePeer, selectRecruiterSource } from "./claude-peers.js";

vi.mock("@rakazo/domain/conversations", async (actual) => ({
  ...(await actual<typeof import("@rakazo/domain/conversations")>()),
  submitConversationInput: vi.fn(async () => ({ sessionId: "role-session", inputId: "in", seq: 1 })),
}));

it("binds a confirmed handoff to the authenticated original that opened its decision card", () => {
  const approval = { messageId: "card-answer", originalRequestId: "role-request" };
  const other = { messageId: "other-role-request" };
  expect(selectRecruiterSource(approval, undefined, "role-request")).toBe(approval);
  const active = new Map([
    [other.messageId, other],
    [approval.messageId, approval],
  ]);
  expect(selectRecruiterSource(other, active, "role-request")).toBe(approval);
  expect(selectRecruiterSource(other, active, "card-answer")).toBe(approval);
  expect(selectRecruiterSource(other, active, "other-role-request")).toBe(other);
  expect(selectRecruiterSource(other, active, "unrelated")).toBeUndefined();
  expect(selectRecruiterSource(other, active)).toBeUndefined();
  // A recruiter message that steered a turn begun by a role's report is that turn's source.
  const steered = { messageId: "make-az-nice-to-have" };
  expect(selectRecruiterSource(undefined, new Map([[steered.messageId, steered]]))).toBe(steered);
  expect(selectRecruiterSource(undefined, undefined)).toBeUndefined();
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.reverse()) await close();
  cleanup.length = 0;
});

async function fixture() {
  const dataDir = await mkdtemp(
    join(process.platform === "darwin" ? "/tmp" : tmpdir(), "kruit-peer-"),
  );
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const actor = { spaceId: "space", userId: "recruiter" },
    role = { id: "pl", title: "Platform", sourceThreadId: "role-thread", sourceThread: { groupId: "role-group" } };
  const message = {
    id: "some-message",
    role: "user",
    botId: null,
    clientNonce: null,
    blocks: [{ kind: "text", text: "  原话\n  第二行  " }],
  };
  const earlierInput = vi.fn(async (): Promise<{ id: string; sessionId: string } | null> => null);
  const prisma = {
    $queryRaw: vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>().mockResolvedValue([]),
    bot: { findFirst: vi.fn(async () => ({ name: "Kruit", spawnKey: "recruiting:owner:main" })) },
    thread: {
      findFirst: vi.fn(async ({ where }) =>
        where.id === "lead-thread"
          ? {
              groupId: recruitingGlobalGroupId({ spaceId: where.spaceId, userId: where.userId }),
              activeRecruitingRoleId: null,
            }
          : { groupId: "role-group", activeRecruitingRoleId: role.id },
      ),
    },
    recruitingRole: { findFirst: vi.fn(async () => role), findMany: vi.fn(async () => [role]) },
    chatGroup: { findFirst: vi.fn(async () => ({ thread: { id: "lead-thread" } })) },
    conversationSession: {
      createMany: vi.fn(async () => ({ count: 0 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: "saved-role-session" })),
    },
    message: {
      findMany: vi.fn(async () => [message]),
      findFirst: vi.fn(async (): Promise<Pick<typeof message, "id" | "blocks"> | null> => ({ id: "local-source", blocks: message.blocks })),
    },
    $transaction: vi.fn(async (fn) =>
      fn({
        $queryRaw: vi.fn(async () => []),
        message: { ...prisma.message, findUnique: vi.fn(async () => ({ id: "local-source" })) },
        sessionInput: { findFirst: earlierInput },
      }),
    ),
  };
  const wake = vi.fn<(_: string) => Promise<void>>(async () => {});
  const open = (threadId: string, userId = actor.userId) =>
    openClaudePeer({
      ...actor,
      userId,
      botId: "bot",
      threadId,
      dataDir,
      runtimeDir: join(dataDir, "run"),
      wake,
      prisma: prisma as unknown as PrismaClient,
    });
  return { open, wake, role, message, prisma, earlierInput };
}

it("does not start a restore transaction if the run stopped during the archived role read", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  const controller = new AbortController();
  f.prisma.recruitingRole.findFirst.mockImplementationOnce(async () => {
    controller.abort();
    return { ...f.role, revision: 1 };
  });
  await expect(lead.restoreRole(f.role.id, { id: "run", signal: controller.signal }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(f.prisma.$transaction).not.toHaveBeenCalled();
});

it("delivers role updates with source evidence and without appending the private ledger", async () => {
  const f = await fixture();
  const role = await f.open("role-thread");
  const note = "The role description was updated.";
  const excerpt = { messageId: "source", quote: "delivery experience" };
  f.prisma.$queryRaw.mockResolvedValueOnce([excerpt]);
  const body = await role.sourceFor("kruit", note);
  expect(body).toContain(note);
  expect(body).toContain(JSON.stringify(excerpt));
  expect(body).not.toContain("USD");
  expect(body).not.toContain("settledUsd");
  f.prisma.$queryRaw.mockClear();
  await expect(role.sourceFor("role-other", note)).rejects.toThrow("outside");
  expect(f.prisma.$queryRaw).not.toHaveBeenCalled();
});

it("wakes the chosen idle role and authenticates the OS process in the same account", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread"),
    role = await f.open("role-thread"),
    foreign = await f.open("lead-thread", "other");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  cleanup.push(async () => {
    child.kill();
  });
  await lead.started(process.pid);
  f.wake.mockImplementationOnce(async () => {
    await role.started(child.pid!);
  });
  // The host can know a PID before the SDK has set up a peer socket.
  await expect(lead.prepareSend("role-pl", AbortSignal.timeout(160))).rejects.toMatchObject({
    name: "AbortError",
  });
  const sessions = join(role.configDir, "sessions");
  const sockets = join(role.runtimeDir, "cc-socks");
  await Promise.all([mkdir(sessions, { recursive: true }), mkdir(sockets, { recursive: true })]);
  const socket = join(sockets, String(child.pid) + ".sock");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await writeFile(
    join(sessions, String(child.pid) + ".json"),
    JSON.stringify({
      pid: child.pid,
      name: "role-pl",
      sessionId: role.nativeSessionId,
      messagingSocketPath: socket,
    }),
  );
  expect(await lead.prepareSend("role-pl")).toBe(true);
  expect(f.wake).toHaveBeenCalledWith("saved-role-session");
  expect(await role.verifiedOrigin(process.pid)).toBe("kruit");
  expect(await lead.verifiedOrigin(child.pid)).toBe("role-pl");
  expect(await foreign.verifiedOrigin(child.pid)).toBeUndefined();
  expect(await lead.prepareSend("role-unknown")).toBe(false);
  expect(await role.prepareSend("role-pl")).toBe(false);
  await role.closed();
  expect(await lead.verifiedOrigin(child.pid)).toBeUndefined();
  expect((await stat(lead.runtimeDir)).mode & 0o777).toBe(0o700);
  await lead.closed();
});
it("does not submit or wake a role when stopped while waiting for its thread lock", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  const controller = new AbortController();
  vi.mocked(submitConversationInput).mockClear();
  f.prisma.$transaction.mockImplementationOnce(async run => run({
    $queryRaw: async () => { controller.abort(); return []; },
    sessionInput: { findFirst: f.earlierInput },
  }));
  await expect(lead.deliverRecruiterMessage(
    "role-pl", "handoff", { messageId: "request" }, controller.signal,
  )).rejects.toMatchObject({ name: "AbortError" });
  expect(submitConversationInput).not.toHaveBeenCalled();
  expect(f.wake).not.toHaveBeenCalled();
  await lead.closed();
});

it("gives every recruiter message Kruit forwards to a role as the recruiter's own message, like the opening (round J 12-09)", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  const source = { messageId: f.message.id };
  vi.mocked(submitConversationInput).mockClear();
  // No copy of the recruiter's words in the role: nothing is delivered this way.
  f.prisma.message.findFirst.mockResolvedValueOnce(null as never);
  expect(await lead.deliverRecruiterMessage("role-pl", "handoff", source)).toBeUndefined();
  expect(submitConversationInput).not.toHaveBeenCalled();
  // Working or idle (no card waiting): the role's copy of the recruiter's words is its input, so
  // the role's turn acts for that message, as for the opening request.
  f.prisma.message.findFirst.mockResolvedValueOnce({ id: "copied-words", blocks: f.message.blocks });
  expect(await lead.deliverRecruiterMessage("role-pl", "handoff", source)).toEqual({ inputId: "in", submitted: true });
  expect(f.prisma.message.findFirst).toHaveBeenLastCalledWith({
    where: {
      threadId: "role-thread",
      clientNonce: expect.stringContaining(f.message.id),
      role: "user",
      botId: null,
    },
    select: { id: true, blocks: true },
  });
  expect(submitConversationInput).toHaveBeenCalledWith(
    expect.anything(),
    { spaceId: "space", userId: "recruiter", threadId: "role-thread", botId: "bot" },
    { kind: "message", trigger: "user", messageId: "copied-words", payload: { text: "handoff", forwarded: true } },
  );
  expect(f.wake).toHaveBeenCalledWith("role-session");
  // A repeated send of the same message is the delivery already made.
  vi.mocked(submitConversationInput).mockClear();
  f.prisma.message.findFirst.mockResolvedValueOnce({ id: "copied-words", blocks: f.message.blocks });
  f.earlierInput.mockResolvedValueOnce({ id: "in", sessionId: "role-session" });
  expect(await lead.deliverRecruiterMessage("role-pl", "changed note", source)).toEqual({ inputId: "in", submitted: false });
  expect(f.earlierInput).toHaveBeenLastCalledWith({
    where: { messageId: "copied-words", session: { threadId: "role-thread", botId: "bot" } },
    select: { id: true, sessionId: true },
  });
  expect(submitConversationInput).not.toHaveBeenCalled();
  // A role conversation never forwards this way.
  const role = await f.open("role-thread");
  expect(await role.deliverRecruiterMessage("kruit", "handoff", source)).toBeUndefined();
});

it("cites the scoped recruiter originals in consumption order, excluding unverified IDs", async () => {
  const f = await fixture();
  const role = await f.open("role-thread");
  const first = f.message;
  const second = { ...first, id: "second" };
  f.prisma.message.findMany.mockResolvedValueOnce([second, first]);
  const ids = [first.id, second.id, "foreign"];
  const body = await role.sourceFor("kruit", "Update", { messageId: first.id }, ids);
  expect(body).toContain("Internal update to Kruit");
  expect(body).not.toContain("published report");
  expect(f.prisma.message.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: { in: ids }, threadId: "role-thread", role: "user", botId: null, externalTranscriptFor: null },
  }));
  expect(JSON.parse(body.split("\n\n").at(-1)!).recruiterRequests.map((x: { messageId: string }) => x.messageId))
    .toEqual([first.id, second.id]);
});

it("relays the actual recruiter's cross-role audit request from the sending role", async () => {
  const f = await fixture();
  const role = await f.open("role-thread");
  const words = "Check Gmail for anything addressed to hiring-lead@example.test, including drafts and Sent. Confirm Admin got zero emails across both roles. Don't send anything.";
  const source = { ...f.message, blocks: [{ kind: "text", text: words }] };
  f.prisma.message.findMany.mockResolvedValueOnce([source]);
  const body = await role.sourceFor("kruit", "Please check the other roles.", { messageId: source.id });
  expect(body).toContain(JSON.stringify({ messageId: source.id, text: words }));
  expect(f.prisma.message.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: { in: [source.id] }, threadId: "role-thread", role: "user", botId: null, externalTranscriptFor: null },
  }));
  f.prisma.message.findMany.mockResolvedValueOnce([]);
  expect(await role.sourceFor("kruit", "A role update.", { messageId: "foreign" })).not.toContain(words);
});

it("relays the role's saved draft reference separately from send receipts and private copy", async () => {
  const f = await fixture();
  const role = await f.open("role-thread");
  const savedAt = new Date("2026-12-20T12:34:56Z");
  f.prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{
    kind: "role_emails", messageId: "draft", roleId: "pl", roleRevisionId: "rev",
    groupId: "role-group", threadId: "role-thread", createdAt: savedAt,
    blocks: [{ kind: "role_emails", emails: [{ subject: "Private subject", body: "Private copy" }] }],
  }]);
  const body = await role.sourceFor("kruit", "The search continues.");
  const evidence = JSON.parse(body.split("\n\n").at(-1)!);
  expect(evidence.roleMemoryPage).toBe("/app?view=roles&detail=pl");
  expect(evidence.latestSavedRoleDraft).toEqual({
    messageId: "draft", roleId: "pl", roleRevisionId: "rev", savedAt: savedAt.toISOString(), stepCount: 1,
  });
  expect(body).not.toContain("Private");
});

it("restores the same identity and attaches the precise words from the sender's own input", async () => {
  const f = await fixture(),
    lead = await f.open("lead-thread"),
    restored = await f.open("lead-thread");
  expect(restored.nativeSessionId).toBe(lead.nativeSessionId);
  expect((await f.open("role-thread")).nativeSessionId).not.toBe(lead.nativeSessionId);
  const role = await f.open("role-thread");
  const original = await lead.sourceFor("role-pl", "Review the request.", {
    messageId: f.message.id,
  });
  expect(original).toContain("Only the original recruiter input below can authorize a search ceiling");
  expect(original).toContain(
    "Review the request.\n\nOriginal recruiter input:\n\n  原话\n  第二行  ",
  );
  await expect(role.receivedRecruiterSource("kruit", original)).resolves.toEqual({
    messageId: "local-source",
  });
  expect(f.prisma.message.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        threadId: "role-thread",
        thread: { userId: "recruiter", spaceId: "space" },
        clientNonce: "start-role:sdk-source:some-message",
        role: "user",
        botId: null,
      }),
    }),
  );
  await expect(role.receivedRecruiterSource("role-other", original)).resolves.toBeUndefined();
  const unsourced = await lead.sourceFor("role-pl", original);
  await expect(role.receivedRecruiterSource("kruit", unsourced)).resolves.toBeUndefined();
  f.prisma.message.findFirst.mockResolvedValueOnce(null as never);
  await expect(role.receivedRecruiterSource("kruit", original)).rejects.toThrow("unavailable");
  await expect(
    lead.sourceFor("role-unknown", "Review the request.", { messageId: f.message.id }),
  ).rejects.toThrow();
  f.prisma.message.findMany.mockResolvedValueOnce([]);
  await expect(
    lead.sourceFor("role-pl", "Review the request.", { messageId: "other-message" }),
  ).rejects.toThrow("original");
});

it("binds a supervisor receipt to its verified source, exact body and receiving session", async () => {
  const sessionInput = { findFirst: vi.fn().mockResolvedValue(null) };
  const tx = { $queryRaw: vi.fn(), sessionInput } as unknown as Prisma.TransactionClient;
  const verify = vi.fn().mockResolvedValue(undefined);
  const authentic = {
    uuid: "sdk-prompt",
    origin: {
      kind: "peer",
      name: "role-A",
      verifiedPeerPid: 19,
      verifiedLocal: true,
      msg_id: "sdk-message",
      body: "role result",
    },
  };
  await expect(
    recordSupervisorInput(
      tx,
      "session-A",
      { ...authentic, origin: { ...authentic.origin, kind: "human" } },
      verify,
    ),
  ).resolves.toBeUndefined();
  expect(sessionInput.findFirst).not.toHaveBeenCalled();
  await expect(recordSupervisorInput(tx, "session-A", authentic, verify)).rejects.toThrow(
    "does not belong",
  );
  expect(verify).toHaveBeenCalledWith(19);
  expect(sessionInput.findFirst).toHaveBeenCalledWith({
    where: {
      sessionId: "session-A",
      payload: { path: ["nativePeer", "id"], equals: "sdk-message" },
    },
  });
  sessionInput.findFirst.mockResolvedValueOnce({
    payload: { nativePeer: { sender: "role-B" }, text: "role result" },
  });
  await expect(recordSupervisorInput(tx, "session-A", authentic, verify)).rejects.toThrow(
    "conflicts",
  );
  sessionInput.findFirst.mockResolvedValueOnce({
    payload: { nativePeer: { sender: "role-A" }, text: "another result" },
  });
  await expect(recordSupervisorInput(tx, "session-A", authentic, verify)).rejects.toThrow(
    "conflicts",
  );
});

it.each([
  ["call-a", "stored-input"],
  ["call-b", "new-input"],
] as const)("uses the original SDK call to distinguish identical replies (%s)", async (callId, expected) => {
  const body = "Done";
  const stored = {
    id: "stored-input",
    payload: {
      text: body,
      nativePeer: { id: "msg-a", sourceSession: "role-session", sourceRun: "role-run", sender: "role-A", sourceCall: "call-a" },
    },
  };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "new-input", seq: 2 }]),
    sessionInput: {
      findFirst: vi.fn().mockResolvedValueOnce(null).mockImplementationOnce(({ where }) =>
        where.AND.some(({ payload }: { payload: { path: string[]; equals: string } }) =>
          payload.path.at(-1) === "sourceCall" && payload.equals !== "call-a") ? null : stored),
      findUniqueOrThrow: vi.fn(async () => ({ id: "new-input" })),
    },
    sessionValue: {
      findFirst: vi.fn().mockResolvedValue({
        sessionId: "role-session",
        value: { runId: "role-run", replyAddress: "kruit", callId, outgoingHash: peerBodyHash(body) },
      }),
    },
  };
  const frame = {
    uuid: "new-prompt",
    origin: {
      kind: "peer",
      name: "role-A",
      verifiedPeerPid: 4,
      verifiedLocal: true,
      msg_id: "new-message",
      body,
    },
  };
  const received = await recordSupervisorInput(tx as unknown as Prisma.TransactionClient, "session-A", frame, async () => ({
    title: "role-A", threadId: "role-thread", nativeSessionId: "native",
  }));
  expect(received?.id).toBe(expected);
  expect(tx.$queryRaw).toHaveBeenCalledTimes(callId === "call-a" ? 1 : 2);
});

it("binds the role receipt to the original in the receiving conversation only", async () => {
  const query = vi.fn().mockResolvedValue([{ id: "input", seq: 1 }]);
  const tx = {
    $queryRaw: query,
    sessionInput: { findFirst: async () => null, findUniqueOrThrow: async () => ({ id: "input" }) },
    sessionValue: { findFirst: async () => ({
      sessionId: "role-session", value: { runId: "role-run", sourceMessageId: "copy", callId: "call-b", receipt: "msg-b" },
    }) },
    message: { findFirst: vi.fn().mockResolvedValueOnce({ clientNonce: "start-role:sdk-source:recruiter-input" })
      .mockResolvedValueOnce({ id: "recruiter-input" }) },
  };
  await recordSupervisorInput(tx as unknown as Prisma.TransactionClient, "kruit-session", {
    uuid: "prompt",
    type: "user",
    promptId: "hook-prompt",
    origin: { kind: "peer", name: "role-A", verifiedPeerPid: 4, verifiedLocal: true, msg_id: "msg-b", body: "Done" },
  }, async () => ({ title: "role-A", threadId: "role-thread", nativeSessionId: "native" }));
  expect(query.mock.calls.at(-1)).toContain("recruiter-input");
  expect(JSON.stringify(query.mock.calls.at(-1))).toContain("hook-prompt");
  expect(tx.message.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({
    id: "recruiter-input", thread: { conversationSessions: { some: { id: "kruit-session" } } },
  }) }));
});

it("hands a newly opened role the recruiter's original request at once (round G 12-09)", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  f.prisma.message.findFirst.mockResolvedValue({ id: "copied-words", blocks: f.message.blocks });
  vi.mocked(submitConversationInput).mockClear();
  const delivered = await lead.deliverOpening(
    { address: "role-pl", threadId: "role-thread", groupId: "role-group" },
    { messageId: "some-message" },
  );
  expect(delivered).toEqual({ inputId: "in", submitted: true });
  const [, scope, input] = vi.mocked(submitConversationInput).mock.calls[0] ?? [];
  expect(scope).toEqual({ spaceId: "space", userId: "recruiter", threadId: "role-thread", botId: "bot" });
  expect(input).toMatchObject({ kind: "message", trigger: "user", messageId: "copied-words" });
  expect((input as { payload: { text: string } }).payload.text).toContain("原话");
  expect((input as { payload: { text: string } }).payload.text).toContain("this role's part");
  expect(f.wake).toHaveBeenCalledWith("role-session");
});

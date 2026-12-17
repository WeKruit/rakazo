import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Prisma,
  type PrismaClient,
  recruitingGlobalGroupId,
  submitConversationInput,
} from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import { recordSupervisorInput } from "./claude-peer-inbox.js";
import { openClaudePeer, selectRecruiterSource } from "./claude-peers.js";

vi.mock("@rakazo/db", async (actual) => ({
  ...(await actual<typeof import("@rakazo/db")>()),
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
    user: { findUniqueOrThrow: vi.fn(async () => ({ email: "ordinary@example.com" })) },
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
      findFirst: vi.fn(async () => ({ id: "local-source" })),
    },
    $transaction: vi.fn(async (fn) =>
      fn({
        $queryRaw: vi.fn(async () => []),
        message: { findUnique: vi.fn(async () => ({ id: "local-source" })) },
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
it("gives every recruiter message Kruit forwards to a role as the recruiter's own message, like the opening (round J 12-09)", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  const source = { messageId: "recruiter-words" };
  vi.mocked(submitConversationInput).mockClear();
  // No copy of the recruiter's words in the role: nothing is delivered this way.
  f.prisma.message.findFirst.mockResolvedValueOnce(null as never);
  expect(await lead.deliverRecruiterMessage("role-pl", "handoff", source)).toBeUndefined();
  expect(submitConversationInput).not.toHaveBeenCalled();
  // Working or idle (no card waiting): the role's copy of the recruiter's words is its input, so
  // the role's turn acts for that message, as for the opening request.
  f.prisma.message.findFirst.mockResolvedValueOnce({ id: "copied-words" });
  expect(await lead.deliverRecruiterMessage("role-pl", "handoff", source)).toBe("in");
  expect(f.prisma.message.findFirst).toHaveBeenLastCalledWith({
    where: {
      threadId: "role-thread",
      clientNonce: expect.stringContaining("recruiter-words"),
      role: "user",
      botId: null,
    },
    select: { id: true },
  });
  expect(submitConversationInput).toHaveBeenCalledWith(
    expect.anything(),
    { spaceId: "space", userId: "recruiter", threadId: "role-thread", botId: "bot" },
    { kind: "message", trigger: "user", messageId: "copied-words", payload: { text: "handoff", forwarded: true } },
  );
  expect(f.wake).toHaveBeenCalledWith("role-session");
  // A repeated send of the same message is the delivery already made.
  vi.mocked(submitConversationInput).mockClear();
  f.prisma.message.findFirst.mockResolvedValueOnce({ id: "copied-words" });
  f.earlierInput.mockResolvedValueOnce({ id: "in", sessionId: "role-session" });
  expect(await lead.deliverRecruiterMessage("role-pl", "handoff", source)).toBe("in");
  expect(f.earlierInput).toHaveBeenLastCalledWith({
    where: { messageId: "copied-words", session: { threadId: "role-thread", botId: "bot" } },
    select: { id: true, sessionId: true },
  });
  expect(submitConversationInput).not.toHaveBeenCalled();
  // A role conversation never forwards this way.
  const role = await f.open("role-thread");
  expect(await role.deliverRecruiterMessage("kruit", "handoff", source)).toBeUndefined();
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
    where: { id: source.id, threadId: "role-thread", role: "user", botId: null, externalTranscriptFor: null },
  }));
  f.prisma.message.findMany.mockResolvedValueOnce([]);
  expect(await role.sourceFor("kruit", "A role update.", { messageId: "foreign" })).not.toContain(words);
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

it("hands a newly opened role the recruiter's original request at once (round G 12-09)", async () => {
  const f = await fixture();
  const lead = await f.open("lead-thread");
  f.prisma.message.findFirst.mockResolvedValue({ id: "copied-words" });
  vi.mocked(submitConversationInput).mockClear();
  const delivered = await lead.deliverOpening(
    { address: "role-pl", threadId: "role-thread", groupId: "role-group" },
    { messageId: "some-message" },
  );
  expect(delivered).toBe("in");
  const [, scope, input] = vi.mocked(submitConversationInput).mock.calls[0] ?? [];
  expect(scope).toEqual({ spaceId: "space", userId: "recruiter", threadId: "role-thread", botId: "bot" });
  expect(input).toMatchObject({ kind: "message", trigger: "user", messageId: "copied-words" });
  expect((input as { payload: { text: string } }).payload.text).toContain("原话");
  expect(f.wake).toHaveBeenCalledWith("role-session");
});

it("requires a live lease on every disposable actor open, even after a successful check", async () => {
  const f = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "gateway-"));
  const actors = join(dir, "stage-model-acceptance", "actors");
  const marker = join(actors, createHash("sha256").update("recruiter").digest("hex"));
  const local = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", local);
  vi.stubEnv("MODAL_ENVIRONMENT", "test");
  vi.stubEnv("DATA_DIR", dir);
  try {
    expect((await f.open("role-thread")).stageGateway).toBeUndefined();
    f.prisma.user.findUniqueOrThrow.mockResolvedValue({
      email: "kruit-sim-tab-qa-1900000000000-aaaaaaaaaaaaaaaa@example.com",
    });
    await mkdir(actors, { recursive: true });
    const route = { port: 13009, token: "b".repeat(64), tabCap: 8, started: Date.now() };
    await writeFile(marker, JSON.stringify(route));
    const peer = await f.open("role-thread");
    expect(peer.stageGateway?.baseUrl).toBe("http://127.0.0.1:13009");
    await peer.stageGateway?.reserveReplyCheck?.();
    expect(local).toHaveBeenLastCalledWith("http://127.0.0.1:13009/lease-reply-check",
      expect.objectContaining({ method: "POST", headers: { "x-api-key": route.token }, redirect: "error" }));
    local.mockResolvedValueOnce(new Response(null, { status: 402 }));
    await expect(peer.stageGateway?.reserveReplyCheck?.()).rejects.toThrow(/lease/);
    await rm(marker);
    await expect(f.open("role-thread")).rejects.toThrow(/enrollment/);
    await writeFile(marker, JSON.stringify({ ...route, started: Date.now() - 46 * 60_000 }));
    await expect(f.open("role-thread")).rejects.toThrow(/enrollment/);
    await writeFile(marker, JSON.stringify({ ...route, tabCap: undefined }));
    await expect(f.open("role-thread")).rejects.toThrow(/enrollment/);
    await writeFile(marker, JSON.stringify(route));
    local.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(f.open("role-thread")).rejects.toThrow(/lease/);
    vi.stubEnv("DATA_DIR", "");
    await expect(f.open("role-thread")).rejects.toThrow(/enrollment/);
    vi.stubEnv("MODAL_ENVIRONMENT", "main");
    expect((await f.open("role-thread")).stageGateway).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

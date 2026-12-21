import { parseBackgroundJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { SenderSetupPending } from "./instantly-senders.js";
import {
  armSendingMailboxWait,
  SENDING_MAILBOX_POLL_MS,
  sendingMailboxUnclearPrompt,
  waitForSendingMailbox,
} from "./sending-mailbox-wait.js";

const now = Date.parse("2026-11-30T20:00:00Z");
const email = "outreach@product.test";
const payload = {
  runId: "run-1",
  roleId: null,
  sourceMessageId: null,
  threadId: "thread",
  botId: "kruit",
  serverId: "mail",
  email,
  since: new Date(now - 60_000).toISOString(),
};

function fixture(
  options: {
    usable?: boolean;
    woken?: boolean;
    member?: boolean;
    unclear?: boolean;
    senderEmail?: string;
  } = {},
) {
  const submitted: Array<{ kind: string; payload: { text: string; wakeKey?: string } }> = [];
  const tx = {
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    run: { findFirst: vi.fn(async () => null) },
    sessionInput: { findFirst: vi.fn(async () => (options.woken ? { id: "input" } : null)) },
    conversationSession: { createMany: vi.fn(async () => ({ count: 1 })) },
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      submitted.push({ kind: String(values[3]), payload: JSON.parse(String(values[5])) });
      return [{ id: "input", seq: submitted.length }];
    }),
  };
  const prisma = {
    thread: {
      findUnique: vi.fn(async () => ({
        id: "thread",
        spaceId: "space",
        userId: "user",
        botId: null,
        groupId: "group",
      })),
    },
    chatGroupMember: {
      findFirst: vi.fn(async () => (options.member === false ? null : { botId: "kruit" })),
    },
    run: { findFirst: vi.fn(async () => ({ id: "run-1", threadId: "thread" })) },
    botMcpServer: {
      findFirst: vi.fn(async () => ({ server: { id: "mail", revision: 3 } })),
    },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };
  const events = { wakeSessions: vi.fn(async (_ids: Iterable<string>) => undefined) };
  const calls: Array<{ tool: string; args: unknown; context: { botId?: string; runId?: string } }> =
    [];
  const connector = {
    async *execute(call: { tool: string; args: unknown }, context: { botId?: string }) {
      calls.push({ ...call, context });
      if (options.unclear) {
        yield { type: "error" as const, message: "provider status unavailable" };
        return;
      }
      yield {
        type: "result" as const,
        data: {
          structuredContent: {
            result: {
              senders: [
                {
                  email: options.senderEmail ?? email,
                  usable: options.usable ?? false,
                  state: "provisioning",
                },
              ],
            },
          },
        },
      };
    },
  };
  return {
    deps: {
      prisma: prisma as unknown as PrismaClient,
      jobs,
      events,
      connector: connector as never,
    },
    prisma,
    jobs,
    events,
    calls,
    submitted,
    tx,
  };
}

describe("sending mailbox wait", () => {
  it("tracks only the original role's free order through delivery and activation", async () => {
    const state = { usable: false, unclear: false, senderEmail: "other@product.test" };
    const f = fixture(state);
    const order = { createdAt: new Date(now), status: "pending", email: null as string | null };
    const findUnique = vi.fn(async () => order);
    const count = vi.fn(async () => 1);
    Object.assign(f.prisma, {
      accountMailboxOrder: { findUnique },
      sendingMailboxAssignment: { count },
    });
    f.prisma.run.findFirst.mockResolvedValue({
      id: "run-1", threadId: "thread", thread: { activeRecruitingRoleId: "role" },
    } as never);
    await armSendingMailboxWait(f.deps, {
      spaceId: "space", userId: "user", botId: "kruit", runId: "run-1",
    }, "mail", undefined, now);
    expect(f.jobs.enqueue).toHaveBeenCalledTimes(1);
    const [[job]] = f.jobs.enqueue.mock.calls as unknown as [[{ payload: unknown }]];
    const parsed = parseBackgroundJob("sending_mailbox.wait", job.payload);
    if (parsed.name !== "sending_mailbox.wait") throw new Error();
    const wait = parsed.payload;
    expect(wait).toMatchObject({
      runId: "run-1", roleId: "role", freeOrder: { userId: "user", createdAt: order.createdAt.toISOString() },
    });
    expect(wait).not.toHaveProperty("email");
    expect(() => parseBackgroundJob("sending_mailbox.wait", { ...wait, email })).toThrow();
    const poll = () => waitForSendingMailbox(f.deps, wait, now);
    await poll();
    expect(f.jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(f.prisma.run.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "run-1", botId: "kruit", userId: "user", spaceId: "space", threadId: "thread",
        status: { notIn: ["cancelled", "failed"] }, stopKind: null,
        thread: { activeRecruitingRole: { id: "role", userId: "user", spaceId: "space", archivedAt: null } },
      }),
    }));
    expect(f.calls).toHaveLength(0);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_pack: { userId: "user", pack: 0 } },
    }));
    order.email = email;
    for (const status of ["released", "failed", "simulated", "cancelled"]) {
      order.status = status;
      await poll();
    }
    expect(f.jobs.enqueue).toHaveBeenCalledTimes(2);
    order.status = "delivered";
    order.createdAt = new Date(now + 1);
    await poll();
    order.createdAt = new Date(now);
    count.mockResolvedValueOnce(0);
    await poll();
    expect(f.calls).toHaveLength(0);
    state.usable = true;
    await poll();
    state.senderEmail = email;
    state.usable = false;
    await poll();
    expect(f.submitted).toHaveLength(0);
    state.usable = true;
    state.unclear = true;
    await poll();
    state.unclear = false;
    f.prisma.run.findFirst.mockResolvedValueOnce(null as never);
    await poll();
    findUnique.mockResolvedValueOnce(order).mockResolvedValueOnce({ ...order, status: "released" });
    await poll();
    expect(f.submitted).toHaveLength(0);
    await poll();
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]?.payload.wakeKey).toBe(`sending-mailbox:${email}:active`);
  });

  it("drops an ordinary wait when its original run stops during the read", async () => {
    const f = fixture({ usable: true });
    f.prisma.run.findFirst.mockResolvedValueOnce({ id: "run-1", threadId: "thread" })
      .mockResolvedValueOnce(null as never);
    await waitForSendingMailbox(f.deps, { ...payload, roleId: "role" }, now);
    expect(f.calls).toHaveLength(1);
    expect(f.submitted).toEqual([]);
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("does not wake on a connection revoked during the provider read", async () => {
    const f = fixture({ usable: true });
    f.prisma.botMcpServer.findFirst.mockResolvedValueOnce({ server: { id: "mail", revision: 3 } })
      .mockResolvedValueOnce(null as never);
    await waitForSendingMailbox(f.deps, payload, now);
    expect(f.calls).toHaveLength(1);
    expect(f.submitted).toEqual([]);
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("does not rebind an old run to a new role or a stopped delegation", async () => {
    const f = fixture();
    const context = { spaceId: "space", userId: "user", botId: "kruit", runId: "run-1" };
    const run = {
      id: "run-1", threadId: "thread", thread: { activeRecruitingRoleId: "new" },
      sourceMessage: { id: "request", threadId: "thread", clientNonce: null },
    };
    f.prisma.run.findFirst.mockResolvedValueOnce({
      ...run, initialRecruitingRoleRevision: { roleId: "old" },
    } as never).mockResolvedValue(run);
    const childJob = { findFirst: vi.fn().mockResolvedValue({
      parentThreadId: "parent", parentBotId: "lead", status: "stopped",
    }) };
    Object.assign(f.prisma, { childJob });
    await armSendingMailboxWait(f.deps, context, "mail", email, now);
    await waitForSendingMailbox(f.deps, {
      ...payload, sourceMessageId: "request", roleId: "new",
      originThreadId: "parent", originBotId: "lead",
    }, now);
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("a send refused for a mailbox not active yet arms one wait for its conversation", async () => {
    const f = fixture();
    await armSendingMailboxWait(
      f.deps,
      { spaceId: "space", userId: "user", botId: "kruit", runId: "run-1" },
      "mail",
      email,
      now,
    );
    expect(f.jobs.enqueue).toHaveBeenCalledWith({
      name: "sending_mailbox.wait",
      payload: { ...payload, since: new Date(now).toISOString() },
      replaceKey: `sending_mailbox.wait:thread:run-1:${email}`,
      keepExisting: true,
      availableAt: new Date(now + SENDING_MAILBOX_POLL_MS),
    });
  });

  it("reads the mailbox through the account's own sender read and waits while it is not active", async () => {
    const f = fixture({ usable: false });
    await waitForSendingMailbox(f.deps, payload, now);
    expect(f.calls).toMatchObject([
      {
        tool: "native_instantly_ensure_sender",
        args: { operation: "read" },
        context: { botId: "kruit", runId: "run-1" },
      },
    ]);
    expect(f.submitted).toEqual([]);
    expect(f.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "sending_mailbox.wait",
        payload,
        availableAt: new Date(now + SENDING_MAILBOX_POLL_MS),
      }),
    );
  });

  it("tells the conversation once, as a follow-up, when the mailbox is active", async () => {
    const f = fixture({ usable: true });
    await waitForSendingMailbox(f.deps, payload, now);
    expect(f.submitted).toEqual([
      {
        kind: "followUp",
        payload: expect.objectContaining({
          internal: true,
          wakeKey: `sending-mailbox:${email}:active`,
          text: expect.stringContaining(email),
        }),
      },
    ]);
    expect(f.events.wakeSessions).toHaveBeenCalledTimes(1);
    expect(f.jobs.enqueue).not.toHaveBeenCalled();

    const again = fixture({ usable: true, woken: true });
    await waitForSendingMailbox(again.deps, payload, now);
    expect(again.submitted).toEqual([]);
    expect(again.events.wakeSessions).not.toHaveBeenCalled();
  });

  it("stops when the agent left the conversation or the wait is too old", async () => {
    const gone = fixture({ usable: true, member: false });
    await waitForSendingMailbox(gone.deps, payload, now);
    const old = fixture({ usable: true });
    await waitForSendingMailbox(
      old.deps,
      { ...payload, since: new Date(now - 15 * 24 * 60 * 60_000).toISOString() },
      now,
    );
    for (const f of [gone, old]) {
      expect(f.calls).toEqual([]);
      expect(f.submitted).toEqual([]);
      expect(f.jobs.enqueue).not.toHaveBeenCalled();
    }
  });

  it("wakes the originating conversation when a newly provisioned address is active", async () => {
    const f = fixture({ usable: true, senderEmail: "Outreach@product.test" });
    f.prisma.thread.findUnique.mockImplementation((async (query: { where: { id: string } }) => ({
      id: query.where.id,
      spaceId: "space",
      userId: "user",
      botId: null,
      groupId: "group",
    })) as never);
    f.prisma.run.findFirst.mockResolvedValue({
      id: "run-1", threadId: "worker-thread",
      sourceMessage: { id: "source", threadId: "worker-thread", clientNonce: null },
    } as never);
    Object.assign(f.prisma, { childJob: {
      findFirst: async () => ({ parentThreadId: "origin-thread", parentBotId: "kruit" }),
    } });
    await waitForSendingMailbox(
      f.deps,
      {
        ...payload,
        sourceMessageId: "source",
        threadId: "worker-thread",
        originThreadId: "origin-thread",
        originBotId: "kruit",
      },
      now,
    );
    expect(f.tx.thread.updateMany).toHaveBeenCalledWith({
      where: { id: "origin-thread", spaceId: "space" },
      data: { nextEventSeq: { increment: 0 } },
    });
    expect(f.submitted[0]?.payload.wakeKey).toBe(`sending-mailbox:${email}:active`);
    expect(f.calls.every((call) => call.tool === "native_instantly_ensure_sender")).toBe(true);
  });

  it("uses the exact child request for an inactive send and a pending sender read", async () => {
    const f = fixture();
    f.prisma.run.findFirst.mockResolvedValue({
      id: "run-1",
      threadId: "thread",
      sourceMessage: { id: "request", threadId: "thread", clientNonce: "job-request:1" },
    } as never);
    const childJob = {
      findFirst: vi.fn(async () => ({ parentThreadId: "origin", parentBotId: "lead" })),
    };
    Object.assign(f.prisma, { childJob });
    const context = { spaceId: "space", userId: "user", botId: "kruit", runId: "run-1" };
    for (const sender of [
      new SenderSetupPending(email, new Error("read timeout")),
      { state: "added", email, usable: false },
      { state: "added", email, usable: true },
    ])
      await armSendingMailboxWait(f.deps, context, "mail", sender, now);
    const setup = { payload: { serverId: "mail", runId: "run-1" } };
    expect(f.jobs.enqueue.mock.calls).toMatchObject([[setup], [setup]]);
    await armSendingMailboxWait(f.deps, context, "mail", email, now);
    await armSendingMailboxWait(
      f.deps,
      context,
      "mail",
      {
        senders: [
          { email, usable: false },
          { email: "ready@product.test", usable: true },
        ],
        pending: [
          { email: email.toUpperCase(), state: "setup_pending" },
          { email: "pending@product.test", state: "setup_pending" },
        ],
      },
      now,
    );
    expect(childJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: "space",
          userId: "user",
          childThreadId: "thread",
          childBotId: "kruit",
          messageIds: { has: "request" },
        }),
      }),
    );
    expect(f.jobs.enqueue.mock.calls).toMatchObject(
      [email, email, email, email, "pending@product.test"].map((address) => [
        {
          replaceKey: `sending_mailbox.wait:origin:run-1:${address}`,
          payload: {
            email: address,
            threadId: "thread",
            botId: "kruit",
            originThreadId: "origin",
            originBotId: "lead",
          },
        },
      ]),
    );
  });

  it("binds a provisioned sender to the verified Kruit copy, never just its nonce", async () => {
    const f = fixture();
    f.prisma.run.findFirst.mockResolvedValue({
      id: "run-1",
      threadId: "thread",
      sourceMessage: {
        id: "copy",
        threadId: "thread",
        clientNonce: "start-role:sdk-source:original",
      },
    } as never);
    const event = {
      findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "forward" }),
    };
    const message = { findFirst: vi.fn().mockResolvedValue({ threadId: "home" }) };
    Object.assign(f.prisma, { event, message });
    const context = { spaceId: "space", userId: "user", botId: "kruit", runId: "run-1" };
    const provision = { email, state: "setup_pending" };
    await armSendingMailboxWait(f.deps, context, "mail", provision, now);
    await armSendingMailboxWait(f.deps, context, "mail", provision, now);
    expect(message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "original",
          role: "user",
          botId: null,
          thread: expect.objectContaining({
            spaceId: "space",
            userId: "user",
            groupId: expect.stringMatching(/^recruiting-global-/),
          }),
        }),
      }),
    );
    expect(f.jobs.enqueue.mock.calls).toMatchObject([
      [{ replaceKey: `sending_mailbox.wait:thread:run-1:${email}` }],
      [
        {
          replaceKey: `sending_mailbox.wait:home:run-1:${email}`,
          payload: { runId: "run-1", originThreadId: "home", originBotId: "kruit" },
        },
      ],
    ]);
  });

  it("never combines an incomplete delegation with the worker bot or wakes a different account", async () => {
    for (const target of [
      { originThreadId: "home" },
      { originBotId: "lead" },
      { originThreadId: "foreign", originBotId: "lead" },
      { originThreadId: "unrelated", originBotId: "lead" },
    ]) {
      const f = fixture({ usable: true });
      f.prisma.thread.findUnique.mockImplementation((async ({
        where: { id },
      }: {
        where: { id: string };
      }) => ({
        id,
        userId: id === "foreign" ? "other" : "user",
        spaceId: "space",
        botId: null,
        groupId: "group",
      })) as never);
      await waitForSendingMailbox(f.deps, { ...payload, ...target }, now);
      expect(f.submitted).toEqual([]);
      expect(f.events.wakeSessions).not.toHaveBeenCalled();
    }
  });

  it("a poll does not start another wait on the latest run or a different mailbox", async () => {
    const f = fixture();
    await waitForSendingMailbox(f.deps, payload, now);
    await armSendingMailboxWait(
      f.deps,
      f.calls[0]!.context as never,
      "mail",
      { senders: [{ email: "other@product.test", usable: false }] },
      now,
    );
    expect(f.jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("surfaces an unclear mailbox and does not send again", async () => {
    const f = fixture({ unclear: true });
    await waitForSendingMailbox(f.deps, payload, now);
    expect(f.submitted).toEqual([
      {
        kind: "followUp",
        payload: expect.objectContaining({
          text: sendingMailboxUnclearPrompt(email),
          wakeKey: `sending-mailbox:${email}:unconfirmed`,
        }),
      },
    ]);
    expect(f.jobs.enqueue).toHaveBeenCalledTimes(1);
    expect(f.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "sending_mailbox.wait" }),
    );
    expect(f.calls).toEqual([
      expect.objectContaining({
        tool: "native_instantly_ensure_sender",
        args: { operation: "read" },
      }),
    ]);
    const again = fixture({ unclear: true, woken: true });
    await waitForSendingMailbox(again.deps, payload, now);
    expect(again.submitted).toEqual([]);
    expect(again.events.wakeSessions).not.toHaveBeenCalled();
  });
});

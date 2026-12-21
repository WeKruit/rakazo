import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  armSendingMailboxWait,
  SENDING_MAILBOX_POLL_MS,
  sendingMailboxUnclearPrompt,
  waitForSendingMailbox,
} from "./sending-mailbox-wait.js";

const now = Date.parse("2026-11-30T20:00:00Z");
const email = "outreach@product.test";
const payload = {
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
      replaceKey: `sending_mailbox.wait:thread:${email}`,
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
    await waitForSendingMailbox(
      f.deps,
      {
        ...payload,
        threadId: "worker-thread",
        originThreadId: "origin-thread",
        originBotId: "kruit",
        provisioned: true,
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

  it("arms a wait for a newly provisioned address, not only an inactive send", async () => {
    const f = fixture();
    await armSendingMailboxWait(
      f.deps,
      { spaceId: "space", userId: "user", botId: "kruit", runId: "run-1" },
      "mail",
      email,
      now,
      { provisioned: true, originThreadId: "origin-thread", originBotId: "kruit" },
    );
    expect(f.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          provisioned: true,
          originThreadId: "origin-thread",
          originBotId: "kruit",
        }),
      }),
    );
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

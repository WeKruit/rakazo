import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  armEmailLookupWait,
  emailLookupResultPrompt,
  emailLookupUnclearPrompt,
  EMAIL_LOOKUP_POLL_MS,
  waitForEmailLookup,
} from "./email-lookup-wait.js";

const now = Date.parse("2026-12-20T12:00:00Z");
const payload = {
  threadId: "origin-thread",
  botId: "role-bot",
  spaceId: "space",
  userId: "user",
  effectId: "lookup-1",
  since: new Date(now - 1000).toISOString(),
};

function fixture(status: string, result: unknown = null) {
  const submitted: Array<{ kind: string; payload: { text: string; wakeKey?: string } }> = [];
  const tx = {
    thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
    run: { findFirst: vi.fn(async () => null) },
    sessionInput: { findFirst: vi.fn(async () => null) },
    conversationSession: { createMany: vi.fn(async () => ({ count: 1 })) },
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      submitted.push({ kind: String(values[3]), payload: JSON.parse(String(values[5])) });
      return [{ id: "input", seq: 1 }];
    }),
  };
  const prisma = {
    thread: {
      findFirst: vi.fn(async () => ({
        id: "origin-thread",
        spaceId: "space",
        userId: "user",
        botId: null,
        groupId: "group",
      })),
    },
    chatGroupMember: { findFirst: vi.fn(async () => ({ botId: "role-bot" })) },
    externalEffect: { findFirst: vi.fn(async () => ({ status, result })) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };
  const events = { wakeSessions: vi.fn(async () => undefined) };
  return {
    deps: { prisma: prisma as unknown as PrismaClient, jobs, events },
    jobs,
    events,
    submitted,
    tx,
  };
}

describe("delayed email lookup wakes the originating conversation", () => {
  it("arms one wait for the conversation that asked", async () => {
    const jobs = { enqueue: vi.fn(async () => undefined) };
    await armEmailLookupWait(
      { jobs },
      {
        threadId: "origin-thread",
        botId: "role-bot",
        spaceId: "space",
        userId: "user",
        effectId: "lookup-1",
      },
      now,
    );
    expect(jobs.enqueue).toHaveBeenCalledWith({
      name: "email_lookup.wait",
      payload: { ...payload, since: new Date(now).toISOString() },
      replaceKey: "email_lookup.wait:lookup-1",
      keepExisting: true,
      availableAt: new Date(now + EMAIL_LOOKUP_POLL_MS),
    });
  });

  it("reports a stored result once and does not start another lookup", async () => {
    const stored = {
      structuredContent: {
        people: [
          { emails: [], lookups: [{ outcome: "failed" }, { outcome: "skipped" }] },
        ],
      },
    };
    const f = fixture("completed", stored);
    await waitForEmailLookup(f.deps, payload, now);
    expect(f.submitted[0]?.payload.text).toBe(emailLookupResultPrompt(stored));
    expect(f.submitted[0]?.payload.text).toContain("No email could be found online.");
    expect(f.submitted[0]?.payload.wakeKey).toBe("email-lookup:lookup-1:completed");
    expect(f.tx.thread.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "origin-thread" }) }),
    );
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
    expect(f.events.wakeSessions).toHaveBeenCalledTimes(1);
  });

  it("surfaces an unclear lookup and does not send or look up again", async () => {
    const f = fixture("unknown");
    await waitForEmailLookup(f.deps, payload, now);
    expect(f.submitted[0]?.payload.text).toBe(emailLookupUnclearPrompt());
    expect(f.jobs.enqueue).not.toHaveBeenCalled();
    expect(f.events.wakeSessions).toHaveBeenCalledTimes(1);
    const waiting = fixture("executing");
    await waitForEmailLookup(waiting.deps, payload, now);
    expect(waiting.submitted).toEqual([]);
    expect(waiting.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "email_lookup.wait", payload }),
    );
  });
});

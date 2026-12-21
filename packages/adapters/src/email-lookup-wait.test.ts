import { connectorReadDone } from "@rakazo/agent/tools/connector-steps";
import { boundDirectApprovalRequest } from "@rakazo/core";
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
    externalEffect: {
      findFirst: vi.fn(async () => ({
        status,
        result,
        request: boundDirectApprovalRequest(
          {
            connectorId: "mcp",
            resourceId: "server",
            resourceRevision: 1,
            toolName: "native_find_emails",
          },
          {},
          "__rakazoCatalogTool",
        ),
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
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

  it("reads the paid job until terminal and saves the final receipt before waking its thread", async () => {
    const person = {
      name: "Ada",
      linkedin_url: "https://linkedin.com/in/ada",
      emails: [],
      lookups: [{ source: 1, outcome: "pending", job: "job-1" }],
    };
    const stored = {
      structuredContent: { people: [person], summary: { paid_lookups: 1, still_looking: 1 } },
    };
    const f = fixture("completed", stored);
    let finished = false;
    const execute = vi.fn(async function* () {
      yield {
        type: "result" as const,
        data: finished
          ? {
              structuredContent: {
                people: [
                  {
                    ...person,
                    emails: [{ address: "ada@example.test", type: "work", status: "valid" }],
                    lookups: [{ source: 1, outcome: "found" }],
                  },
                ],
              },
            }
          : stored,
      };
    });
    const deps = { ...f.deps, connector: { execute } };
    await waitForEmailLookup(deps, payload, now);
    expect(f.submitted).toEqual([]);
    expect(f.jobs.enqueue).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ route: expect.objectContaining({ resourceId: "server" }) }),
      expect.objectContaining({ contactLookupJobs: new Map([["linkedin:/in/ada", "job-1"]]) }),
    );
    finished = true;
    await waitForEmailLookup(deps, payload, now + EMAIL_LOOKUP_POLL_MS);
    expect(f.deps.prisma.externalEffect.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          run: expect.objectContaining({ threadId: payload.threadId, userId: payload.userId }),
        }),
      }),
    );
    expect(f.deps.prisma.externalEffect.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          result: expect.objectContaining({
            structuredContent: expect.objectContaining({
              summary: expect.objectContaining({ paid_lookups: 1, found: 1 }),
            }),
          }),
        },
      }),
    );
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]?.payload.text).toContain("1 with an address");
  });

  it("arms the same durable wait after an agent lookup, including the original role", async () => {
    const f = fixture("completed");
    const done = connectorReadDone(f.deps as never);
    const scope = {
      threadId: payload.threadId,
      botId: payload.botId,
      userId: payload.userId,
      spaceId: payload.spaceId,
      roleId: "role-a",
    };
    const call = { scope, operationId: "operation" } as never;
    const tool = {
      name: "mcp__contacts__find_emails",
      route: { connectorId: "mcp", resourceId: "srv", toolName: "native_find_emails" },
    };
    const raw = {
      structuredContent: { people: [{ lookups: [{ outcome: "pending", job: "paid-id" }] }] },
    };
    await done(call, tool, payload.effectId, raw, raw);
    expect(f.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "email_lookup.wait",
        payload: expect.objectContaining({ ...scope, effectId: payload.effectId }),
      }),
    );
    await done(call, tool, payload.effectId, { structuredContent: { people: [] } }, null);
    expect(f.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("reports a stored result once and does not start another lookup", async () => {
    const stored = {
      structuredContent: {
        people: [{ emails: [], lookups: [{ outcome: "failed" }, { outcome: "skipped" }] }],
      },
    };
    const f = fixture("completed", stored);
    await waitForEmailLookup(f.deps, payload, now);
    expect(f.submitted[0]?.payload.text).toBe(emailLookupResultPrompt(stored));
    expect(f.submitted[0]?.payload.text).toContain("1 unconfirmed");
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

it("separates failed, pending, genuinely empty and limited results in a mixed wake", () => {
  const people = ["failed", "pending", "not_found", "skipped"].map((outcome) => ({
    emails: [], lookups: [{ outcome }],
  }));
  expect(emailLookupResultPrompt({
    structuredContent: { people, summary: { over_monthly_limit: ["Sam"] } },
  })).toContain("1 still running, 1 searched without a match, 2 unconfirmed, 1 over the monthly limit");
});

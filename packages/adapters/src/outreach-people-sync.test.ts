import { describe, expect, it, vi } from "vitest";
import {
  armListedCampaignSyncs,
  outreachPersonFromLead,
  syncOutreachPeople,
} from "./outreach-people-sync.js";

const weekdays = {
  status: 1,
  campaign_schedule: {
    schedules: [
      {
        name: "Weekdays",
        timing: { from: "09:00", to: "17:00" },
        days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
        timezone: "America/Chicago",
      },
    ],
  },
};

describe("outreachPersonFromLead", () => {
  it("reads each person's state from the mail service's own lead fields", () => {
    const sent = "2026-12-11T15:00:00.000Z";
    expect(
      outreachPersonFromLead(
        { email: "a@x.test", timestamp_last_contact: sent, email_reply_count: 1 },
        weekdays,
      ),
    ).toMatchObject({ status: "replied", lastSentAt: new Date(sent) });
    expect(outreachPersonFromLead({ email: "b@x.test", status: -1 }, weekdays)?.status).toBe(
      "bounced",
    );
    expect(outreachPersonFromLead({ email: "c@x.test", status: -2 }, weekdays)?.status).toBe(
      "unsubscribed",
    );
    expect(
      outreachPersonFromLead(
        { email: "d@x.test", status: 1, timestamp_last_contact: sent },
        weekdays,
      )?.status,
    ).toBe("sent");
    expect(outreachPersonFromLead({ email: "e@x.test", status: 3 }, weekdays)?.status).toBe(
      "stopped",
    );
    expect(
      outreachPersonFromLead({ email: "f@x.test", status: 1 }, { ...weekdays, status: 2 })?.status,
    ).toBe("paused");
    expect(outreachPersonFromLead({ status: 1 }, weekdays)).toBeNull();
  });

  it("gives a waiting person the next time the sending hours open", () => {
    // Saturday noon in Chicago: the weekday window next opens Monday 09:00 Chicago (15:00 UTC).
    const person = outreachPersonFromLead(
      { email: "w@x.test", status: 1 },
      weekdays,
      new Date("2026-12-12T18:00:00.000Z"),
    );
    expect(person).toMatchObject({
      status: "waiting",
      nextAt: new Date("2026-12-14T15:00:00.000Z"),
    });
    // Inside the window it goes out now: no later time to show.
    expect(
      outreachPersonFromLead(
        { email: "w@x.test", status: 1 },
        weekdays,
        new Date("2026-12-14T16:00:00.000Z"),
      ),
    ).toMatchObject({ status: "waiting", nextAt: null });
  });
});

describe("syncOutreachPeople", () => {
  const payload = { userId: "u1", spaceId: "s1", roleCampaignId: "rc1" };
  const prisma = {
    recruitingRoleCampaign: {
      findFirst: vi.fn(async () => ({ mcpServerId: "m1", campaignId: "c1", roleId: "r1" })),
    },
    botMcpServer: {
      findFirst: vi.fn(async () => ({ botId: "b1", server: { id: "m1", revision: 1 } })),
    },
  };
  const failing = (status?: number) => ({
    async *execute() {
      yield { type: "error" as const, message: "read failed", ...(status ? { status } : {}) };
    },
  });

  it("stops without retrying when the mail service no longer has the campaign", async () => {
    const jobs = { enqueue: vi.fn() };
    await expect(
      syncOutreachPeople(
        { prisma: prisma as never, jobs, connector: failing(404) as never },
        payload,
      ),
    ).resolves.toBeUndefined();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("fails other reads so the job queue retries them", async () => {
    await expect(
      syncOutreachPeople(
        { prisma: prisma as never, jobs: { enqueue: vi.fn() }, connector: failing(500) as never },
        payload,
      ),
    ).rejects.toThrow("read failed");
  });

  it("reads a campaign the role lists from the bound CRM, which has no binding row", async () => {
    const executeRaw = vi.fn(async () => 1);
    const reads: string[] = [];
    const connector = {
      async *execute(call: { tool: string; args: Record<string, unknown> }) {
        reads.push(`${call.tool}:${call.args.campaign_id}`);
        yield {
          type: "result" as const,
          data: {
            structuredContent: {
              result: call.tool.endsWith("get_campaign")
                ? { status: 3 }
                : {
                    items: [{ email: "a@x.test", timestamp_last_contact: "2026-12-01T10:00:00Z" }],
                  },
            },
          },
        };
      },
    };
    const findFirst = vi.fn();
    await syncOutreachPeople(
      {
        prisma: {
          ...prisma,
          recruitingRoleCampaign: { findFirst },
          $executeRaw: executeRaw,
        } as never,
        jobs: { enqueue: vi.fn() },
        connector: connector as never,
      },
      { userId: "u1", spaceId: "s1", mcpServerId: "m1", campaignId: "crm-c", roleId: "r1" },
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(reads).toEqual([
      "native_instantly_get_campaign:crm-c",
      "native_instantly_list_leads:crm-c",
    ]);
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("armListedCampaignSyncs", () => {
  const now = new Date("2026-12-13T03:00:00Z");
  const actor = { userId: "u1", spaceId: "s1" };
  const listed = [
    { roleId: "r1", serverId: "m1", campaignId: "fresh" },
    { roleId: "r1", serverId: "m1", campaignId: "stale" },
    { roleId: "r1", serverId: "m1", campaignId: "never" },
    // Listed from the CRM: it names the CRM connection, so it reads through the mail connection.
    { roleId: "r2", serverId: "crm1", campaignId: "imported", crm: true },
    { roleId: "r1", serverId: null, campaignId: "no-mailbox" },
  ];
  const prisma = {
    $queryRaw: vi.fn(async () => [
      { campaign_id: "fresh", observed_at: new Date(now.getTime() - 60_000) },
      { campaign_id: "stale", observed_at: new Date(now.getTime() - 60 * 60_000) },
    ]),
    botMcpServer: { findFirst: vi.fn(async () => ({ botId: "b1", server: { id: "mail1" } })) },
  };

  it("queues one pass for each listed campaign not observed within the pass interval", async () => {
    const jobs = { enqueue: vi.fn() };
    await armListedCampaignSyncs({ prisma: prisma as never, jobs }, actor, listed, now);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([
      { userId: "u1", spaceId: "s1", roleId: "r1", mcpServerId: "m1", campaignId: "stale" },
      { userId: "u1", spaceId: "s1", roleId: "r1", mcpServerId: "m1", campaignId: "never" },
      { userId: "u1", spaceId: "s1", roleId: "r2", mcpServerId: "mail1", campaignId: "imported" },
    ]);
    expect(jobs.enqueue.mock.calls[0]![0]).toMatchObject({
      replaceKey: "recruiting_outreach.sync:m1:stale",
      keepExisting: true,
    });
  });

  it("never fails the page read", async () => {
    const jobs = { enqueue: vi.fn(async () => Promise.reject(new Error("queue down"))) };
    await expect(
      armListedCampaignSyncs({ prisma: prisma as never, jobs }, actor, listed, now),
    ).resolves.toBeUndefined();
  });
});

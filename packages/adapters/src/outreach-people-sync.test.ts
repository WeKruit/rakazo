import { describe, expect, it, vi } from "vitest";
import {
  armStaleRoleCampaigns,
  outreachPersonFromLead,
  restoreHoursAfterSentNow,
  stopFollowUpsAfterFirst,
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
});

describe("stopFollowUpsAfterFirst", () => {
  it("stops a person's follow-ups once their first email is seen sent, and only theirs", async () => {
    // Stage 12-20: "stop their follow-ups" before Ada's first email went out removed her, so the
    // first email never went out. The stop now waits on the role for that email.
    const prisma = {
      botMcpServer: { findFirst: vi.fn(async () => ({ botId: "b1", server: { id: "m1", revision: 1 } })) },
    };
    const write = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({}));
    await stopFollowUpsAfterFirst(
      prisma as never,
      { userId: "u1", spaceId: "s1" },
      { mcpServerId: "m1", roleId: "r1", state: { stopAfterFirst: ["ada@x.test", "leo@x.test"] } },
      [
        { email: "Ada@x.test", lastSentAt: new Date("2026-12-20T03:00:00Z") },
        { email: "leo@x.test", lastSentAt: null },
      ] as never,
      write,
    );
    expect(write.mock.calls.map(([, args]) => args)).toEqual([
      { email: "ada@x.test", scope: "role", role_id: "r1" },
    ]);
    expect((prisma.botMcpServer.findFirst.mock.calls as unknown[][])[0]![0]).toMatchObject({
      where: { OR: [{ allowAllTools: true }, { allowedTools: { array_contains: ["pause_campaign"] } }] },
    });
  });
});

describe("restoreHoursAfterSentNow", () => {
  it("puts the role's hours back once everyone sent now has been emailed", async () => {
    // op-set 12-20: after a send-now the schedule stayed open to any time, so follow-ups went out
    // on weekends and the role's "follow-ups go on weekdays" was false.
    const prisma = {
      botMcpServer: { findFirst: vi.fn(async () => ({ botId: "b1", server: { id: "m1", revision: 1 } })) },
    };
    const write = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({}));
    const row = (sentNow: string[]) => ({
      mcpServerId: "m1",
      roleId: "r1",
      state: { heldHours: { hours: "weekdays_9_to_5" }, sentNow },
    });
    const people = [
      { email: "Ada@x.test", lastSentAt: new Date("2026-12-20T03:00:00Z") },
      { email: "leo@x.test", lastSentAt: null },
    ] as never;
    await restoreHoursAfterSentNow(prisma as never, { userId: "u1", spaceId: "s1" }, row(["ada@x.test", "leo@x.test"]), people, write);
    expect(write).not.toHaveBeenCalled();
    await restoreHoursAfterSentNow(prisma as never, { userId: "u1", spaceId: "s1" }, row(["ada@x.test"]), people, write);
    expect(write.mock.calls).toEqual([["ensure_role_campaign", { role_id: "r1" }, expect.anything()]]);
  });
});

describe("armStaleRoleCampaigns", () => {
  const now = new Date("2026-12-13T03:00:00Z");
  const actor = { userId: "u1", spaceId: "s1" };
  const prisma = { $queryRaw: vi.fn(async () => [{ id: "rc-stale" }, { id: "rc-never" }]) };

  it("queues one pass for each of the account's sends not observed within the pass interval", async () => {
    const jobs = { enqueue: vi.fn() };
    await armStaleRoleCampaigns({ prisma: prisma as never, jobs }, actor, now);
    expect(jobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([
      { userId: "u1", spaceId: "s1", roleCampaignId: "rc-stale" },
      { userId: "u1", spaceId: "s1", roleCampaignId: "rc-never" },
    ]);
    expect(jobs.enqueue.mock.calls[0]![0]).toMatchObject({
      replaceKey: "recruiting_outreach.sync:rc-stale",
      keepExisting: true,
    });
  });

  it("never fails the page read", async () => {
    const jobs = { enqueue: vi.fn(async () => Promise.reject(new Error("queue down"))) };
    await expect(
      armStaleRoleCampaigns({ prisma: prisma as never, jobs }, actor, now),
    ).resolves.toBeUndefined();
  });
});

import type { RecruitingCorrespondence, RecruitingRoleCampaign } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { OverviewReads } from "./recruiting-overview.js";
import {
  campaignStages,
  crmReplied,
  mergeOverviewRole,
  streamRecruitingOverview,
} from "./recruiting-overview.js";

async function getRecruitingOverview(...args: Parameters<typeof streamRecruitingOverview>) {
  const events = [];
  for await (const event of streamRecruitingOverview(...args)) events.push(event);
  expect(events.at(-1)).toEqual({ kind: "done" });
  // A role's later event replaces its earlier one, as on Home.
  const roles = new Map(
    events.flatMap((event) => (event.kind === "role" ? [[event.role.groupId, event.role]] : [])),
  );
  return {
    roles: [...roles.values()],
    failedGroups: events.flatMap((event) => (event.kind === "failed" ? [event.groupId] : [])),
  };
}

describe("source mapping", () => {
  const campaign = (
    status: number | null,
    leads: { status: number | null; interestStatus: number | null }[],
  ): RecruitingRoleCampaign => ({
    status: "ready",
    leadsComplete: true,
    serverId: "s",
    campaign: { id: "c", name: "Role", eaccount: null, status, stopOnReply: true },
    leads: leads.map((lead, index) => ({ candidateKey: null, email: `${index}@x.test`, ...lead })),
  });

  it("does not count enrolled leads as contacted, while preserving reported interest", () => {
    expect(
      campaignStages(
        campaign(1, [
          { status: 1, interestStatus: null },
          { status: 3, interestStatus: 1 },
          { status: 3, interestStatus: 2 },
          { status: -1, interestStatus: -1 },
        ]),
      ),
    ).toEqual({ contacted: null, interested: 2, interestedPartial: false });
    expect(campaignStages(campaign(0, [{ status: 1, interestStatus: null }]))).toEqual({
      contacted: 0,
      interested: 0,
      interestedPartial: false,
    });
  });

  it("keeps failed, partial or unproven campaign lead totals unknown", () => {
    for (const leadsComplete of [false, undefined])
      expect(campaignStages({ ...campaign(1, []), leadsComplete })).toEqual({
        contacted: null,
        interested: null,
        interestedPartial: false,
      });
    expect(campaignStages(campaign(null, []))).toEqual({
      contacted: null,
      interested: null,
      interestedPartial: false,
    });
    expect(campaignStages(campaign(1, []))).toEqual({
      contacted: null,
      interested: 0,
      interestedPartial: false,
    });
  });

  it("reports unknown without a readable campaign or CRM", () => {
    expect(campaignStages(null)).toEqual({
      contacted: null,
      interested: null,
      interestedPartial: false,
    });
    expect(campaignStages({ status: "none", serverId: null, campaign: null, leads: [] })).toEqual({
      contacted: null,
      interested: null,
      interestedPartial: false,
    });
    const counts = { shortlisted: 1, replied: 4 };
    for (const crmCountsComplete of [undefined, false])
      expect(
        crmReplied({
          items: [],
          nextCursor: null,
          total: 0,
          counts,
          crmStatus: "ok",
          crmCountsComplete,
        }),
      ).toBeNull();
    expect(
      crmReplied({
        items: [],
        nextCursor: null,
        total: 0,
        counts,
        crmStatus: "ok",
        crmCountsComplete: true,
      }),
    ).toBe(4);
    expect(
      crmReplied({ items: [], nextCursor: null, total: 0, counts, crmStatus: "not_bound" }),
    ).toBeNull();
  });

  it("keeps launched sends unknown and counts only complete known campaign lead reads", () => {
    for (const status of [0, 1, 2, 3, 999]) {
      expect(campaignStages(campaign(status, [{ status: 3, interestStatus: 4 }]))).toEqual({
        contacted: status === 0 ? 0 : null,
        interested: 1,
        interestedPartial: false,
      });
    }
    expect(campaignStages(campaign(null, [{ status: 3, interestStatus: 4 }]))).toEqual({
      contacted: null,
      interested: null,
      interestedPartial: false,
    });
    expect(campaignStages(campaign(1, []))).toEqual({
      contacted: null,
      interested: 0,
      interestedPartial: false,
    });
    expect(
      campaignStages(
        campaign(1, [
          { status: 3, interestStatus: 999 },
          { status: 3, interestStatus: -1 },
        ]),
      ).interested,
    ).toBe(0);
  });
});

describe("streamRecruitingOverview", () => {
  const groups = [
    { id: "g1", threadId: "t1" },
    { id: "g2", threadId: "t2" },
    { id: "g3", threadId: "t3" },
  ];
  const calendar = (roleId: string, start: string): RecruitingCorrespondence =>
    ({
      roleId,
      status: "ready",
      partial: false,
      events: [{ id: "e", kind: "event", status: "booked", start }],
    }) as RecruitingCorrespondence;
  const reads = (patch: Partial<OverviewReads> = {}): OverviewReads => ({
    roleId: async (group) => (group.id === "g3" ? null : `role-${group.id}`),
    shortlist: async () => ({ total: 2, dates: [null, "2026-10-22T00:00:00Z"] }),
    candidates: async () => ({
      items: [],
      nextCursor: null,
      total: 0,
      counts: { shortlisted: 2, replied: 1 },
      crmStatus: "ok",
      crmCountsComplete: true,
    }),
    campaign: async () => ({ status: "none", serverId: null, campaign: null, leads: [] }),
    calendar: async (group) => calendar(`role-${group.id}`, "2099-01-01T00:00:00Z"),
    ...patch,
  });

  it("stops queued role reads when the recruiter closes the overview", async () => {
    const all = Array.from({ length: 30 }, (_, i) => ({ id: String(i), threadId: String(i) }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    const stream = streamRecruitingOverview(all, reads({
      roleId: async (group) => {
        started.push(group.id);
        if (group.id !== "0") await held;
        return group.id;
      },
    }), new AbortController().signal);
    expect((await stream.next()).value).toMatchObject({kind: "role"});
    await stream.return(undefined);
    const atClose = started.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toHaveLength(atClose);
    expect(atClose).toBeLessThan(all.length);
  });

  it("reads every bound role once, with its shortlist dates and future bookings", async () => {
    const overview = await getRecruitingOverview(groups, reads(), new AbortController().signal);
    expect(overview.failedGroups).toEqual([]);
    expect(overview.roles.map((role) => role.groupId).sort()).toEqual(["g1", "g2"]);
    expect(overview.roles.find((role) => role.groupId === "g1")).toMatchObject({
      roleId: "role-g1",
      shortlisted: 2,
      shortlistedDates: [null, "2026-10-22T00:00:00Z"],
      replied: 1,
      contacted: null,
      interested: null,
      incomplete: false,
      bookingUnknown: false,
    });
    expect(overview.roles.find((role) => role.groupId === "g1")!.bookings).toHaveLength(1);
  });

  it("reports a slow source as partial instead of waiting for it", async () => {
    let aborted = false;
    const overview = await getRecruitingOverview(
      groups.slice(0, 1),
      reads({
        candidates: (_group, signal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            }),
          ),
      }),
      new AbortController().signal,
      { sourceMs: 20 },
    );
    expect(aborted).toBe(true);
    expect(overview.roles[0]).toMatchObject({ replied: null, incomplete: true, shortlisted: 2 });
  });

  it("keeps the other roles when one role's own numbers cannot be read", async () => {
    const overview = await getRecruitingOverview(
      groups,
      reads({
        shortlist: vi.fn(async (roleId: string) => {
          if (roleId === "role-g2") throw new Error("down");
          return { total: 0, dates: [] };
        }),
      }),
      new AbortController().signal,
    );
    expect(overview.roles.map((role) => role.groupId)).toEqual(["g1"]);
    expect(overview.failedGroups).toEqual(["g2"]);
  });

  it("yields a fast role before a slow one finishes", async () => {
    let release = () => undefined as void;
    const seen: string[] = [];
    const stream = streamRecruitingOverview(
      groups.slice(0, 2),
      reads({
        roleId: (group) =>
          group.id === "g1"
            ? new Promise((resolve) => {
                release = () => resolve("role-g1");
              })
            : Promise.resolve("role-g2"),
      }),
      new AbortController().signal,
    );
    for await (const event of stream) {
      seen.push(event.kind === "role" ? event.role.groupId : event.kind);
      if (seen.length === 1) release();
    }
    expect(seen[0]).toBe("g2");
    expect(seen.at(-1)).toBe("done");
  });

  it("sends every role's saved numbers before any slow source answers", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = reads();
    const stream = streamRecruitingOverview(
      groups,
      reads({ candidates: (group, signal) => held.then(() => base.candidates(group, signal)) }),
      new AbortController().signal,
    );
    const seen = [];
    for await (const event of stream) {
      seen.push(event);
      if (seen.length === 2) release();
    }
    // Both bound roles arrive from saved records first, still marked partial.
    expect(seen.slice(0, 2)).toEqual([
      {
        kind: "role",
        role: expect.objectContaining({ groupId: "g1", shortlisted: 2, incomplete: true }),
      },
      {
        kind: "role",
        role: expect.objectContaining({ groupId: "g2", shortlisted: 2, incomplete: true }),
      },
    ]);
    // Then each role's full numbers replace them.
    expect(seen.slice(2, 4)).toEqual([
      expect.objectContaining({ role: expect.objectContaining({ replied: 1, incomplete: false }) }),
      expect.objectContaining({ role: expect.objectContaining({ replied: 1, incomplete: false }) }),
    ]);
    expect(seen.at(-1)).toEqual({ kind: "done" });
  });

  it("keeps at most twelve CRM, campaign and calendar reads in flight across roles", async () => {
    let running = 0;
    let peak = 0;
    const slow = async <T>(value: T) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return value;
    };
    const base = reads();
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `g${index}`,
      threadId: `t${index}`,
    }));
    const overview = await getRecruitingOverview(
      many,
      reads({
        roleId: async (group) => `role-${group.id}`,
        candidates: (group, signal) => base.candidates(group, signal).then(slow),
        campaign: (group, signal) => base.campaign(group, signal).then(slow),
        calendar: (group, signal) => base.calendar(group, signal).then(slow),
      }),
      new AbortController().signal,
    );
    expect(overview.roles).toHaveLength(10);
    expect(peak).toBe(12);
  });

  it("reads every role's CRM and campaign before any waiting calendar read", async () => {
    const order: string[] = [];
    const slow = async <T>(label: string, value: T) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      order.push(label);
      return value;
    };
    const base = reads();
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `g${index}`,
      threadId: `t${index}`,
    }));
    const overview = await getRecruitingOverview(
      many,
      reads({
        roleId: async (group) => `role-${group.id}`,
        candidates: (group, signal) =>
          base.candidates(group, signal).then((value) => slow("crm", value)),
        campaign: (group, signal) =>
          base.campaign(group, signal).then((value) => slow("campaign", value)),
        calendar: (group, signal) =>
          base.calendar(group, signal).then((value) => slow("calendar", value)),
      }),
      new AbortController().signal,
    );
    expect(overview.roles.every((role) => role.bookings.length === 1)).toBe(true);
    // Twelve run at once: the first wave has no calendar read; later calendar reads come last.
    expect(order.slice(0, 20).filter((label) => label === "calendar").length).toBeLessThan(
      order.slice(-10).filter((label) => label === "calendar").length,
    );
    expect(order.lastIndexOf("crm")).toBeLessThan(order.lastIndexOf("calendar"));
  });

  it("lists the sources a read has not answered, and none once all have", async () => {
    const seen = [];
    for await (const event of streamRecruitingOverview(
      groups.slice(0, 1),
      reads(),
      new AbortController().signal,
    ))
      if (event.kind === "role") seen.push(event.role);
    expect(seen[0]).toMatchObject({
      shortlisted: 2,
      replied: null,
      incomplete: true,
      unread: ["candidates", "campaign", "calendar"],
    });
    expect(seen.at(-1)).toMatchObject({ replied: 1, contacted: null, incomplete: false });
    expect(seen.at(-1)).not.toHaveProperty("unread");
  });

  it("keeps a silent source unread", async () => {
    const silent = reads({
      candidates: (_group, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    });
    const kept = await getRecruitingOverview(
      groups.slice(0, 1),
      silent,
      new AbortController().signal,
      { sourceMs: 20 },
    );
    expect(kept.roles[0]).toMatchObject({
      replied: null,
      incomplete: true,
      unread: ["candidates"],
    });
  });

  it("the client keeps its shown numbers for unread sources of the same role only", () => {
    const shown = {
      groupId: "g1",
      roleId: "role-g1",
      shortlisted: 9,
      shortlistedDates: [],
      replied: 7,
      contacted: 5,
      interested: 3,
      interestedPartial: false,
      incomplete: false,
      bookings: [
        { ...calendar("role-g1", "2000-01-01T00:00:00Z").events[0]! },
        { ...calendar("role-g1", "2099-01-01T00:00:00Z").events[0]! },
      ],
      bookingUnknown: false,
    };
    const read = {
      ...shown,
      shortlisted: 2,
      replied: null,
      contacted: 1,
      interested: null,
      incomplete: true,
      bookings: [],
      bookingUnknown: true,
      unread: ["candidates" as const, "calendar" as const],
    };
    const merged = mergeOverviewRole(shown, read, Date.parse("2026-11-29T00:00:00Z"));
    // Unread: replied and bookings stay as shown (past booking dropped); read sources replace.
    expect(merged).toMatchObject({ shortlisted: 2, replied: 7, contacted: 1, interested: null });
    expect(merged.bookings.map((event) => event.start)).toEqual(["2099-01-01T00:00:00Z"]);
    expect(merged.bookingUnknown).toBe(false);
    expect(mergeOverviewRole({ ...shown, roleId: "role-other" }, read)).toBe(read);
    expect(mergeOverviewRole(undefined, read)).toBe(read);
  });

  it("does not show another role's or a past calendar event as a booking", async () => {
    const overview = await getRecruitingOverview(
      groups.slice(0, 2),
      reads({
        calendar: async (group) =>
          group.id === "g1"
            ? calendar("role-other", "2099-01-01T00:00:00Z")
            : calendar("role-g2", "2000-01-01T00:00:00Z"),
      }),
      new AbortController().signal,
    );
    const byGroup = (id: string) => overview.roles.find((role) => role.groupId === id);
    expect(byGroup("g1")).toMatchObject({ bookings: [], bookingUnknown: true });
    expect(byGroup("g2")).toMatchObject({ bookings: [], bookingUnknown: false });
  });
  it("knows a role has no bookings when no calendar is connected, but not when one went unread", async () => {
    const unread = (connections: RecruitingCorrespondence["connections"]) =>
      ({
        roleId: "role-g1",
        status: "not_checked",
        partial: false,
        events: [],
        connections,
      }) as unknown as RecruitingCorrespondence;
    for (const [connections, unknown] of [
      [[], false],
      [[{ name: "Google Calendar", status: "configured", checkIssue: null }], true],
    ] as const) {
      const overview = await getRecruitingOverview(
        groups.slice(0, 1),
        reads({ calendar: async () => unread([...connections]) }),
        new AbortController().signal,
      );
      expect(overview.roles[0]).toMatchObject({ bookings: [], bookingUnknown: unknown });
    }
  });
});

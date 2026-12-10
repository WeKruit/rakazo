import type { RecruitingCorrespondence, RecruitingRoleCampaign } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { OverviewReads } from "./recruiting-overview.js";
import {
  campaignInterested,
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

describe("campaignInterested", () => {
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

  it("counts leads the mail service marks interested or further", () => {
    expect(
      campaignInterested(
        campaign(3, [
          { status: 1, interestStatus: null },
          { status: 3, interestStatus: 1 },
          { status: 3, interestStatus: 4 },
          { status: 3, interestStatus: -1 },
          { status: 3, interestStatus: 999 },
        ]),
      ),
    ).toBe(2);
  });

  it("is none for a role without a campaign and unknown for an unreadable or partial one", () => {
    expect(campaignInterested({ status: "none", serverId: null, campaign: null, leads: [] })).toBe(
      0,
    );
    expect(campaignInterested(null)).toBeNull();
    expect(campaignInterested(campaign(null, []))).toBeNull();
    for (const leadsComplete of [false, undefined])
      expect(campaignInterested({ ...campaign(1, []), leadsComplete })).toBeNull();
    expect(
      campaignInterested({ ...campaign(1, []), status: "unavailable", campaign: null }),
    ).toBeNull();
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
    saved: async () => ({
      shortlist: { total: 2, dates: [null, "2026-10-22T00:00:00Z"] },
      contacted: 3,
      replied: 1,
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
      contacted: 3,
      interested: 0,
      incomplete: false,
      bookingUnknown: false,
    });
    expect(overview.roles.find((role) => role.groupId === "g1")!.bookings).toHaveLength(1);
  });

  it("answers interested from a recent saved number without asking the mail service", async () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    const campaign = vi.fn(async () => {
      throw new Error("not asked");
    });
    const saved = (observedAt: string) => async () => ({
      shortlist: { total: 0, dates: [] },
      contacted: 0,
      replied: 0,
      interest: { interested: 4, observedAt },
    });
    const fresh = await getRecruitingOverview(
      groups.slice(0, 1),
      reads({ saved: saved("2026-12-10T11:50:00Z"), campaign }),
      new AbortController().signal,
      { now },
    );
    expect(campaign).not.toHaveBeenCalled();
    expect(fresh.roles[0]).toMatchObject({ interested: 4, incomplete: false });
    // An older saved number is shown at once and replaced by the campaign read.
    const events = [];
    for await (const event of streamRecruitingOverview(
      groups.slice(0, 1),
      reads({ saved: saved("2026-12-10T11:00:00Z") }),
      new AbortController().signal,
      { now },
    ))
      events.push(event);
    const roles = events.flatMap((event) => (event.kind === "role" ? [event.role] : []));
    expect(roles[0]).toMatchObject({ interested: 4, unread: ["calendar"] });
    expect(roles.at(-1)).toMatchObject({ interested: 0, incomplete: false });
  });

  it("reports a slow source as partial instead of waiting for it", async () => {
    let aborted = false;
    const overview = await getRecruitingOverview(
      groups.slice(0, 1),
      reads({
        campaign: (_group, signal) =>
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
    // Saved mail numbers stay known; only the campaign's interested number is unknown.
    expect(overview.roles[0]).toMatchObject({
      contacted: 3,
      replied: 1,
      interested: null,
      incomplete: true,
      shortlisted: 2,
    });
  });

  it("keeps the other roles when one role's own numbers cannot be read", async () => {
    const overview = await getRecruitingOverview(
      groups,
      reads({
        saved: vi.fn(async (roleId: string) => {
          if (roleId === "role-g2") throw new Error("down");
          return { shortlist: { total: 0, dates: [] }, contacted: 0, replied: 0 };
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
      reads({ campaign: (group, signal) => held.then(() => base.campaign(group, signal)) }),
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
      expect.objectContaining({
        role: expect.objectContaining({ interested: 0, incomplete: false }),
      }),
      expect.objectContaining({
        role: expect.objectContaining({ interested: 0, incomplete: false }),
      }),
    ]);
    expect(seen.at(-1)).toEqual({ kind: "done" });
  });

  it("keeps at most twelve campaign and calendar reads in flight across roles", async () => {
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
        campaign: (group, signal) => base.campaign(group, signal).then(slow),
        calendar: (group, signal) => base.calendar(group, signal).then(slow),
      }),
      new AbortController().signal,
    );
    expect(overview.roles).toHaveLength(10);
    expect(peak).toBe(12);
  });

  it("reads every role's campaign before any waiting calendar read", async () => {
    const order: string[] = [];
    const slow = async <T>(label: string, value: T) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      order.push(label);
      return value;
    };
    const base = reads();
    const many = Array.from({ length: 24 }, (_, index) => ({
      id: `g${index}`,
      threadId: `t${index}`,
    }));
    const overview = await getRecruitingOverview(
      many,
      reads({
        roleId: async (group) => `role-${group.id}`,
        campaign: (group, signal) =>
          base.campaign(group, signal).then((value) => slow("campaign", value)),
        calendar: (group, signal) =>
          base.calendar(group, signal).then((value) => slow("calendar", value)),
      }),
      new AbortController().signal,
    );
    expect(overview.roles.every((role) => role.bookings.length === 1)).toBe(true);
    // Twelve run at once: calendar reads queue behind every waiting campaign read.
    expect(order.slice(0, 10).filter((label) => label === "calendar").length).toBeLessThan(
      order.slice(-10).filter((label) => label === "calendar").length,
    );
    expect(order.lastIndexOf("campaign")).toBeLessThan(order.lastIndexOf("calendar"));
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
      contacted: 3,
      replied: 1,
      interested: null,
      incomplete: true,
      unread: ["campaign", "calendar"],
    });
    expect(seen.at(-1)).toMatchObject({ interested: 0, incomplete: false });
    expect(seen.at(-1)).not.toHaveProperty("unread");
  });

  it("keeps a silent source unread", async () => {
    const silent = reads({
      campaign: (_group, signal) =>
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
      interested: null,
      incomplete: true,
      unread: ["campaign"],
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
      unread: ["campaign" as const, "calendar" as const],
    };
    const merged = mergeOverviewRole(shown, read, Date.parse("2026-11-29T00:00:00Z"));
    // Unread: interested and bookings stay as shown (past booking dropped); read sources replace.
    expect(merged).toMatchObject({ shortlisted: 2, replied: null, contacted: 1, interested: 3 });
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

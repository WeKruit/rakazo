import { describe, expect, it, vi } from "vitest";

vi.mock("../../mcp-connector.js", () => ({ requireMcpToolAssignment: vi.fn(async () => ({})) }));

const { placeCalendarHolds, releaseCalendarHolds, takeProposedTimes } = await import("./calendar-holds.js");

type Row = Record<string, unknown> & { id: string };

/** The calendar connector and the hold table, in memory. */
function fixture(options: { calendar?: boolean; failCreate?: boolean } = {}) {
  const rows: Row[] = [];
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const prisma = {
    mcpServer: { findFirst: vi.fn(async () => (options.calendar === false ? null : { id: "cal", revision: 1 })) },
    recruitingCalendarHold: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => rows.filter((row) => matches(row, where))),
      findUnique: vi.fn(async ({ where }: { where: { replyEffectId_startAt: { replyEffectId: string; startAt: Date } } }) =>
        rows.find(
          (row) =>
            row.replyEffectId === where.replyEffectId_startAt.replyEffectId &&
            (row.startAt as Date).getTime() === where.replyEffectId_startAt.startAt.getTime(),
        ) ?? null),
      create: vi.fn(async ({ data }: { data: Row }) => (rows.push({ ...data }), data)),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        Object.assign(rows.find((row) => row.id === where.id)!, data)),
    },
  };
  let next = 0;
  const connector = {
    async *execute(call: { tool: string; args: Record<string, unknown> }) {
      calls.push({ tool: call.tool, args: call.args });
      if (call.tool === "create_event" && options.failCreate) throw new Error("calendar down");
      const body = call.tool === "create_event" ? { id: `event-${++next}` } : {};
      yield { type: "result", data: { content: [{ type: "text", text: JSON.stringify(body) }] } };
    },
  };
  const deps = { prisma, connector } as never;
  const context = { operationId: "op", traceId: "t", spaceId: "s", userId: "u", signal: new AbortController().signal };
  const scope = { spaceId: "s", userId: "u", roleId: "role", candidateEmail: "Riley@Example.com" };
  return { rows, calls, deps, context, scope };
}

describe("proposed interview time holds", () => {
  it("splits the times off a reply and refuses a time without its offset", () => {
    expect(
      takeProposedTimes({ body: "x", proposed_interview_times: [{ start: "2026-12-30T17:00:00-08:00", lengthInMinutes: 30 }] }),
    ).toEqual({ args: { body: "x" }, times: [{ start: "2026-12-31T01:00:00.000Z", lengthInMinutes: 30 }] });
    expect(takeProposedTimes({ body: "x" })).toEqual({ args: { body: "x" }, times: [] });
    expect(() => takeProposedTimes({ proposed_interview_times: [{ start: "2026-12-30T17:00", lengthInMinutes: 30 }] })).toThrow(
      "Nothing was sent",
    );
  });

  it("holds each time privately with no guest, replaces earlier holds, and releases at booking", async () => {
    const f = fixture();
    const first = [{ start: "2026-12-29T17:00:00.000Z", lengthInMinutes: 30 }];
    await placeCalendarHolds(f.deps, f.context, { ...f.scope, replyEffectId: "reply-1" }, first);
    const second = [
      { start: "2026-12-30T17:00:00.000Z", lengthInMinutes: 30 },
      { start: "2026-12-31T17:00:00.000Z", lengthInMinutes: 30 },
    ];
    const placed = await placeCalendarHolds(f.deps, f.context, { ...f.scope, replyEffectId: "reply-2" }, second);
    expect(placed.map((hold) => hold.status)).toEqual(["held", "held"]);
    const created = f.calls.filter((call) => call.tool === "create_event");
    expect(created).toHaveLength(3);
    for (const call of created) {
      expect(call.args).toMatchObject({ visibility: "private", availability: "AVAILABILITY_BUSY", notificationLevel: "NONE" });
      expect(call.args).not.toHaveProperty("attendees");
    }
    // The newer proposal replaced the first hold.
    expect(f.calls.filter((call) => call.tool === "delete_event").map((call) => call.args.eventId)).toEqual(["event-1"]);
    expect(f.rows.filter((row) => row.status === "held").map((row) => row.eventId)).toEqual(["event-2", "event-3"]);
    // A repeated send outcome places nothing twice.
    await placeCalendarHolds(f.deps, f.context, { ...f.scope, replyEffectId: "reply-2" }, second);
    expect(f.calls.filter((call) => call.tool === "create_event")).toHaveLength(3);

    expect(await releaseCalendarHolds(f.deps, f.context, f.scope)).toBe(2);
    expect(f.rows.every((row) => row.status === "released")).toBe(true);
  });

  it("records a hold it could not place, and places none without a calendar", async () => {
    const down = fixture({ failCreate: true });
    const placed = await placeCalendarHolds(down.deps, down.context, { ...down.scope, replyEffectId: "r" }, [
      { start: "2026-12-29T17:00:00.000Z", lengthInMinutes: 30 },
    ]);
    expect(placed[0]).toMatchObject({ status: "failed" });
    expect(down.rows[0]).toMatchObject({ status: "failed", error: "calendar down" });

    const none = fixture({ calendar: false });
    expect(
      (await placeCalendarHolds(none.deps, none.context, { ...none.scope, replyEffectId: "r" }, [
        { start: "2026-12-29T17:00:00.000Z", lengthInMinutes: 30 },
      ]))[0],
    ).toMatchObject({ status: "failed", error: "No calendar is connected to this account." });
    expect(none.calls).toEqual([]);
  });
});

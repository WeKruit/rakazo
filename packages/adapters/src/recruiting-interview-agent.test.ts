import { describe, expect, it } from "vitest";
import type { InterviewAgentBooking } from "./recruiting-interview-agent.js";
import { checkInterviewAgent, interviewAgentKey } from "./recruiting-interview-agent.js";

const start = "2026-12-17T14:00:00Z";
const end = "2026-12-17T14:30:00Z";
const candidate = "candidate@example.test";
const host = "host@example.test";
const now = Date.parse(start);
const booking: InterviewAgentBooking = {
  spaceId: "s",
  userId: "u",
  roleId: "r",
  revision: "v1",
  confirmed: true,
  host,
  event: {
    id: "e",
    kind: "event",
    roleAssociation: "booking",
    status: "booked",
    candidateEmail: candidate,
    attendees: [candidate],
    start,
    end,
  },
  room: { provider: "meet", id: "room" },
  purpose: { mode: "notes" },
};
function approval(b = booking) {
  const key = interviewAgentKey(b);
  return {
    key,
    approvedBy: "u",
    people: [host, candidate].map((email) => ({ email, consent: "granted" as const })),
  };
}
const permit = approval();

describe("interview agent admission", () => {
  it.each(["platform", "meet", "zoom", "teams"] as const)(
    "binds the disclosed assistant to one %s occurrence",
    (provider) => {
      const b = { ...booking, room: { provider, id: "m1" } };
      const grant = approval(b);
      expect(checkInterviewAgent(b, grant, now)).toEqual({
        action: "join",
        key: grant.key,
        displayName: "Kruit · AI Notetaker",
        requiresHumanReview: true,
      });
      expect(checkInterviewAgent(b, grant, now, grant.key).action).toBe("keep");
      expect(checkInterviewAgent(b, grant, now, "old").action).toBe("leave");
    },
  );
  it("refuses stale authorizations and stops before another join", () => {
    for (const change of [
      { confirmed: false },
      { userId: "x" },
      { spaceId: "x" },
      { roleId: "x" },
      { revision: "v2" },
      { event: { ...booking.event, start: "2026-12-17T13:55:00Z" } },
      { room: { ...booking.room, id: "other" } },
    ]) {
      const moved = { ...booking, ...change };
      expect(checkInterviewAgent(moved, permit, now).action).toBe("deny");
      expect(checkInterviewAgent(moved, permit, now, permit.key).action).toBe("leave");
    }
    const next = { ...booking, revision: "v2" };
    expect(checkInterviewAgent(next, approval(next), now).action).toBe("join");
  });
  it("requires a live confirmed booking, not a plan, availability, RSVPs or an overlapping contact event", () => {
    for (const patch of [
      { id: "plan:test" },
      { attendees: [] },
      { kind: "availability" },
      { roleAssociation: "contact" },
      { status: "cancelled" },
      { status: "uncertain" },
      { status: "failed" },
      { end: null },
      { attendeeResponses: [{ email: candidate, status: "declined" }] },
    ] as const) {
      const b = { ...booking, event: { ...booking.event, ...patch } } as InterviewAgentBooking;
      expect(checkInterviewAgent(b, approval(b), now, permit.key).action).toBe("leave");
    }
    for (const t of [NaN, now - 1, Date.parse(end)])
      expect(checkInterviewAgent(booking, permit, t).action).toBe("deny");
  });
  it("requires explicit permission from every person and stops on withdrawal, including mid-call", () => {
    for (const grant of [
      null,
      { ...permit, approvedBy: "other" },
      { ...permit, people: [] },
      ...(["pending", "declined", "revoked"] as const).map((consent) => ({
        ...permit,
        people: [permit.people[0]!, { email: candidate, consent }],
      })),
    ]) {
      expect(checkInterviewAgent(booking, grant, now).action).toBe("deny");
      expect(checkInterviewAgent(booking, grant, now, permit.key).action).toBe("leave");
    }
    const b = {
      ...booking,
      event: { ...booking.event, attendees: [candidate, "guest@example.test"] },
    };
    expect(checkInterviewAgent(b, approval(b), now).action).toBe("deny");
  });
  it("requires a new, script-specific approval for a prescreen and only yields reviewable material", () => {
    const b = { ...booking, purpose: { mode: "prescreen" as const, scriptRevision: "v1" } };
    expect(checkInterviewAgent(b, permit, now).action).toBe("deny");
    expect(checkInterviewAgent(b, approval(b), now)).toMatchObject({
      action: "join",
      displayName: "Kruit · AI Prescreen",
      requiresHumanReview: true,
    });
    expect(
      checkInterviewAgent(
        { ...b, purpose: { ...b.purpose, scriptRevision: "v2" } },
        approval(b),
        now,
      ).action,
    ).toBe("deny");
  });
});

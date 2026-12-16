import { describe, expect, it } from "vitest";
import { noReplyDueAt } from "./no-reply-due.js";

describe("noReplyDueAt", () => {
  it("counts weekdays after the sending day, at 09:00 in the recruiter's zone", () => {
    // Tue 2026-12-15 13:27 Chicago → 3 weekdays → Fri 2026-12-18 09:00 Chicago (15:00 UTC).
    expect(noReplyDueAt(new Date("2026-12-15T19:27:00Z"), 3, "America/Chicago").toISOString()).toBe(
      "2026-12-18T15:00:00.000Z",
    );
  });
  it("never counts the sending day, even for an early send", () => {
    // Tue 07:00 Chicago, 1 weekday → Wed 09:00.
    expect(noReplyDueAt(new Date("2026-12-15T13:00:00Z"), 1, "America/Chicago").toISOString()).toBe(
      "2026-12-16T15:00:00.000Z",
    );
  });
  it("skips the weekend", () => {
    // Thu 2026-12-17 → 3 weekdays → Tue 2026-12-22.
    expect(noReplyDueAt(new Date("2026-12-17T20:00:00Z"), 3, "America/Chicago").toISOString()).toBe(
      "2026-12-22T15:00:00.000Z",
    );
  });
  it("uses the local date, not the UTC one", () => {
    // Fri 2026-12-18 23:30 Chicago is Saturday in UTC; 1 weekday → Mon 09:00 Chicago.
    expect(noReplyDueAt(new Date("2026-12-19T05:30:00Z"), 1, "America/Chicago").toISOString()).toBe(
      "2026-12-21T15:00:00.000Z",
    );
  });
});

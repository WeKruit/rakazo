import { describe, expect, it } from "vitest";
import { formatCurrentTimeInstruction } from "./current-time.js";

describe("formatCurrentTimeInstruction", () => {
  it("anchors the present moment in UTC with the weekday and no sub-second noise", () => {
    const line = formatCurrentTimeInstruction(new Date("2026-09-17T14:55:41.123Z"));
    expect(line).toContain("Current date and time: Thursday, 2026-09-17T14:55:41Z (UTC).");
    expect(line).not.toContain(".123");
  });

  it("gives the dates of the coming week, so an offered weekday is never one already gone", () => {
    const line = formatCurrentTimeInstruction(new Date("2026-11-26T15:49:00Z"));
    expect(line).toContain(
      "Friday 2026-11-27, Saturday 2026-11-28, Sunday 2026-11-29, Monday 2026-11-30, Tuesday 2026-12-01, Wednesday 2026-12-02, Thursday 2026-12-03",
    );
  });

  it("states the same moment on the recruiter's device clock, and nothing for an unknown zone", () => {
    const now = new Date("2026-12-06T16:21:00Z");
    expect(formatCurrentTimeInstruction(now, "America/Chicago")).toContain(
      "The recruiter's device time zone is America/Chicago; there it is Sunday, 6 December 2026 at 10:21 GMT-06:00.",
    );
    expect(formatCurrentTimeInstruction(now, "Not/AZone")).not.toContain("device time zone");
  });

  it("dates today and the coming week on the recruiter's clock when it is another day in UTC", () => {
    // Stage 12-17 01:32 UTC: "today at 8:35 PM Pacific" was booked on Thursday 17, the UTC date.
    const line = formatCurrentTimeInstruction(new Date("2026-12-17T01:32:00Z"), "America/Los_Angeles");
    expect(line).toContain("Today on the recruiter's clock is Wednesday 2026-12-16.");
    expect(line).toContain("The next seven days on the recruiter's clock: Thursday 2026-12-17, Friday 2026-12-18,");
    expect(line).toContain("Wednesday 2026-12-23.");
    expect(line).not.toContain("The next seven days: Friday 2026-12-18");
  });

  it("defaults to the real clock", () => {
    const before = Date.now();
    const line = formatCurrentTimeInstruction();
    const match = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z/.exec(line);
    expect(match).not.toBeNull();
    const stamped = Date.parse(`${match![1]}Z`);
    expect(Math.abs(stamped - before)).toBeLessThan(5_000);
  });
});

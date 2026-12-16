import { describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { confirmInterviewClock, convertInterviewTime, interviewClock } from "./scheduling-clock.js";

describe("the local time proposed for an interview", () => {
  it.each([
    ["2027-01-12T14:00", "2027-01-12T22:00:00Z", "2027-01-12T16:00:00"],
    ["2027-01-14T10:30", "2027-01-14T18:30:00Z", "2027-01-14T12:30:00"],
    ["2027-01-14T11:30", "2027-01-14T19:30:00Z", "2027-01-14T13:30:00"],
    ["2027-07-14T10:30", "2027-07-14T17:30:00Z", "2027-07-14T12:30:00"],
  ])("renders the same Pacific interview in Chicago for %s", (local, utc, chicago) => {
    expect(convertInterviewTime(local, "America/Los_Angeles", ["America/Chicago"])).toMatchObject({
      needsClockChoice: false, options: [{ utc, clocks: [{ zone: "America/Los_Angeles" }, { dateTime: chicago }] }],
    });
  });
  it("does not invent a source zone for an unspecified local time", () => {
    expect(() => convertInterviewTime("2027-01-14T10:30", "", ["America/Chicago"])).toThrow();
  });
  it("converts the source wall time across dates and preserves DST ambiguity", () => {
    expect(convertInterviewTime("2026-12-09T10:00", "Asia/Tokyo", ["America/Chicago"])).toMatchObject({
      needsClockChoice: false, options: [{ utc: "2026-12-09T01:00:00Z", clocks: [
        { dateTime: "2026-12-09T10:00:00" }, { dateTime: "2026-12-08T19:00:00" },
      ] }],
    });
    const repeated = convertInterviewTime("2026-11-01T01:30", "America/New_York", []);
    expect(repeated.needsClockChoice).toBe(true);
    expect(repeated.options.map(row => row.utc)).toEqual(["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"]);
    expect(() => convertInterviewTime("2026-03-08T02:30", "America/New_York", [])).toThrow("does not exist");
  });
  const zone = "America/New_York";
  it("rejects a missing spring time and an impossible summer offset", () => {
    expect(() => interviewClock("2027-03-14T02:30:00-05:00", zone)).toThrow("does not exist");
    expect(() => interviewClock("2027-07-14T10:00:00-05:00", zone)).toThrow("does not match");
    expect(interviewClock("2027-03-14T03:30:00-04:00", zone)).toBeUndefined();
  });
  it("returns both actual instants even for a 30-minute clock change", () => {
    const choices = interviewClock("2027-04-04T01:45:00+10:30", "Australia/Lord_Howe")!;
    expect(choices.map((time) => time.offset)).toEqual(["+11:00", "+10:30"]);
    expect(choices.map((time) => time.selected)).toEqual([false, true]);
    expect(Date.parse(choices[1]!.id) - Date.parse(choices[0]!.id)).toBe(30 * 60_000);
  });
  const input = {
    start: "2027-11-07T01:30:00-05:00",
    zone,
    runId: "run",
    threadId: "thread",
    spaceId: "space",
    userId: "user",
    candidateEmail: "candidate@example.test",
  };
  const original = (text: string, quote: string) =>
    confirmInterviewClock({} as PrismaClient, {
      ...input,
      email: { id: "provider-mail", text },
      choice: { source: "candidate_email", quote },
    });
  it("binds the repeated time to the candidate's actual words and offset", async () => {
    await expect(original("I mean 1:30 AM EST.", "1:30 AM EST")).resolves.toEqual({
      source: "candidate_email",
      sourceId: "provider-mail",
      quote: "1:30 AM EST",
    });
    for (const [text, quote] of [
      ["I am available at 1:30.", "EST"],
      ["The BEST time is 1:30.", "EST"],
      ["I meant EDT.", "EDT"],
      ["I haven't decided between EST and EDT.", "between EST and EDT"],
      ["Can you confirm whether EST or EDT?", "EST"],
    ] as const)
      await expect(original(text, quote)).rejects.toThrow("occurs twice");
  });
});

import { describe, expect, it } from "vitest";
import { isQuietStageReport } from "./group-handoff.js";

describe("group handoff report back", () => {
  it("lets only reading a finished stage end silently", () => {
    const done = [
      { kind: "handoff", fromBotId: "bot-b", toBotId: "bot-a", text: "x", report: "completed" },
    ];
    expect(isQuietStageReport("follow_up", done as never, "bot-a")).toBe(true);
    expect(isQuietStageReport("follow_up", done as never, "bot-b")).toBe(false);
    expect(
      isQuietStageReport("follow_up", [{ ...done[0], report: "failed" }] as never, "bot-a"),
    ).toBe(false);
    expect(isQuietStageReport("user", done as never, "bot-a")).toBe(false);
  });
});

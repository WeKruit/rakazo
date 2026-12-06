import { describe, expect, it } from "vitest";
import { firstProgressLine } from "./claude-first-progress.js";

describe("firstProgressLine", () => {
  it("names the kind of work from the SDK tool name, in the screen language", () => {
    expect(firstProgressLine("mcp__recruiting__people_search__agent_run", "en")).toBe("Starting the search…");
    expect(firstProgressLine("mcp__recruiting__recruiting_feedback", "zh")).toBe("正在查看这个岗位…");
    expect(firstProgressLine("mcp__recruiting__mail__get_email", "en")).toBe("Checking the emails…");
    expect(firstProgressLine("mcp__clock__convert_interview_time", "en")).toBe("Checking the calendar…");
    expect(firstProgressLine("SendMessage", undefined)).toBe("Handing this to the role…");
    expect(firstProgressLine("Skill", "zh")).toBe("正在处理…");
  });

  it("posts nothing for a step that shows the recruiter something itself", () => {
    expect(firstProgressLine("mcp__recruiting__ask_user", "en")).toBeNull();
    expect(firstProgressLine("mcp__recruiting__message_user", "zh")).toBeNull();
  });
});

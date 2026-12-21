import { describe, expect, it } from "vitest";
import {
  completionNotificationPreview,
  runSendsFinishNotification,
} from "@rakazo/agent/runtime/run-projection";
import { runIdentityInstruction } from "@rakazo/agent/prompts/system-prompt";
import { isExactNoResponse, NO_RESPONSE, stripNoResponseReply } from "./executor.js";

describe("completionNotificationPreview", () => {
  it("preserves the actual address in an autolink notification", () => {
    expect(completionNotificationPreview("Contact <_ops_@example.test> **today**")).toBe(
      "Contact _ops_@example.test today",
    );
  });
  it("preserves filenames in completion notifications", () => {
    expect(completionNotificationPreview("Saved **monthly_sales_report.csv**")).toBe(
      "Saved monthly_sales_report.csv",
    );
  });
  it("strips Markdown and truncates the plain text", () => {
    expect(completionNotificationPreview("Created **Projects-CoS** as a **Project**")).toBe(
      "Created Projects-CoS as a Project",
    );
    const preview = completionNotificationPreview(`${"word ".repeat(50)}**end**`);
    expect(preview).toHaveLength(180);
    expect(preview).not.toContain("*");
    expect(preview.startsWith("word word")).toBe(true);
    expect(completionNotificationPreview("**  **")).toBe("");
  });
});

describe("stripNoResponseReply", () => {
  it("leaves an already-empty reply empty", () => {
    expect(stripNoResponseReply("", [])).toEqual({ assembled: "", blocks: [] });
  });

  it("treats a trimmed sentinel as empty", () => {
    const padded = `  ${NO_RESPONSE}  `;
    const stripped = stripNoResponseReply(padded, [{ kind: "text", text: padded }]);
    expect(stripped).toEqual({ assembled: "", blocks: [] });
  });

  it("treats the sentinel repeated with whitespace between as empty", () => {
    const spaced = `${NO_RESPONSE}\n${NO_RESPONSE} ${NO_RESPONSE}`;
    expect(stripNoResponseReply(spaced, [{ kind: "text", text: spaced }])).toEqual({
      assembled: "",
      blocks: [],
    });
  });

  it("keeps prose that merely repeats the sentinel between words", () => {
    const text = `first ${NO_RESPONSE} and ${NO_RESPONSE} last`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({ assembled: text, blocks });
  });

  it("applies only joined edge removals across text blocks and preserves sibling activity", () => {
    const steps = { kind: "steps" as const, steps: [{ label: "List items", count: 1 }] };
    const parts = [
      "NO_RES",
      "PONSENO_RESPONSE first ",
      NO_RESPONSE,
      " last.NO_RES",
      "PONSE NO_RESPONSE",
    ];
    const blocks = parts.map((text) => ({ kind: "text" as const, text }));
    const stripped = stripNoResponseReply(parts.join(""), [blocks[0]!, steps, ...blocks.slice(1)]);
    expect(stripped).toEqual({
      assembled: "first NO_RESPONSE last.",
      blocks: [
        steps,
        { kind: "text", text: "first " },
        { kind: "text", text: NO_RESPONSE },
        { kind: "text", text: " last." },
      ],
    });
  });

  it("leaves long trailing whitespace alone when there is no edge sentinel", () => {
    const text = `report.${" ".repeat(100_000)}`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({ assembled: text, blocks });
  });

  it("drops a standalone leading sentinel but keeps the identifier that follows it", () => {
    const text = `${NO_RESPONSE} NO_RESPONSE_POLICY is enabled.`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({
      assembled: "NO_RESPONSE_POLICY is enabled.",
      blocks: [{ kind: "text", text: "NO_RESPONSE_POLICY is enabled." }],
    });
  });

  it("drops a standalone trailing sentinel but keeps the identifier before it", () => {
    const text = `see POLICY_NO_RESPONSE ${NO_RESPONSE}`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({
      assembled: "see POLICY_NO_RESPONSE",
      blocks: [{ kind: "text", text: "see POLICY_NO_RESPONSE" }],
    });
  });

  it("keeps a glued run that ends inside an identifier", () => {
    const text = `${NO_RESPONSE}NO_RESPONSE_POLICY is enabled.`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({ assembled: text, blocks });
  });

  it("leaves a word that merely contains the sentinel alone", () => {
    const text = `see NO_RESPONSE_POLICY`;
    const blocks = [{ kind: "text" as const, text }];
    expect(stripNoResponseReply(text, blocks)).toEqual({ assembled: text, blocks });
  });

  it("fails closed on case, punctuation, and wrapped variants", () => {
    expect(isExactNoResponse("no_response")).toBe(false);
    expect(isExactNoResponse("NO_RESPONSE.")).toBe(false);
    expect(isExactNoResponse(`\`${NO_RESPONSE}\``)).toBe(false);
    expect(stripNoResponseReply("no_response", [{ kind: "text", text: "no_response" }])).toEqual({
      assembled: "no_response",
      blocks: [{ kind: "text", text: "no_response" }],
    });
  });

  it("does not strip when assembled is the sentinel but a text block has extra prose", () => {
    const blocks = [{ kind: "text" as const, text: `${NO_RESPONSE} all clear` }];
    expect(stripNoResponseReply(NO_RESPONSE, blocks)).toEqual({
      assembled: NO_RESPONSE,
      blocks,
    });
  });
});

describe("runReplyGuidance", () => {
  it("gives the creation intro the profile fields its prompt asks about", () => {
    const bot = {
      name: "Ada",
      title: "Inbox lead",
      description: "Reads and sorts mail.",
      instructions: "Never send mail without asking.",
    };
    const intro = runIdentityInstruction(bot, "created");
    expect(intro).toContain("Title: Inbox lead");
    expect(intro).toContain("Description: Reads and sorts mail.");
    expect(intro).toContain("Never send mail without asking.");
    expect(runIdentityInstruction({ ...bot, instructions: "" }, "created")).toContain(
      "Instructions: (none)",
    );
    expect(runIdentityInstruction(bot, "user")).toBe(bot.instructions);
  });

  it("does not send a finish notification for the creation intro", () => {
    expect(runSendsFinishNotification("created")).toBe(false);
    expect(runSendsFinishNotification("user")).toBe(true);
    expect(runSendsFinishNotification("routine")).toBe(true);
  });
});

it("does not announce completion while an automatic continuation is pending", () => {
  expect(runSendsFinishNotification("user", true)).toBe(false);
  expect(runSendsFinishNotification("follow_up", true)).toBe(false);
  expect(runSendsFinishNotification("follow_up", false)).toBe(true);
});

import { AskUserInputSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { nativeDraftText } from "./claude-prompt-suggestion.js";
import { askActions, questionDraft } from "../tools/ask-card.js";

describe("Claude suggestions", () => {
  it("accepts a short editable line and suppresses secrets and malformed output", () => {
    expect(nativeDraftText("  哪几位最匹配？ ", [])).toBe("哪几位最匹配？");
    for (const value of ["", "  ", "A\nB", "a".repeat(201), "my PRIVATE_VALUE"]) {
      expect(nativeDraftText(value, ["PRIVATE_VALUE"])).toBeNull();
    }
  });
  it("keeps a model's full card answer separate from all choices and drops unsafe drafts", () => {
    const suggestedReply = "周五还没回复才提醒我，不发信。";
    const parsed = AskUserInputSchema.parse({
      question: "什么时候提醒？",
      options: [{ label: "今天" }, { label: "周五", description: "仅未回复时提醒" }],
      suggestedReply,
    });
    if (!("options" in parsed)) throw new Error("Expected choices");
    const card = {
      text: parsed.question,
      actions: askActions(parsed.options),
      suggestedReply: parsed.suggestedReply,
    };
    expect(questionDraft(card, [])).toEqual({ suggestedReply });
    expect(questionDraft(card, ["周五"])).toEqual({});
    expect(questionDraft({ ...card, multiple: true }, [])).toEqual({});
    expect(questionDraft({ ...card, suggestedReply: undefined }, [])).toEqual({});
    expect(card.actions[1]).toEqual({
      id: "choice-2",
      label: "周五",
      description: "仅未回复时提醒",
    });
  });
});

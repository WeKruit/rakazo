import { AskUserInputSchema } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { publishPromptSuggestion } from "./claude-prompt-suggestion.js";
import { askActions, questionDraft } from "./tools/ask-card.js";

const key = { threadId: "thread", botId: "bot", spaceId: "space" };
const target = { runId: "run", sessionId: "native", entryId: "reply" };
const frame = { session_id: "native", suggestion: "Compare the two profiles." };
const reply = { id: "public", role: "bot", botId: key.botId, runId: target.runId };

function fixture() {
  const findUnique = vi.fn().mockResolvedValue(reply);
  const append = vi.fn();
  const db = { message: { findUnique } } as unknown as Pick<PrismaClient, "message">;
  const events: Pick<ThreadEvents, "append"> = { append };
  const publish = (input = frame) =>
    publishPromptSuggestion(db, events, key, target, input, ["test-credential"]);
  return { append, findUnique, publish };
}

describe("next prompt", () => {
  it("projects the native prediction onto its public reply without submitting a message", async () => {
    const { publish, append, findUnique } = fixture();
    await publish();
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { threadId_piEntryId: { threadId: key.threadId, piEntryId: target.entryId } },
      }),
    );
    expect(append).toHaveBeenCalledExactlyOnceWith({
      ...key,
      runId: target.runId,
      type: "thread.suggestion",
      payload: { text: frame.suggestion, messageId: reply.id },
    });
  });

  it("drops mismatched sessions and runs, hidden replies, secrets and incomplete text", async () => {
    const { publish, append, findUnique } = fixture();
    await publish({ ...frame, session_id: "other" });
    for (const suggestion of ["  ", "show test-credential", "a".repeat(201)]) {
      await publish({ ...frame, suggestion });
    }
    expect(findUnique).not.toHaveBeenCalled();
    for (const row of [
      null,
      { ...reply, botId: "other" },
      { ...reply, runId: "other" },
      { ...reply, role: "user" },
    ]) {
      findUnique.mockResolvedValueOnce(row);
      await publish();
    }
    expect(append).not.toHaveBeenCalled();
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

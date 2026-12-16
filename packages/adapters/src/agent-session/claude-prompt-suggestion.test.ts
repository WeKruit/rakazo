import { AskUserInputSchema } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { predictDraft, suggestionModel } from "./claude-prompt-suggestion.js";
import { askActions, questionDraft } from "./tools/ask-card.js";

const reply = {
  id: "public",
  botId: "bot",
  role: "bot",
  runId: "run",
  piEntryId: "answer",
  blocks: [{ kind: "text", text: "I found four matches." }],
};
const target = {
  threadId: "thread",
  botId: "bot",
  spaceId: "space",
  entryId: "answer",
  runId: "run",
  question: "Show me the matches.",
};
const draft = "Which experience matches the role?";
const prediction = JSON.stringify({ kind: "inspect", draft });
function fixture() {
  const append = vi.fn();
  const latest = vi.fn().mockResolvedValue(reply);
  const complete = vi.fn().mockResolvedValue(prediction);
  const controller = new AbortController();
  const run = () =>
    predictDraft(target, {
      latest,
      complete,
      append,
      signal: controller.signal,
      secrets: ["test-credential"],
    });
  return { append, latest, complete, controller, run };
}

describe("next prompt", () => {
  it("uses one scoped visible exchange and only publishes a draft", async () => {
    const { run, complete, append } = fixture();
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(JSON.parse(complete.mock.calls[0]![0])).toEqual({
      recruiter: target.question,
      assistant: reply.blocks[0]!.text,
    });
    expect(append).toHaveBeenCalledExactlyOnceWith({ messageId: reply.id, text: draft });
  });
  it("refuses hidden, stale, sensitive and oversized turns before inference", async () => {
    const { run, latest, complete } = fixture();
    for (const change of [
      { runId: "x" },
      { piEntryId: "x" },
      { role: "user" },
      { botId: "x" },
      { blocks: [{ kind: "ask" }] },
      { blocks: [{ kind: "text", text: "test-credential" }] },
      { blocks: [{ kind: "text", text: "x".repeat(5000) }] },
    ]) {
      latest.mockResolvedValueOnce({ ...reply, ...change });
      await run();
    }
    expect(complete).not.toHaveBeenCalled();
  });
  it("never publishes refusals, bad output, secret values or a superseded response", async () => {
    const { run, latest, complete, append, controller } = fixture();
    for (const value of [
      null,
      "yes",
      JSON.stringify({ kind: "skip", draft }),
      JSON.stringify({ kind: "approve", draft }),
      JSON.stringify({ kind: "inspect", draft: "test-credential" }),
      JSON.stringify({ kind: "inspect", draft: "a".repeat(201) }),
    ]) {
      complete.mockResolvedValueOnce(value);
      await run();
    }
    latest.mockResolvedValueOnce(reply).mockResolvedValueOnce({ ...reply, id: "new" });
    await run();
    latest
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce({ ...reply, blocks: [{ kind: "ask" }] });
    await run();
    complete.mockImplementationOnce(async () => {
      controller.abort();
      return prediction;
    });
    await run();
    expect(append).not.toHaveBeenCalled();
  });
  it("chooses one low cost catalog model or no call", () => {
    expect(suggestionModel("cloudflare-workers-ai")?.id).toBe(
      "@cf/ibm-granite/granite-4.0-h-micro",
    );
    expect(suggestionModel("openai")?.id).toBe("gpt-6-luna");
    expect(suggestionModel("off")).toBeUndefined();
    expect(suggestionModel("typo")).toBeUndefined();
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

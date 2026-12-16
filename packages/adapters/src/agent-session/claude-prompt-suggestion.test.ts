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
  messageId: "ask",
};
const request = {
  ...reply,
  role: "user",
  id: "ask",
  botId: null,
  runId: null,
  piEntryId: null,
  blocks: [{ kind: "text", text: "Show me the matches." }],
};
const earlier = [
  {
    ...reply,
    id: "prior-reply",
    runId: "old",
    blocks: [{ kind: "text", text: "Understood." }],
  },
  {
    ...request,
    id: "prior-ask",
    blocks: [{ kind: "text", text: "Compare experience only." }],
  },
];
const draft = "Which experience matches the role?";
const prediction = JSON.stringify({ kind: "inspect", draft });
function fixture() {
  const append = vi.fn().mockResolvedValue(true);
  const latest = vi.fn().mockResolvedValue([reply, request]);
  const direct = vi
    .fn()
    .mockResolvedValue([{ messageId: "prior-ask", operationId: "old", payload: {} }]);
  const complete = vi.fn().mockResolvedValue(prediction);
  const controller = new AbortController();
  const run = () =>
    predictDraft(target, {
      latest,
      direct,
      complete,
      append,
      signal: controller.signal,
      secrets: ["test-credential"],
    });
  return { append, latest, direct, complete, controller, run };
}

describe("next prompt", () => {
  it("uses one scoped visible exchange and only publishes a draft", async () => {
    const { run, complete, append } = fixture();
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(JSON.parse(complete.mock.calls[0]![0])).toEqual({
      messages: [
        { role: "recruiter", text: request.blocks[0]!.text },
        { role: "assistant", text: reply.blocks[0]!.text },
      ],
    });
    expect(append).toHaveBeenCalledExactlyOnceWith({
      messageId: reply.id,
      text: draft,
    });
  });
  it("reads the text of an answer that also shows its tool steps", async () => {
    const { run, latest, complete } = fixture();
    const steps = { kind: "steps", steps: [{ count: 1, label: "Recruiting candidates" }] };
    latest.mockResolvedValue([{ ...reply, blocks: [steps, ...reply.blocks] }, request]);
    await run();
    expect(JSON.parse(complete.mock.calls[0]![0]).messages.at(-1)).toEqual({
      role: "assistant",
      text: reply.blocks[0]!.text,
    });
  });
  it("keeps the answer when finishRun writes a steps-only receipt before or during inference", async () => {
    const receipt = {
      ...reply,
      id: "work",
      piEntryId: null,
      blocks: [{ kind: "steps", steps: [{ count: 1, label: "Internal tool detail" }] }],
    };
    for (const before of [false, true]) {
      const { run, latest, complete, append } = fixture();
      latest
        .mockResolvedValueOnce(before ? [receipt, reply, request] : [reply, request])
        .mockResolvedValueOnce([receipt, reply, request]);
      expect(await run()).toBe("published");
      expect(complete.mock.calls[0]![0]).not.toContain("Internal tool detail");
      expect(append).toHaveBeenCalledExactlyOnceWith({ messageId: reply.id, text: draft });
    }
    for (const change of [
      { runId: "another" },
      { botId: "another" },
      { role: "user" },
      { piEntryId: "another" },
      { blocks: [...receipt.blocks, { kind: "ask" }] },
      { blocks: [{ kind: "text", text: "new answer" }] },
    ]) {
      const { run, latest, complete } = fixture();
      latest.mockResolvedValueOnce([{ ...receipt, ...change }, reply, request]);
      await run();
      expect(complete).not.toHaveBeenCalled();
    }
  });
  it("refuses hidden, stale, sensitive and oversized turns before inference", async () => {
    const { run, latest, complete } = fixture();
    for (const change of [
      { runId: "x" },
      { piEntryId: "x" },
      { role: "user" },
      { botId: "x" },
      { blocks: [{ kind: "ask" }] },
      { blocks: [{ kind: "steps", steps: [] }] },
      { blocks: [{ kind: "text", text: "test-credential" }] },
      { blocks: [{ kind: "text", text: "x".repeat(17000) }] },
    ]) {
      latest.mockResolvedValueOnce([{ ...reply, ...change }, request]);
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
    latest
      .mockResolvedValueOnce([reply, request])
      .mockResolvedValueOnce([{ ...reply, id: "new" }, request]);
    await run();
    latest
      .mockResolvedValueOnce([reply, request])
      .mockResolvedValueOnce([{ ...reply, blocks: [{ kind: "ask" }] }, request]);
    await run();
    complete.mockImplementationOnce(async () => {
      controller.abort();
      return prediction;
    });
    await run();
    expect(append).not.toHaveBeenCalled();
  });
  it("keeps the latest complete turns in order and never partially clips a condition", async () => {
    const { latest, complete, run } = fixture();
    latest.mockResolvedValue([reply, request, ...earlier]);
    await run();
    expect(
      JSON.parse(complete.mock.calls[0]![0]).messages.map((m: { text: string }) => m.text),
    ).toEqual([
      "Compare experience only.",
      "Understood.",
      "Show me the matches.",
      "I found four matches.",
    ]);
    latest.mockResolvedValue([
      reply,
      request,
      earlier[0],
      { ...earlier[1], blocks: [{ kind: "text", text: "啊".repeat(6000) }] },
    ]);
    await run();
    expect(JSON.parse(complete.mock.calls[1]![0]).messages).toHaveLength(2);
  });
  it("stops at unverified, internal, forwarded, card, secret and other bot history", async () => {
    const { latest, direct, complete, run } = fixture();
    latest.mockResolvedValue([reply, request, ...earlier]);
    for (const payload of [
      { internal: true },
      { nativePeer: {} },
      { forwarded: true },
      { answeredCardId: "card" },
    ]) {
      direct.mockResolvedValueOnce([{ messageId: "prior-ask", operationId: "old", payload }]);
      await run();
    }
    direct.mockResolvedValueOnce([]);
    await run();
    for (const row of [
      { botId: "other" },
      { blocks: [{ kind: "ask" }] },
      { blocks: [{ kind: "text", text: "test-credential" }] },
    ]) {
      latest.mockResolvedValue([reply, request, { ...earlier[0], ...row }, earlier[1]]);
      await run();
    }
    expect(complete).toHaveBeenCalledTimes(8);
    for (const [prompt] of complete.mock.calls) expect(JSON.parse(prompt).messages).toHaveLength(2);
  });
  it("does not attach a different human message or changed prior context", async () => {
    const { latest, complete, append, run } = fixture();
    latest.mockResolvedValueOnce([reply, { ...request, id: "other" }]);
    await run();
    expect(complete).not.toHaveBeenCalled();
    latest.mockResolvedValueOnce([reply, request, ...earlier]);
    await run();
    expect(append).not.toHaveBeenCalled();
  });
  it("bounds history at twelve rows, including the current pair, and predicts once", async () => {
    const { latest, direct, complete, run, append } = fixture();
    const older = Array.from({ length: 6 }, (_, i) => [
      { ...reply, runId: "turn-" + i },
      {
        ...request,
        id: "q-" + i,
        blocks: [{ kind: "text", text: "question " + i }],
      },
    ]);
    latest.mockResolvedValue([reply, request, ...older.flat()]);
    direct.mockResolvedValue(
      older.map((_, i) => ({
        messageId: "q-" + i,
        operationId: "turn-" + i,
        payload: {},
      })),
    );
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    const messages = JSON.parse(complete.mock.calls[0]![0]).messages;
    expect(messages).toHaveLength(12);
    expect(messages[0].text).toBe("question 4");
    expect(messages.at(-1).text).toBe(reply.blocks[0]!.text);
    expect(append).toHaveBeenCalledTimes(1);
  });
  it("distinguishes a deliberate skip from malformed output and a superseded answer", async () => {
    const { run, latest, complete, append } = fixture();
    complete.mockResolvedValueOnce('{"kind":"skip","draft":""}').mockResolvedValueOnce("broken");
    expect(await run()).toBe("model_skip");
    expect(await run()).toBe("invalid_output");
    latest.mockResolvedValueOnce([reply, request]).mockResolvedValueOnce([request, reply]);
    expect(await run()).toBe("stale");
    expect(append).not.toHaveBeenCalled();
  });
  it("only enables Luna or no call", () => {
    expect(suggestionModel("openai")?.id).toBe("gpt-6-luna");
    expect(suggestionModel("cloudflare-workers-ai")).toBeUndefined();
    expect(suggestionModel("off")).toBeUndefined();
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

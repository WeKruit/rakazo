import { describe, expect, it } from "vitest";
import type { LiveThread } from "./thread-reducer.js";
import { currentReplyDraft, currentSuggestion, reduceThreadEvent } from "./thread-reducer.js";

const thread: LiveThread = {
  threadId: "t1",
  olderCursor: null,
  run: null,
  messages: [
    { id: "u1", role: "user", blocks: [{ kind: "text", text: "hi" }] },
    { id: "b1", role: "bot", runId: "r1", blocks: [{ kind: "text", text: "hello" }] },
  ],
};

describe("thread suggestion", () => {
  it("shows the suggestion while its reply is the newest message", () => {
    const next = reduceThreadEvent(thread, {
      type: "thread.suggestion",
      threadId: "t1",
      runId: "r1",
      seq: 0,
      payload: { text: "Find more" },
    });
    expect(currentSuggestion(next)).toBe("Find more");
    const answered = {
      ...next,
      messages: [
        ...next.messages,
        { id: "u2", role: "user" as const, blocks: [{ kind: "text" as const, text: "ok" }] },
      ],
    };
    expect(currentSuggestion(answered)).toBeNull();
  });

  it("keeps a live draft tied to the answer despite a trailing work summary", () => {
    const answer = { ...thread.messages[1]!, botId: "bot" };
    const receipt = {
      ...answer,
      id: "work",
      blocks: [{ kind: "steps" as const, steps: [{ label: "Read matches", count: 1 }] }],
    };
    const predicted = reduceThreadEvent(
      { ...thread, messages: [answer, receipt] },
      {
        type: "thread.suggestion",
        threadId: "t1",
        runId: "r1",
        seq: 4,
        payload: { messageId: answer.id, text: "Compare evidence?" },
      },
    );
    expect(currentReplyDraft(predicted, [])).toEqual({
      messageId: answer.id,
      text: "Compare evidence?",
    });
    for (const change of [{ botId: "other" }, { runId: "other" }, { blocks: answer.blocks }]) {
      expect(
        currentReplyDraft({ ...predicted, messages: [answer, { ...receipt, ...change }] }, []),
      ).toBeNull();
    }
  });

  it("ignores a suggestion for another thread or an older run", () => {
    const other = reduceThreadEvent(thread, {
      type: "thread.suggestion",
      threadId: "t2",
      runId: "r1",
      payload: { text: "x" },
    });
    expect(other.suggestion).toBeUndefined();
    const stale = reduceThreadEvent(thread, {
      type: "thread.suggestion",
      threadId: "t1",
      runId: "r0",
      payload: { text: "x" },
    });
    expect(currentSuggestion(stale)).toBeNull();
  });

  it("hides while a reply is being written, not while background work runs", () => {
    const next = reduceThreadEvent(
      {
        ...thread,
        messages: [
          ...thread.messages,
          { id: "progress:bg", role: "bot", runId: "bg", blocks: [{ kind: "steps", steps: [] }] },
        ],
      },
      { type: "thread.suggestion", threadId: "t1", runId: "r1", payload: { text: "Find more" } },
    );
    expect(currentSuggestion(next, [{ status: "running", trigger: "tool_background" }])).toBe(
      "Find more",
    );
    expect(currentSuggestion(next, [{ status: "running", trigger: "user" }])).toBeNull();
    // A card waiting on the person keeps its suggested answer.
    expect(currentSuggestion(next, [{ status: "waiting_input", trigger: "user" }])).toBe(
      "Find more",
    );
  });

  it("keeps a card's suggested answer only while that card waits", () => {
    const reduced = reduceThreadEvent(thread, {
      type: "thread.suggestion",
      threadId: "t1",
      runId: "r1",
      seq: 0,
      payload: { text: "Remote is fine", card: true },
    });
    expect(reduced.suggestion).toEqual({ runId: "r1", text: "Remote is fine", card: true });
    const card = {
      ...thread,
      messages: [
        {
          id: "m-card",
          role: "bot" as const,
          runId: "run-1",
          blocks: [{ kind: "ask" as const, text: "Remote or onsite?", status: "pending" as const }],
        },
      ],
      suggestion: { runId: "run-1", text: "Remote is fine", card: true as const },
    };
    expect(currentSuggestion(card, [{ status: "waiting_input", trigger: "user" }])).toBe(
      "Remote is fine",
    );
    const later = {
      ...card,
      messages: [
        ...card.messages,
        {
          id: "m-reply",
          role: "bot" as const,
          runId: "run-1",
          blocks: [{ kind: "text" as const, text: "Searching remote people." }],
        },
      ],
    };
    expect(currentSuggestion(later)).toBeNull();
  });
});

describe("question draft for the current answerable message", () => {
  const ask = {
    kind: "ask" as const,
    status: "pending" as const,
    text: "Which locations?",
    suggestedReply: "Keep the Bay Area and include Vancouver only if remote.",
    actions: [
      { id: "choice-1", label: "Include Vancouver" },
      { id: "choice-2", label: "Keep the current area" },
    ],
  };
  const message = { id: "q", role: "bot" as const, runId: "r", blocks: [ask] };
  const current = { ...thread, messages: [message] };

  it("uses the complete predicted words in either option order and abstains without them", () => {
    for (const actions of [ask.actions, [...ask.actions].reverse()]) {
      const forCard = (suggestedReply?: string) =>
        currentReplyDraft(
          {
            messages: [{ ...message, blocks: [{ ...ask, actions, suggestedReply }] }],
          },
          [],
          "q",
        );
      expect(forCard(ask.suggestedReply)).toEqual({ messageId: "q", text: ask.suggestedReply });
      expect(forCard()).toBeNull();
      expect(forCard("  ")).toBeNull();
    }
    expect(currentReplyDraft(current, [], "other")).toBeNull();
    expect(currentReplyDraft(current, [{ status: "running", trigger: "user" }], "q")).toBeNull();
    expect(
      currentReplyDraft({ ...current, messages: [message, ...thread.messages] }, [], "q"),
    ).toBeNull();
  });

  it("keeps a previous question's suggestion out of a second question in the same run", () => {
    const next = { ...message, id: "next" };
    const followUp = {
      ...current,
      messages: [message, next],
      suggestion: { runId: "r", card: true as const, text: "Old answer" },
    };
    expect(currentReplyDraft(followUp, [], "next")?.text).toBe(ask.suggestedReply);
    expect(currentReplyDraft(followUp, [], null)).toBeNull();
    expect(
      currentReplyDraft({ ...current, messages: [{ ...message, blocks: [ask, ask] }] }, [], "q"),
    ).toBeNull();
  });

  it("pins ordinary predictions to one reply, including late events in the same run", () => {
    const predicted = (messageId: string, text: string) => ({
      threadId: "t1",
      runId: "r1",
      type: "thread.suggestion",
      payload: { messageId, text },
    });
    const first = reduceThreadEvent(thread, predicted("b1", "Compare the two profiles"));
    expect(currentSuggestion(first)).toBe("Compare the two profiles");
    const later = { ...first, messages: [...first.messages, { ...thread.messages[1]!, id: "b2" }] };
    expect(currentSuggestion(later)).toBeNull();
    const next = reduceThreadEvent(later, predicted("b2", "Show evidence"));
    expect(currentSuggestion(reduceThreadEvent(next, predicted("b1", "Stale")))).toBe(
      "Show evidence",
    );
    expect(currentReplyDraft(next, [], "still-open-card")).toBeNull();
  });

  it("never guesses for approvals, secrets, multiple choices or closed cards", () => {
    for (const extra of [
      { approvalEffectId: "review" },
      { input: "secret" as const },
      { multiple: true },
      { status: "answered" as const },
      { status: "expired" as const },
      {
        actions: [
          { id: "allow", label: "Confirm" },
          { id: "deny", label: "Cancel" },
        ],
      },
    ]) {
      const messages = [{ ...message, blocks: [{ ...ask, ...extra }] }];
      expect(currentReplyDraft({ ...thread, messages }, [], "q")).toBeNull();
    }
  });
});

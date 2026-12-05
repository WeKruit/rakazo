import type { HarnessEvent } from "@earendil-works/pi-agent-core";
import { AgentHarness, BACKGROUND_CONTEXT, MemorySessionRepo } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { CatchupMessage, CatchupSource } from "./room-catchup.js";
import { CATCHUP_HEADER, roomCatchup } from "./room-catchup.js";

const context = BACKGROUND_CONTEXT;
const key = { spaceId: "space", userId: "user", threadId: "thread", botId: "bot" };

function row(seq: number, text: string, author: "person" | "bot" | "teammate" = "person") {
  return {
    id: `m${seq}`,
    threadId: key.threadId,
    seq,
    role: author === "person" ? "user" : "bot",
    botId: author === "bot" ? key.botId : author === "teammate" ? "sourcer" : null,
    runId: null,
    blocks: [{ kind: "text", text }],
    createdAt: new Date(1_700_000_000_000 + seq),
  } satisfies CatchupMessage;
}

function source(
  messages: CatchupMessage[],
  thread: { historyCompactionSummary: string | null; historyCompactedUpToSeq: number | null } = {
    historyCompactionSummary: null,
    historyCompactedUpToSeq: null,
  },
): CatchupSource {
  return {
    thread: async () => ({ nextMessageSeq: messages.length, ...thread }),
    // Newest first, as the run history read returns it.
    history: async () => [...messages].sort((a, b) => b.seq - a.seq),
    messageSeq: async (id) => messages.find((m) => m.id === id)?.seq ?? null,
    botNames: async () => new Map([["sourcer", "Sourcer"]]),
    waitingRunIds: async () => new Set(),
  };
}

function texts(messages: { content: unknown }[]) {
  return messages.map((message) =>
    (message.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join(""),
  );
}

describe("roomCatchup", () => {
  it("a new session catches up on the thread before its input, summary first", async () => {
    const thread = [
      row(0, "first"),
      row(1, "reply", "bot"),
      row(2, "a list", "teammate"),
      row(3, "the input"),
      row(4, "pending"),
    ];
    const caught = await roomCatchup(
      source(thread, { historyCompactionSummary: "earlier work", historyCompactedUpToSeq: 0 }),
      key,
      { messageId: "m3", seen: null, skip: new Set(["m3", "m4"]) },
    );

    const [header, ...rows] = texts(caught.messages);
    expect(header).toContain(CATCHUP_HEADER);
    expect(header).toContain("earlier work");
    expect(rows).toEqual(["[you] reply", "[bot Sourcer (id: sourcer)] a list"]);
    expect(caught.seenThrough).toBe(3);
  });

  it("a session that has seen the thread gets only what others posted since", async () => {
    const thread = [
      row(0, "first"),
      row(1, "reply", "bot"),
      row(2, "a list", "teammate"),
      row(3, "handed over", "teammate"),
      row(4, "my answer", "bot"),
      row(5, "the input"),
    ];
    const caught = await roomCatchup(source(thread), key, {
      messageId: "m5",
      seen: 1,
      skip: new Set(["m3", "m5"]),
    });
    expect(texts(caught.messages)).toEqual([CATCHUP_HEADER, "[bot Sourcer (id: sourcer)] a list"]);
    expect(caught.seenThrough).toBe(5);

    const nothing = await roomCatchup(source(thread), key, {
      messageId: "m5",
      seen: 4,
      skip: new Set(["m5"]),
    });
    expect(nothing.messages).toEqual([]);
    expect(nothing.seenThrough).toBe(5);
  });

  it("includes its own read-only answer beside a pending card when the main model next joins", async () => {
    const thread = [
      row(0, "draft", "bot"),
      row(1, "When is the deadline?"),
      { ...row(2, "Friday", "bot"), clientNonce: "approval-question:side-input" },
      row(3, "Thanks, one more thing"),
    ];
    const caught = await roomCatchup(source(thread), key, {
      messageId: "m3",
      seen: 0,
      skip: new Set(),
    });
    expect(texts(caught.messages)).toContain("[you] Friday");
  });

  it("a catch-up beyond the context window compacts once then answers", async () => {
    const faux = fauxProvider({ models: [{ id: "small", contextWindow: 4_000, maxTokens: 500 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel() as Model<Api>;
    faux.setResponses([
      fauxAssistantMessage("summary of the old work"),
      fauxAssistantMessage("answer"),
    ]);
    // About 12,000 tokens of history (4 characters per token) against a 4,000 token window.
    const history = Array.from({ length: 25 }, (_, seq) => row(seq, `${seq} ${"x".repeat(2_000)}`));
    const caught = await roomCatchup(source(history), key, {
      messageId: "m24",
      seen: null,
      skip: new Set(["m24"]),
    });

    const session = await new MemorySessionRepo().create({}, context);
    const { harness } = await AgentHarness.create(
      {
        session,
        models,
        model,
        compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1_000 },
      },
      context,
    );
    const compactions: Extract<HarnessEvent, { type: "compaction_end" }>[] = [];
    harness.events.on("compaction_end", (event) => {
      compactions.push(event);
    });
    const lane = await harness.lane("main", context);
    const accepted = await lane.accept(
      {
        kind: "prompt",
        operationId: "run",
        prompt: [
          ...caught.messages,
          { role: "user", content: "what next?", timestamp: Date.now() },
        ],
      },
      context,
    );
    expect(accepted.ok).toBe(true);
    await lane.drive({ operationId: "run", waitForRetry: true }, context);

    expect(compactions.map((event) => event.status)).toEqual(["completed"]);
    const entries = await lane.findEntries({ order: "newestFirst", limit: 1 }, context);
    expect(
      entries.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant"
          ? texts([entry.message])
          : [],
      ),
    ).toEqual(["answer"]);
    await harness.close(context);
  });
});

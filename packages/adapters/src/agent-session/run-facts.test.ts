import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import type { RunFactsDeps, RunFactsScope } from "./run-facts.js";
import { loadRunFacts, runFactsFor, runFactsText } from "./run-facts.js";

// Each fact the executor's run setup computed and the session path no longer gave the model
// (LESSONS 11-29: the date was lost in the last runtime move) has one case here.

const scope: RunFactsScope = {
  spaceId: "space",
  userId: "user",
  botId: "bot",
  threadId: "thread",
  groupId: "group",
  recruiting: true,
};

interface Rows {
  inputs?: {
    id: string;
    kind: string;
    trigger: string;
    messageId: string | null;
    payload: unknown;
  }[];
  messages?: { id: string; blocks: unknown }[];
  memory?: Record<string, string>;
  waitingRuns?: string[];
  cardBlocks?: unknown[];
  recentLocale?: string;
}

function fakeDeps(rows: Rows): RunFactsDeps & { reads: string[] } {
  const reads: string[] = [];
  const prisma = {
    sessionInput: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        (rows.inputs ?? []).filter((input) => where.id.in.includes(input.id)),
    },
    message: {
      findMany: async ({ where }: { where: { id?: { in: string[] }; runId?: unknown } }) => {
        if (where.id) return (rows.messages ?? []).filter((row) => where.id!.in.includes(row.id));
        if (where.runId) return (rows.cardBlocks ?? []).map((blocks) => ({ blocks }));
        // recruiterScreenLanguage's read of recent conversations.
        return rows.recentLocale
          ? [{ blocks: [{ kind: "text", text: "hi", uiLocale: rows.recentLocale }] }]
          : [];
      },
    },
    chatGroup: { findMany: async () => [{ thread: { id: "thread" } }] },
    run: { findMany: async () => (rows.waitingRuns ?? []).map((id) => ({ id })) },
  } as unknown as RunFactsDeps["prisma"];
  return {
    reads,
    prisma,
    memory: {
      async read(request) {
        reads.push(request.scope);
        const content = rows.memory?.[request.scope];
        return {
          documents: content
            ? [{ id: request.scope, path: "MEMORY.md", content, revision: 1 }]
            : [],
        } as never;
      },
    },
  };
}

const prompt = (...inputIds: string[]): AgentMessage[] =>
  inputIds.map(
    (id) =>
      ({
        role: "user",
        content: [{ type: "text", text: "words" }],
        timestamp: 0,
        rakazoInputId: id,
      }) as AgentMessage,
  );

const person = (id: string, messageId = `m-${id}`) => ({
  id,
  kind: "message",
  trigger: "follow_up",
  messageId,
  payload: { text: "find ten" },
});

describe("run facts", () => {
  it("names why the run started from the input row, never its words", async () => {
    const deps = fakeDeps({
      inputs: [
        person("a"),
        {
          id: "b",
          kind: "message",
          trigger: "routine",
          messageId: null,
          payload: { text: "x", routineId: "r" },
        },
        {
          id: "c",
          kind: "message",
          trigger: "bot_message",
          messageId: "m",
          payload: { text: "x", internal: true },
        },
        {
          id: "d",
          kind: "cardAnswer",
          trigger: "user",
          messageId: "m-d",
          payload: { text: "yes" },
        },
        { id: "e", kind: "followUp", trigger: "job", messageId: null, payload: { text: "done" } },
      ],
    });
    const facts = await loadRunFacts(
      deps,
      scope,
      prompt("a", "b", "c", "d", "e"),
      new AbortController().signal,
    );
    expect(facts.kinds).toEqual([
      "person",
      "routine",
      "teammate_or_server",
      "card_answer",
      "job_result",
    ]);
    expect(runFactsText(facts)).toContain(
      "This run started from: the person's message; a scheduled routine; a teammate or the server, not the person; the person's answer to a card; a background job's result.",
    );
  });

  it("states the screen language the person's client sent with this message", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "找十个人", uiLocale: "zh-CN" }] }],
      recentLocale: "en",
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts.screen).toBe("zh");
    expect(runFactsText(facts)).toContain("The recruiter's screen is in Chinese.");
  });

  it("falls back to the screen language of the recruiter's latest message anywhere", async () => {
    const deps = fakeDeps({
      inputs: [{ ...person("a"), payload: { text: "x", internal: true } }],
      recentLocale: "zh-TW",
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts.screen).toBe("zh");
  });

  it("lists approval cards still waiting when the person writes", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      waitingRuns: ["run-1"],
      cardBlocks: [
        [{ kind: "ask", status: "pending", approvalEffectId: "e1", text: "Send 3 emails\nto ..." }],
      ],
    });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(facts.waitingCards).toEqual(["Send 3 emails"]);
    expect(runFactsText(facts)).toContain(
      "Approval cards waiting for the person's press:\n- Send 3 emails",
    );
  });

  it("puts the head of MEMORY.md of every scope the agent reads into the run", async () => {
    const long = Array.from({ length: 250 }, (_, index) => `line ${index + 1}`).join("\n");
    const deps = fakeDeps({ inputs: [person("a")], memory: { bot: long, group: "team note" } });
    const facts = await loadRunFacts(deps, scope, prompt("a"), new AbortController().signal);
    expect(deps.reads).toEqual(["bot", "user", "group"]);
    expect(facts.memoryIndex.map((index) => index.path)).toEqual([
      expect.stringMatching(/MEMORY\.md$/),
      expect.stringMatching(/MEMORY\.md$/),
    ]);
    const botIndex = facts.memoryIndex[0]!.text.split("\n");
    expect(botIndex).toHaveLength(200);
    expect(botIndex.at(-1)).toBe("line 200");
    expect(runFactsText(facts)).toContain("team note</memory_index>".replace("</", "\n</"));
  });

  it("gives an agent outside recruiting the run kind and memory only", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "x", uiLocale: "zh-CN" }] }],
      waitingRuns: ["run-1"],
      cardBlocks: [[{ kind: "ask", status: "pending", approvalEffectId: "e1", text: "Send" }]],
    });
    const facts = await loadRunFacts(
      deps,
      { ...scope, recruiting: false },
      prompt("a"),
      new AbortController().signal,
    );
    expect(facts.screen).toBeUndefined();
    expect(facts.waitingCards).toEqual([]);
  });

  it("names a fact whose read failed and keeps the facts that were read", async () => {
    const deps = fakeDeps({
      inputs: [person("a")],
      messages: [{ id: "m-a", blocks: [{ kind: "text", text: "x", uiLocale: "zh-CN" }] }],
    });
    deps.memory.read = async (request) => {
      if (request.scope === "user") throw new Error("memory store down");
      return { documents: [] } as never;
    };
    const message = await runFactsFor(deps, scope)(prompt("a"), new AbortController().signal);
    const text = JSON.stringify(message);
    expect(text).toContain("Could not be read this run: /memories/");
    expect(text).toContain("This run started from: the person's message.");
    expect(text).toContain("The recruiter's screen is in Chinese.");
  });

  it("says the facts could not be read when even the run's inputs cannot be", async () => {
    const deps = fakeDeps({});
    deps.prisma.sessionInput.findMany = (async () => {
      throw new Error("database down");
    }) as never;
    const message = await runFactsFor(deps, scope)(prompt("a"), new AbortController().signal);
    expect(JSON.stringify(message)).toContain("could not be read");
  });
});

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AdapterContext, MemoryStore } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { ReplyLanguage } from "@rakazo/core";
import { screenLanguage, screenNote, waitingApprovalCards } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { waitingCardBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { loadAgentMemoryContext } from "../memory-context.js";
import { recruiterScreenLanguage } from "../recruiter-language.js";

// Facts each run starts with, placed by Pi's `before_run` hook as one message after the run's
// prompt (Pi harness/runtime/drive/checkpoint.js `startRun`), as Claude Code's SessionStart and
// UserPromptSubmit hooks add context and its memory loads MEMORY.md at the start. Facts only:
// how to act on them lives in the instructions (Development standard 7).

/** Why the run started, from the input row's structured fields (never its words). */
export type RunKind = "person" | "card_answer" | "routine" | "teammate_or_server" | "job_result";

export interface RunFacts {
  kinds: RunKind[];
  /** The recruiter's screen language, from the UI locale their client sent. */
  screen?: ReplyLanguage;
  /** First lines of each approval card still waiting for the person's press. */
  waitingCards: string[];
  /** The memory index (each MEMORY.md head, the account preferences, other files by path). */
  memory?: string;
  /** Facts whose read failed this run, named so the model knows they are missing (P11). */
  unread: string[];
}

export interface RunInputFacts {
  kind: string;
  trigger: string;
  messageId: string | null;
  payload: unknown;
}

export function runKindOf(input: RunInputFacts): RunKind {
  const payload = (input.payload ?? {}) as { internal?: unknown; routineId?: unknown };
  if (input.kind === "cardAnswer") return "card_answer";
  if (input.kind === "followUp") return "job_result";
  if (typeof payload.routineId === "string") return "routine";
  if (payload.internal === true || !input.messageId) return "teammate_or_server";
  return "person";
}

const KIND_TEXT: Record<RunKind, string> = {
  person: "the person's message",
  card_answer: "the person's answer to a card",
  routine: "a scheduled routine",
  teammate_or_server: "a teammate or the server, not the person",
  job_result: "a background job's result",
};

/** The facts as the model reads them; empty when there are none. */
export function runFactsText(facts: RunFacts): string {
  const lines = facts.kinds.length
    ? [`This run started from: ${facts.kinds.map((kind) => KIND_TEXT[kind]).join("; ")}.`]
    : [];
  if (facts.screen)
    lines.push(
      `The recruiter's screen is in ${facts.screen === "zh" ? "Chinese" : "English"}. ${screenNote(facts.screen)}`,
    );
  if (facts.waitingCards.length)
    lines.push(
      "Approval cards waiting for the person's press:",
      ...facts.waitingCards.map((title) => `- ${title}`),
    );
  if (facts.unread.length) lines.push(`Could not be read this run: ${facts.unread.join(", ")}.`);
  return [
    ...(lines.length ? [`<run_facts>\n${lines.join("\n")}\n</run_facts>`] : []),
    ...(facts.memory ? [facts.memory] : []),
  ].join("\n\n");
}

export function runFactsMessage(facts: RunFacts): AgentMessage | undefined {
  if (!runFactsText(facts)) return undefined;
  return {
    role: "user",
    content: [{ type: "text", text: runFactsText(facts) }],
    timestamp: Date.now(),
  };
}

export interface RunFactsDeps {
  prisma: Pick<PrismaClient, "sessionInput" | "message" | "chatGroup" | "run">;
  memory: Pick<MemoryStore, "read">;
}

export interface RunFactsScope {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  groupId: string | null;
  /** Screen language and cards are recruiter facts; other agents get the run kind and memory. */
  recruiting: boolean;
}

function inputIdsOf(prompt: readonly AgentMessage[]): string[] {
  return prompt.flatMap((message) => {
    const id = (message as { rakazoInputId?: unknown }).rakazoInputId;
    return typeof id === "string" ? [id] : [];
  });
}

/** Reads the facts of a run whose prompt is these messages. */
export async function loadRunFacts(
  deps: RunFactsDeps,
  scope: RunFactsScope,
  prompt: readonly AgentMessage[],
  signal: AbortSignal,
): Promise<RunFacts> {
  const inputIds = inputIdsOf(prompt);
  const inputs = inputIds.length
    ? await deps.prisma.sessionInput.findMany({
        where: { id: { in: inputIds } },
        orderBy: { seq: "asc" },
        select: { kind: true, trigger: true, messageId: true, payload: true },
      })
    : [];
  const kinds = [...new Set(inputs.map(runKindOf))];
  const context: AdapterContext = {
    operationId: `run-facts:${scope.threadId}:${scope.botId}`,
    traceId: `run-facts:${scope.threadId}:${scope.botId}`,
    spaceId: scope.spaceId,
    userId: scope.userId,
    botId: scope.botId,
    signal,
  };
  const personMessageIds = inputs.flatMap((input) =>
    runKindOf(input) === "person" && input.messageId ? [input.messageId] : [],
  );
  // Each read fails on its own: one store being down never hides the facts that were read.
  const unread: string[] = [];
  const attempt = async <T>(fact: string, read: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      unread.push(fact);
      getLogger().warn("run_facts.read_failed", {
        threadId: scope.threadId,
        botId: scope.botId,
        fact,
        error: error instanceof Error ? error.message : String(error),
      });
      return fallback;
    }
  };
  const [memory, typedLocale, waitingCards] = await Promise.all([
    attempt(
      "the memory files under /memories/",
      async () =>
        (
          await loadAgentMemoryContext(
            deps.memory,
            scope.botId,
            context,
            undefined,
            undefined,
            scope.groupId,
          )
        ).text,
      undefined,
    ),
    scope.recruiting && personMessageIds.length
      ? attempt(
          "the screen language",
          async () =>
            (
              await deps.prisma.message.findMany({
                where: { id: { in: personMessageIds } },
                orderBy: { seq: "asc" },
                select: { blocks: true },
              })
            )
              .flatMap((row) => (Array.isArray(row.blocks) ? row.blocks : []) as MessageBlock[])
              .flatMap((block) => (block.kind === "text" && block.uiLocale ? [block.uiLocale] : []))
              .at(-1),
          undefined,
        )
      : Promise.resolve(undefined),
    scope.recruiting && kinds.includes("person")
      ? attempt(
          "the waiting approval cards",
          () => waitingCardBlocks(deps.prisma, scope.threadId).then(waitingApprovalCards),
          [],
        )
      : Promise.resolve([]),
  ]);
  const screen = scope.recruiting
    ? (screenLanguage(typedLocale) ??
      (await recruiterScreenLanguage(deps.prisma, scope).catch(() => undefined)) ??
      "en")
    : undefined;
  return {
    kinds,
    ...(screen ? { screen } : {}),
    waitingCards,
    ...(memory ? { memory } : {}),
    unread,
  };
}

/** Facts nobody could read are said to be missing, never silently left out (P11). */
const UNREAD_FACTS =
  "<run_facts>\nThis run's facts (why it started, memory index, screen language, waiting cards) could not be read.\n</run_facts>";

/** Pi `before_run` for one session: its facts, or a statement that they could not be read. */
export function runFactsFor(deps: RunFactsDeps, scope: RunFactsScope) {
  return async (prompt: AgentMessage[], signal: AbortSignal): Promise<AgentMessage | undefined> => {
    try {
      return runFactsMessage(await loadRunFacts(deps, scope, prompt, signal));
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("run_facts.load_failed", {
        threadId: scope.threadId,
        botId: scope.botId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        role: "user",
        content: [{ type: "text", text: UNREAD_FACTS }],
        timestamp: Date.now(),
      };
    }
  };
}

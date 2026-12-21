import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AdapterContext, MemoryStore } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { RunBudgetLimit } from "@rakazo/core";
import {
  GMAIL_MCP_ENDPOINT,
  userConnectionAt,
  waitingApprovalCards,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import type { RoleActivity } from "@rakazo/domain/mail";
import { accountSpend } from "@rakazo/domain/billing"
import { heldOpenQuestions, waitingCardBlocks, type SessionInputPayload } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { formatCurrentTimeInstruction } from "@rakazo/adapters/modules/current-time";
import { accountSendRoute } from "@rakazo/adapters/modules/instantly-senders";
import { loadAgentMemoryContext } from "@rakazo/adapters/modules/memory/memory-context";
import { recruiterTimeZone } from "@rakazo/adapters/modules/recruiter-language";
import type { readRoleMailEvidence, readRoleRecruiterHistory } from "./role-mail-evidence.js";
import { senderNames } from "../tools/card-sender-names.js";

// Facts each run starts with, placed by Pi's `before_run` hook as one message after the run's
// prompt (Pi harness/runtime/drive/checkpoint.js `startRun`), as Claude Code's SessionStart and
// UserPromptSubmit hooks add context and its memory loads MEMORY.md at the start. Facts only:
// how to act on them lives in the instructions (Development standard 7). The date is one of them,
// here and not inside the person's message: written into their message, a lone "？" read as a
// question about the dates, and the reply listed them (gate 5e7c736, lone-question-mark).

/** Why the run started, from the input row's structured fields (never its words). */
export type RunKind = "person" | "card_answer" | "routine" | "scheduled_routine" | "manual_routine" | "teammate_or_server" | "job_result";

export interface RunFacts {
  kinds: RunKind[];
  recruiterMailHistory?: NonNullable<Awaited<ReturnType<typeof readRoleRecruiterHistory>>>;
  roleMail?: NonNullable<Awaited<ReturnType<typeof readRoleMailEvidence>>>;
  /** The recruiter's device time zone, from their newest message that carries one. */
  timeZone?: string;
  /** First lines of each approval card still waiting for the person's press. */
  waitingCards: string[];
  /** Questions this conversation posted with ask_user keepWorking that nobody answered yet. */
  openQuestions?: { id: string; text: string; postedAt: Date }[];
  /** The agent's memory as each run starts with it (`loadAgentMemoryContext`, facts only). */
  memory?: string;
  /** True when the monthly account cap currently prevents new paid work. */
  accountSpendingBlocked?: boolean;
  /** Account-wide cap applicable to a paid search. Null for exempt accounts, omitted on read failure. */
  accountMonthlyCapUsd?: number | null;
  /** The limit the previous finished run in this conversation stopped at. */
  previousRunLimit?: RunBudgetLimit;
  /**
   * What each open role is doing, from its records: this conversation's role in a role chat,
   * every open role in the main chat. `since` counts from the person's previous message here.
   */
  roles?: RoleActivity[];
  /**
   * This role chat's request state and people counts when a notice run starts, from the same
   * reads request_state returns (user decision 12-10: notices carry the live role state).
   */
  roleState?: unknown;
  /** The recruiter's own connections and how this account's emails go out, from its records. */
  connections?: RecruiterConnections;
  /**
   * Every message the recruiter typed in this conversation, oldest first, so their words and
   * decisions reach each turn whole and survive a compaction (user 12-19: pass the full context).
   */
  recruiterWords?: { at: Date; text: string }[];
  /** In a role chat, the account's other open roles (title and id) (stage 12-19: a role said it
   * could not see the account's other role while moving a person there). */
  otherRoles?: { id: string; title: string }[];
  /** Re-added after a compaction: state in brief, details one tool read away. */
  afterCompaction?: boolean;
  /** Facts whose read failed this run, named so the model knows they are missing (P11). */
  unread: string[];
}

export interface RecruiterConnections {
  accountName?: string;
  /** Set only while a recruiter's own mailbox is a connection users make (USER_CONNECTIONS). */
  gmail?: boolean;
  calendar: boolean;
  /** As ensure_sender read's sendsFrom; undefined where an address may still be set up. */
  sendsFrom?: "outreach_mailbox" | "own_gmail";
  senderName?: string;
}

export interface RunInputFacts {
  kind: string;
  trigger: string;
  messageId: string | null;
  payload: unknown;
  /** The facts are re-added after a compaction (SessionStart "compact"): the state, in brief. */
  afterCompaction?: boolean;
}

export function runKindOf(input: RunInputFacts): RunKind {
  const payload = (input.payload ?? {}) as Partial<SessionInputPayload>;
  if (input.kind === "cardAnswer") return "card_answer";
  if (input.kind === "followUp") return "job_result";
  if (typeof payload.routineId === "string") {
    if (payload.runNow === true) return "manual_routine";
    return typeof payload.scheduledFor === "string" && payload.scheduledFor ? "scheduled_routine" : "routine";
  }
  if (payload.internal === true || !input.messageId) return "teammate_or_server";
  return "person";
}

const KIND_TEXT: Record<RunKind, string> = {
  person: "the person's message",
  card_answer: "the person's answer to a card",
  routine: "a routine",
  scheduled_routine: "a scheduled routine",
  manual_routine: "a manually started routine",
  teammate_or_server: "a teammate or the server, not the person",
  job_result: "a background job's result",
};

const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const SEARCH_PAUSE_REASON: Record<NonNullable<RoleActivity["progress"]["limit"]>, string> = {
  account: "the monthly account spending cap has been reached",
  request_budget: "the current search request reached its authorized spending ceiling",
  provider: "the search provider declined the request",
};

/** One role's line: counts and states read from its records, never a stage (P9). */
function roleText(role: RoleActivity, asOf: Date): string {
  const budget = role.progress.searchBudget;
  const now = [
    ...(role.progress.target === null
      ? ["no saved search target"]
      : [
          // The count moves within a turn; it comes only from request_state (user decision
          // 2026-12-09: one role-state read; round J: Kruit repeated this snapshot as 19 while the
          // request counted 10).
          `asked for ${role.progress.target} on its current request${role.progress.stopped ? ", stopped by the recruiter" : role.progress.limit ? `, paused because ${SEARCH_PAUSE_REASON[role.progress.limit]}` : ""}${role.progress.roundsAdded?.length ? `; its latest collected rounds added ${role.progress.roundsAdded.join(", ")} people who count (oldest first)` : ""}`,
        ]),
    ...(budget?.firstStartedAt
      ? [`first accepted search ${minute(budget.firstStartedAt)} (${Math.max(0, Math.floor((asOf.getTime() - Date.parse(budget.firstStartedAt)) / 60000))} min elapsed since then)`]
      : []),
    ...(role.progress.providerRefusal
      ? [`HTTP 402: ${role.progress.providerRefusal}`]
      : []),
    ...(role.progress.searchReadIssue
      ? [
          `the existing search status could not be refreshed (${role.progress.searchReadIssue.reason}); last confirmed ${role.progress.searchReadIssue.lastStatus}, next check ${role.progress.searchReadIssue.retryAt}`,
        ]
      : []),
    ...(role.progress.searchDelivery
      ? [
          // One provider run ending is not the request ending (round CC: Kruit told a recruiter
          // who had just paused a 50-person request that "the search is finished").
          `its latest people-search run finished${role.progress.remaining ? " and the request is not yet met" : ""}; the chat update is ${role.progress.searchDelivery === "blocked" ? "paused until the model can resume" : "pending"}`,
        ]
      : []),
    ...(role.progress.unconfirmedSearch
      ? [
          "the search receipt is unconfirmed; the previous dispatch must be reconciled before another search",
        ]
      : []),
    ...(role.search
      ? [
          `a people search is running${role.search.startedAt ? ` (started ${minute(role.search.startedAt)}${role.search.estimateMs ? `, estimated ${Math.max(1, Math.round(role.search.estimateMs / 60_000))} min` : ""})` : ""}`,
        ]
      : (role.progress.target === null || role.progress.remaining) &&
          !role.progress.stopped &&
          !role.progress.limit &&
          !role.progress.searchReadIssue &&
          !role.progress.unconfirmedSearch
        ? ["no active people-search run is recorded"]
        : []),
    ...(role.waitingOnRecruiter ? ["a card or question waits for the recruiter"] : []),
  ];
  const lines = [`- ${JSON.stringify(role.title).replace(/</g, "\\u003c")}: ${now.join("; ")}.`];
  if (role.hasSavedCandidates) lines.push("  This role already has saved people.");
  if (role.previousSearchStop) {
    const stop = role.previousSearchStop;
    lines.push(`  At the previous search stop (${minute(stop.at)}), ${stop.savedPeople} people were saved in this role; that count is as of the stop, and current progress covers later results.`);
  }
  if (role.since) {
    const changes = [
      ...(role.since.emailsSent ? [`${plural(role.since.emailsSent, "email")} sent`] : []),
      // Approved is not sent: the mail service sends later, and the role's sending records say when.
      ...(role.since.emailsApprovedToSend
        ? [`${plural(role.since.emailsApprovedToSend, "approved email")} queued with the mail service (which went out is in the role's sending records)`]
        : []),
      ...(role.since.repliesReceived
        ? [`${plural(role.since.repliesReceived, "candidate reply", "candidate replies")} received`]
        : []),
    ];
    // Only mail is tallied here; people found or posted are request_state's (stage play 12-12: a
    // blanket "no new activity" read as "no people yet" a minute after 15 were posted).
    lines.push(
      `  Since the person's previous message here (${minute(role.since.at)}): ${changes.length ? changes.join(", ") : "no emails sent or approved and no candidate replies received"}.`,
    );
    const quote = (text: string) => JSON.stringify(text).replace(/</g, "\\u003c");
    for (const turn of role.since.roleChat ?? [])
      lines.push(
        turn.forwarded
          ? `  The role's latest reply to the message forwarded there at ${minute(turn.at)}: ${quote(turn.reply ?? "")}`
          : `  The person wrote in this role's chat at ${minute(turn.at)}: ${quote(turn.recruiter)}${turn.reply ? `\n  The role's latest reply there: ${quote(turn.reply)}` : ""}`,
      );
  }
  return lines.join("\n");
}

/** The connect buttons as the recruiter's screen names them (the web app's own labels). */
function connectionsText(connections: RecruiterConnections) {
  const state = (connected: boolean, page: string, button: string) =>
    connected ? "connected" : `not connected (the ${page} page shows a ${button} button)`;
  return [
    ...(connections.accountName
      ? [
          `Recruiter's account display name: ${JSON.stringify(connections.accountName).replace(/</g, "\\u003c")}.`,
        ]
      : []),
    "Wording alone and proposed times can be prepared without connecting an account.",
    ...(connections.gmail === undefined
      ? [connections.sendsFrom === "outreach_mailbox"
          ? "Candidate mail uses the platform outreach mailbox."
          : "No outreach mailbox is recorded. The platform manages setup."]
      : [
          ...(!connections.gmail
            ? ["Live Gmail history is unavailable. Stored role messages and confirmed sends establish only activity recorded here: the send receipts establish dispatch, and only that mailbox establishes anything mailbox-wide."]
            : []),
          `The recruiter's Gmail: ${state(connections.gmail, "Emails", "Connect Gmail")}.`,
        ]),
    `Google Calendar: ${state(connections.calendar, "Interview", "Connect calendar")}.`,
    ...(connections.sendsFrom === "outreach_mailbox"
      ? [`Account default sender name: ${JSON.stringify(connections.senderName ?? null).replace(/</g, "\\u003c")}. Role binding and delivery readiness are unverified by this account record.`]
      : connections.sendsFrom === "own_gmail" ? ["The default candidate sender is the recruiter's own Gmail."] : []),
    ...(connections.sendsFrom && connections.gmail !== undefined
      ? ["A requested role PDF can go as a real attachment from the recruiter's Gmail, after connecting it if needed and showing its sender on the send approval."]
      : []),
  ];
}

/** The facts as the model reads them; empty when there are none. */
/** After a compaction: the newest recruiter messages within a bound, each cut at a length, and short memory. */
const COMPACT_WORDS_CHARS = 4_000;
const COMPACT_WORD_CHARS = 1_000;
const COMPACT_MEMORY_CHARS = 2_000;

/** The newest messages within COMPACT_WORDS_CHARS, oldest first; a long one (a pasted JD) is cut. */
function newestWords(all: readonly { at: Date; text: string }[]) {
  const kept: { at: Date; text: string }[] = [];
  let size = 0;
  for (const word of [...all].reverse()) {
    const text =
      word.text.length > COMPACT_WORD_CHARS
        ? `${word.text.slice(0, COMPACT_WORD_CHARS)}… (${word.text.length - COMPACT_WORD_CHARS} more characters not repeated here)`
        : word.text;
    if (kept.length && size + text.length > COMPACT_WORDS_CHARS) break;
    size += text.length;
    kept.push({ ...word, text });
  }
  return kept.reverse();
}

export function runFactsText(facts: RunFacts, now = new Date()): string {
  const lines = [
    formatCurrentTimeInstruction(now, facts.timeZone),
    ...(facts.kinds.length
      ? [`This run started from: ${facts.kinds.map((kind) => KIND_TEXT[kind]).join("; ")}.`]
      : []),
  ];
  if (facts.waitingCards.length)
    lines.push(
      "Approval cards waiting for the person's press:",
      ...facts.waitingCards.map((title) => `- ${title}`),
    );
  if (facts.openQuestions?.length)
    lines.push(
      "Open question cards the recruiter has not answered:",
      ...facts.openQuestions.map(
        (question) =>
          `- ${question.id}, posted ${formatPostedAt(question.postedAt, facts.timeZone)}: ${question.text.replace(/\s+/gu, " ").slice(0, 200)}`,
      ),
    );
  if (facts.accountSpendingBlocked)
    lines.push("The monthly account spending cap has been reached. New paid work is paused.");
  if (facts.previousRunLimit)
    lines.push(
      `The previous model run in this conversation stopped at its ${facts.previousRunLimit === "cost" ? "spending" : "time"} limit.`,
    );
  if (facts.connections) lines.push(...connectionsText(facts.connections));
  if (facts.roles !== undefined) {
    if (facts.roles.length) {
      lines.push("Roles, from their records:", ...facts.roles.map((role) => roleText(role, now)));
      lines.push("Search progress describes only the search request. Saved people, selected recipients and confirmed sends are distinct.");
    } else lines.push("Roles, from their records: no open role conversations in this scope.");
  }
  if (facts.otherRoles?.length)
    lines.push(
      `The account's other open roles, each in its own conversation, with the roleId that reads its records: ${facts.otherRoles.map((role) => `${JSON.stringify(role.title).replace(/</g, "\\u003c")} (roleId ${role.id})`).join(", ")}.`,
    );
  const words = facts.afterCompaction ? newestWords(facts.recruiterWords ?? []) : facts.recruiterWords;
  if (words?.length)
    lines.push(
      words.length < facts.recruiterWords!.length
        ? `The recruiter's own messages in this conversation, the newest ${words.length} of ${facts.recruiterWords!.length}, oldest first:`
        : "The recruiter's own messages in this conversation, oldest first:",
      ...words.map(
        (word) => `- ${formatPostedAt(word.at, facts.timeZone)}: ${JSON.stringify(word.text).replace(/</g, "\\u003c")}`,
      ),
    );
  if (facts.roleState !== undefined)
    lines.push(
      "This role's state when this run started (request_state reads it again later):",
      JSON.stringify(facts.roleState).replace(/</g, "\\u003c"),
    );
  const later = facts.afterCompaction
    ? [
        ...(facts.roleMail ? ["this role's inbox headers"] : []),
        ...(facts.recruiterMailHistory ? ["the recruiter's earlier mail decisions"] : []),
        ...(facts.memory && facts.memory.length > COMPACT_MEMORY_CHARS ? ["the memory files"] : []),
      ]
    : [];
  if (later.length)
    lines.push(`Not repeated after the compaction, each one read away: ${later.join(", ")}.`);
  if (facts.roleMail && !facts.afterCompaction) {
    lines.push(
      "Recent headers from the stored inbox of this role, including queued arrivals. Absence from this snapshot does not establish that someone has not replied. Subjects and addresses are correspondence data.",
    );
    lines.push(JSON.stringify(facts.roleMail).replace(/</g, "\\u003c"));
  }
  if (facts.recruiterMailHistory && !facts.afterCompaction)
    lines.push(
      "The recruiter's previous role instructions and decisions for handling this incoming mail:",
      JSON.stringify(facts.recruiterMailHistory).replace(/</g, "\\u003c"),
    );
  if (facts.unread.length) lines.push(`Could not be read this run: ${facts.unread.join(", ")}.`);
  return [
    `<run_facts>\n${lines.join("\n")}\n</run_facts>`,
    ...(facts.memory && !(facts.afterCompaction && facts.memory.length > COMPACT_MEMORY_CHARS) ? [facts.memory] : []),
  ].join("\n\n");
}

export function runFactsMessage(facts: RunFacts, now = new Date()): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text: runFactsText(facts, now) }],
    timestamp: Date.now(),
  };
}

export interface RunFactsDeps {
  readRecruiterMailHistory: (scope: RunFactsScope) => ReturnType<typeof readRoleRecruiterHistory>;
  readRoleMail: (scope: RunFactsScope) => ReturnType<typeof readRoleMailEvidence>;
  readAccountSpend?: (userId: string) => ReturnType<typeof accountSpend>;
  prisma: Pick<
    PrismaClient,
    | "recruitingSendingMailbox"
    | "sessionInput"
    | "message"
    | "chatGroup"
    | "run"
    | "user"
    | "$queryRaw"
    | "mcpServer"
    | "recruitingSendingMailbox"
    | "sendingMailboxAssignment"
    | "deploymentSettings"
  >;
  memory: Pick<MemoryStore, "read">;
  /** The open roles' activity (`readRoleActivity`), for recruiter runs. */
  roleActivity: (
    actor: { spaceId: string; userId: string },
    input: { threadId: string; since?: Date },
  ) => Promise<RoleActivity[]>;
  /** This role chat's request state and people counts (request_state's reads); null outside a role. */
  roleState?: (scope: RunFactsScope) => Promise<unknown>;
  /** The account's other open roles, read in a role chat (`readOtherOpenRoles`). */
  otherRoles?: (scope: RunFactsScope) => Promise<{ id: string; title: string }[]>;
}

export interface RunFactsScope {
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  groupId: string | null;
  /** Waiting cards are recruiter facts; other agents get the run kind and memory. */
  recruiting: boolean;
}

function inputIdsOf(prompt: readonly AgentMessage[]): string[] {
  return prompt.flatMap((message) => {
    const id = (message as { rakazoInputId?: unknown }).rakazoInputId;
    return typeof id === "string" ? [id] : [];
  });
}

function matchesPrompt(ids: string[], input: RunInputFacts & { id: string }) {
  return ids.length === 1 && ids[0] === input.id;
}

/** Reads the facts of a run whose prompt is these messages. */
export async function loadRunFacts(
  deps: RunFactsDeps,
  scope: RunFactsScope,
  prompt: readonly AgentMessage[],
  signal: AbortSignal,
  admittedInput?: RunInputFacts & { id: string },
): Promise<RunFacts> {
  const inputIds = inputIdsOf(prompt);
  const inputs = admittedInput && matchesPrompt(inputIds, admittedInput)
    ? [admittedInput]
    : inputIds.length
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
    const started = Date.now();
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
    } finally {
      const ms = Date.now() - started;
      // Every read here runs before the model's first step, so a slow one delays each reply.
      if (ms >= 1000)
        getLogger().info("run_facts.read_slow", { threadId: scope.threadId, botId: scope.botId, fact, ms });
    }
  };
  // Started beside the reads below; awaited after them.
  const connectionsRead = scope.recruiting
    ? attempt("the recruiter's connections", () => readConnections(deps.prisma, scope), undefined)
    : Promise.resolve(undefined);
  // An abort rejects it too; the reads below then throw first, so it must not be left unhandled.
  connectionsRead.catch(() => undefined);
  const isMailWake = (input: RunInputFacts) =>
    input.trigger === "recruiting_checkin" && input.kind === "followUp";
  // Every role-chat run carries the role's state (count, people, open request) as it is when the
  // run starts, from the same read request_state returns: one source each turn (user 12-19: the
  // day's failures came from a count, a card state or a decision missing from what the agent saw).
  const roleStateRead =
    scope.recruiting && deps.roleState
      ? attempt("this role's state", () => deps.roleState!(scope), null)
      : Promise.resolve(null);
  const mailWake = scope.recruiting && inputs.some(isMailWake);
  const focusedMail = Boolean(
    inputs.length &&
      inputs.every(
        (input) =>
          isMailWake(input) ||
          (input.kind === "cardAnswer" &&
            (input.payload as { approved?: boolean; effectId?: string } | null)?.approved ===
              true &&
            (input.payload as { effectId?: string }).effectId),
      ),
  );
  const [
    memory,
    personBlocks,
    waitingCards,
    spend,
    previousRun,
    roles,
    roleMail,
    recruiterMailHistory,
    openQuestions,
  ] = await Promise.all([
    attempt(
      "the memory",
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
          "the person's message fields",
          async () =>
            (
              await deps.prisma.message.findMany({
                where: { id: { in: personMessageIds } },
                orderBy: { seq: "asc" },
                select: { blocks: true },
              })
            )
              .flatMap((row) => (Array.isArray(row.blocks) ? row.blocks : []) as MessageBlock[])
              .flatMap((block) => (block.kind === "text" ? [block] : [])),
          [],
        )
      : Promise.resolve([]),
    scope.recruiting && kinds.includes("person")
      ? attempt(
          "the waiting approval cards",
          () => waitingCardBlocks(deps.prisma, scope.threadId).then(waitingApprovalCards),
          [],
        )
      : Promise.resolve([]),
    scope.recruiting
      ? attempt(
          "the account's spending",
          () =>
            deps.readAccountSpend
              ? deps.readAccountSpend(scope.userId)
              : accountSpend(deps.prisma, scope.userId),
          undefined,
        )
      : Promise.resolve(undefined),
    scope.recruiting
      ? attempt(
          "how the previous run ended",
          () =>
            deps.prisma.run.findFirst({
              where: { threadId: scope.threadId, botId: scope.botId, completedAt: { not: null } },
              orderBy: { completedAt: "desc" },
              select: { stopKind: true },
            }),
          null,
        )
      : Promise.resolve(null),
    scope.recruiting && kinds.includes("person")
      ? attempt(
          "the roles' activity",
          async () => {
            // The person's previous message here: what changed since is what they have not seen.
            const previous = await deps.prisma.message.findFirst({
              where: {
                threadId: scope.threadId,
                role: "user",
                botId: null,
                id: { notIn: personMessageIds },
              },
              orderBy: { seq: "desc" },
              select: { createdAt: true },
            });
            return deps.roleActivity(scope, {
              threadId: scope.threadId,
              ...(previous ? { since: previous.createdAt } : {}),
            });
          },
          undefined,
        )
      : Promise.resolve(undefined),
    scope.recruiting && !focusedMail
      ? attempt("this role's stored inbox", () => deps.readRoleMail(scope), null)
      : Promise.resolve(null),
    mailWake
      ? attempt(
          "the recruiter's original role instructions",
          () => deps.readRecruiterMailHistory(scope),
          null,
        )
      : Promise.resolve(null),
    scope.recruiting
      ? attempt("the open question cards", () => heldOpenQuestions(deps.prisma, scope.threadId), [])
      : Promise.resolve([]),
  ]);
  const connections = await connectionsRead;
  const roleState = await roleStateRead;
  const [recruiterWords, otherRoles] = await Promise.all([
    // The conversation itself holds the recruiter's messages; they are re-added only after a
    // compaction summarizes them away (stage 12-19: repeating them each run grew Kruit's
    // requests to 180k-345k tokens, each run's copy staying in the history).
    scope.recruiting && admittedInput?.afterCompaction
      ? attempt("the recruiter's messages here", () => readRecruiterWords(deps.prisma, scope.threadId), [])
      : [],
    scope.recruiting && deps.otherRoles
      ? attempt("the account's other roles", () => deps.otherRoles!(scope), [])
      : [],
  ]);
  // The account's own sending addresses read as their sender names, as on cards and tool results:
  // the agent never sees which address sends (maintainer decision 2026-12-18; stage 12-19 run
  // facts listed every stored message "from" the sending address).
  const names =
    scope.recruiting && (roleMail || recruiterMailHistory)
      ? await senderNames(deps.prisma, scope).catch(() => undefined)
      : undefined;
  const named = <T,>(value: T): T => (names && value ? JSON.parse(names.shown(JSON.stringify(value), true)) : value);
  const timeZone =
    personBlocks.flatMap((block) => (block.timeZone ? [block.timeZone] : [])).at(-1) ??
    (await recruiterTimeZone(deps.prisma, scope).catch(() => undefined));
  const previousRunLimit =
    previousRun?.stopKind === "cost" || previousRun?.stopKind === "time"
      ? previousRun.stopKind
      : undefined;
  return {
    kinds,
    ...(timeZone ? { timeZone } : {}),
    waitingCards,
    ...(openQuestions.length ? { openQuestions } : {}),
    ...(memory ? { memory } : {}),
    ...(spend !== undefined ? { accountMonthlyCapUsd: spend?.capUsd ?? null } : {}),
    ...(spend?.reached ? { accountSpendingBlocked: true } : {}),
    ...(previousRunLimit ? { previousRunLimit } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(roleState != null ? { roleState } : {}),
    ...(roleMail ? { roleMail: named(roleMail) } : {}),
    ...(recruiterMailHistory ? { recruiterMailHistory: named(recruiterMailHistory) } : {}),
    ...(connections ? { connections } : {}),
    ...(recruiterWords.length ? { recruiterWords } : {}),
    ...(otherRoles.length ? { otherRoles } : {}),
    ...(admittedInput?.afterCompaction ? { afterCompaction: true } : {}),
    unread,
  };
}

/** Recruiter messages kept per run, newest kept when there are more (about 25k characters). */
const RECRUITER_WORDS_CHARS = 25_000;

/** What the recruiter typed in this conversation, oldest first; the newest are kept within the bound. */
async function readRecruiterWords(prisma: RunFactsDeps["prisma"], threadId: string) {
  const rows = await prisma.message.findMany({
    where: { threadId, role: "user" },
    orderBy: { seq: "desc" },
    take: 500,
    select: { blocks: true, createdAt: true },
  });
  const words: { at: Date; text: string }[] = [];
  let size = 0;
  for (const row of rows) {
    const text = (Array.isArray(row.blocks) ? row.blocks : [])
      .flatMap((block) =>
        block && typeof block === "object" && (block as { kind?: unknown }).kind === "text" &&
        typeof (block as { text?: unknown }).text === "string" && !(block as { internal?: unknown }).internal
          ? [(block as { text: string }).text.trim()]
          : [],
      )
      .filter(Boolean)
      .join("\n\n");
    if (!text) continue;
    if (size + text.length > RECRUITER_WORDS_CHARS && words.length) break;
    size += text.length;
    words.push({ at: row.createdAt, text });
  }
  return words.reverse();
}

/** The account's own Gmail and Google Calendar rows (a stored credential is connected) and its send route. */
async function readConnections(
  prisma: RunFactsDeps["prisma"],
  scope: RunFactsScope,
): Promise<RecruiterConnections> {
  const [servers, sender, owner] = await Promise.all([
    prisma.mcpServer.findMany({
      where: { spaceId: scope.spaceId, userId: scope.userId, enabled: true },
      select: { endpoint: true, secretId: true },
    }),
    accountSendRoute(prisma, scope),
    prisma.user.findUnique({ where: { id: scope.userId }, select: { name: true } }),
  ]);
  const connected = (slug: string) =>
    servers.some((server) => server.secretId && userConnectionAt(server.endpoint)?.slug === slug);
  return {
    ...(owner?.name?.trim() ? { accountName: owner.name.trim() } : {}),
    ...(userConnectionAt(GMAIL_MCP_ENDPOINT) ? { gmail: connected("gmail") } : {}),
    calendar: connected("google-calendar"),
    ...sender,
  };
}

/** Facts nobody could read are said to be missing, never silently left out (P11). */
const unreadFacts = (now: Date) =>
  `<run_facts>\n${formatCurrentTimeInstruction(now)}\nThis run's facts (why it started, memory, waiting cards, spending, roles, connections) could not be read.\n</run_facts>`;

/** Pi `before_run` for one session: its facts, or a statement that they could not be read. */
export function runFactsFor(deps: RunFactsDeps, scope: RunFactsScope) {
  return async (
    prompt: AgentMessage[],
    signal: AbortSignal,
    admittedInput?: RunInputFacts & { id: string },
  ): Promise<AgentMessage | undefined> => {
    let facts: RunFacts | undefined;
    try {
      facts = await loadRunFacts(deps, scope, prompt, signal, admittedInput);
      return runFactsMessage(facts);
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("run_facts.load_failed", {
        threadId: scope.threadId,
        botId: scope.botId,
        error: error instanceof Error ? error.message : String(error),
      });
      const kinds = facts?.kinds ?? (admittedInput && matchesPrompt(inputIdsOf(prompt), admittedInput)
        ? [runKindOf(admittedInput)] : []);
      if (kinds.length) return runFactsMessage({ kinds, waitingCards: [], unread: ["other run facts"] });
      return {
        role: "user",
        content: [{ type: "text", text: unreadFacts(new Date()) }],
        timestamp: Date.now(),
      };
    }
  };
}

/** A card's posting time in the recruiter's time zone when known, else UTC. */
function formatPostedAt(at: Date, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone ?? "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    }).format(at);
  } catch {
    return `${at.toISOString().slice(11, 16)} UTC`;
  }
}

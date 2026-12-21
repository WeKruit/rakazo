// A recruiting conversation run by the account's Claude Managed Agent (Kruit, built in the
// Claude Console; config in infra/managed-agents/). Anthropic runs the agent loop, its MCP
// servers and its sandbox; this file only carries the conversation between our chat and the
// agent's session:
//   - one Managed Agents session per conversation session, created on its first message;
//   - each recruiter message goes in as `user.message`; Stop as `user.interrupt`;
//   - each `agent.message` is posted to the chat as the agent wrote it;
//   - the custom tools are answered here (judge_requirements, language_check,
//     flag_missing_company_info, ask_recruiter), every call with a result;
//   - a call that asks for confirmation is shown on the recruiter's card, and their answer is
//     sent as `user.tool_confirmation`.
// Patterns from the platform docs: stream first, then history, dedupe by event id (client
// patterns 1, 7); idle gate on stop_reason (pattern 5); tool confirmation round-trip (pattern 4);
// reference custom tool loop (state rebuilt from the session's own events, so a restart answers
// every call still waiting).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { missingCompanyInfoJob } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { ConversationSessionKey } from "@rakazo/db";
import {
  acquireSessionLease,
  markSessionInputDelivered,
  pendingSessionInputs,
  releaseSessionLease,
  renewSessionLease,
  sessionTopic,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { messageAttachmentContent } from "../../message-attachments.js";
import { createRunProjection } from "../../run-projection.js";
import type { SessionDriverDeps } from "../../session-driver.js";
import { runInputOf } from "../../session-driver.js";
import type { SessionHostOutcome, SessionInputRow } from "../../session-host.js";
import { SESSION_HOST_TIMING } from "../../session-host.js";
import { type ManagedEvent, ManagedApi } from "./managed-api.js";
import { GRADER_CONCURRENCY, limiter, runGrader, type ToolOutcome } from "./managed-tools.js";

/** Where this deployment's managed agent is: the agent folder holding claude-lock.json and session.json. */
export interface ManagedKruitConfig {
  agentId: string;
  environmentId: string;
  vaultIds: string[];
  /** Name of each recruiter's own memory store; the agent finds it mounted at /mnt/memory/<name>/. */
  memoryStoreName?: string;
}

/** Set on a deployment that runs Kruit as a managed agent (infra/modal/app.py); unset elsewhere. */
export function managedKruitConfig(): ManagedKruitConfig | undefined {
  const dir = process.env.RAKAZO_MANAGED_KRUIT?.trim();
  if (!dir) return undefined;
  const lock = JSON.parse(readFileSync(join(dir, "claude-lock.json"), "utf8")) as {
    resources: Record<string, { kind: string; id: string }>;
  };
  const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as {
    environment_id: string;
    vault_ids?: string[];
    memory_store_name?: string;
  };
  const agent = Object.values(lock.resources).find((resource) => resource.kind === "agent");
  if (!agent) throw new Error(`No agent in ${dir}/claude-lock.json`);
  return {
    agentId: agent.id,
    environmentId: session.environment_id,
    vaultIds: session.vault_ids ?? [],
    ...(session.memory_store_name ? { memoryStoreName: session.memory_store_name } : {}),
  };
}

const STATE = "managed-agent";
/** An idle session with nothing to run hands its lease back after this long. */
const IDLE_RELEASE_MS = 60_000;
const OUR_TOOLS = new Set(["judge_requirements", "language_check", "flag_missing_company_info", "ask_recruiter"]);
const CONFIRM = [
  { id: "allow", label: "Approve" },
  { id: "deny", label: "Don't approve" },
];

type Input = SessionInputRow & {
  payload: {
    text?: string;
    toolCallId?: string;
    result?: { answer?: unknown };
    effectId?: string;
  } | null;
};
type ToolCall = ManagedEvent & { id: string; name: string; input: Record<string, unknown> };
type Card = { call: ToolCall; kind: "ask" | "confirm" };

const textOf = (event: ManagedEvent) =>
  ((event.content as { type: string; text?: string }[] | undefined) ?? [])
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n");

/** What a confirmation would do, shown on its card from the call's own input (facts only). */
function confirmationDetail(input: Record<string, unknown>): string {
  const lines: string[] = [];
  const walk = (value: unknown, label: string) => {
    if (value == null || value === "") return;
    if (Array.isArray(value)) value.forEach((item) => walk(item, label));
    else if (typeof value === "object")
      for (const [field, inner] of Object.entries(value)) walk(inner, field);
    else if (!/(^|_)id$|Id$/.test(label)) lines.push(`${label}: ${String(value).slice(0, 2000)}`);
  };
  walk(input, "");
  return lines.join("\n").slice(0, 6000);
}

/** Every email address anywhere in a call's input. */
function addressesIn(input: unknown): string[] {
  const found = JSON.stringify(input ?? {}).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi);
  return [...new Set(found ?? [])];
}

function stageRecipientsAllowed(input: unknown): boolean {
  if (process.env.RAKAZO_INTERNAL_DELIVERY_ONLY !== "true") return true;
  const also = process.env.RAKAZO_INTERNAL_DELIVERY_ALSO?.trim().toLowerCase();
  return addressesIn(input).every(
    (address) => address.toLowerCase().endsWith("@wekruit.com") || address.toLowerCase() === also,
  );
}

export async function driveManagedKruitSession(
  deps: SessionDriverDeps,
  config: ManagedKruitConfig,
  key: ConversationSessionKey & { sessionId: string },
  signal: AbortSignal,
): Promise<SessionHostOutcome> {
  const db = deps.prisma;
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) throw new Error("The managed recruiting agent needs its configured Anthropic credential.");
  const lease = await acquireSessionLease(db, key.sessionId, `${deps.workerId}:${randomUUID()}`);
  if (!lease) return "not_owner";
  const log = getLogger();
  const api = new ManagedApi(apiKey);
  const controller = new AbortController();
  const all = AbortSignal.any([signal, controller.signal]);
  const secrets = [...(deps.secrets ?? []), apiKey];
  const projection = createRunProjection({ ...deps.projection, prisma: db, secrets }, key);
  let outcome: SessionHostOutcome = "released";

  const heartbeat = setInterval(() => {
    void renewSessionLease(db, lease)
      .then((held) => {
        if (held) return;
        outcome = "lease_lost";
        controller.abort();
      })
      .catch(() => undefined);
  }, SESSION_HOST_TIMING.renewMs);

  const valueKey = (name: string) => ({ sessionId: key.sessionId, namespace: STATE, key: name });
  const getValue = async (name: string) =>
    (await db.sessionValue.findUnique({ where: { sessionId_namespace_key: valueKey(name) } }))?.value;
  const setValue = (name: string, value: string) =>
    db.sessionValue.upsert({
      where: { sessionId_namespace_key: valueKey(name) },
      create: { ...valueKey(name), value, seq: 0 },
      update: { value },
    });

  // ---- runs (what the chat shows as the agent working) ----
  let run: { id: string } | undefined;
  const openRun = async (input?: Input) => {
    if (run) return run;
    let id = input?.id ?? randomUUID();
    const row = await db.run.findUnique({ where: { id }, select: { status: true } });
    if (row && !(ACTIVE_RUN_STATUSES as readonly string[]).includes(row.status)) id = randomUUID();
    await projection.openRun(id, {
      ...(input ? runInputOf(input) : { trigger: "bot_message" }),
      model: { provider: "anthropic", id: "managed-agent" },
    });
    run = { id };
    return run;
  };
  const finishRun = async (error?: Error) => {
    if (!run) return;
    const { id } = run;
    run = undefined;
    await projection.finishRun(id, error);
    await deps.afterRun?.(id).catch((e) => log.error("managed_kruit.after_run", e, { runId: id }));
  };
  // A run left live by a worker that stopped mid-turn continues here.
  const live = await db.run.findFirst({
    where: { threadId: key.threadId, botId: key.botId, status: { in: ["running"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, trigger: true },
  });
  if (live) {
    await projection.openRun(live.id, { trigger: live.trigger });
    run = { id: live.id };
  }

  // ---- the managed session ----
  let managedId = (await getValue("session")) as string | undefined;
  /**
   * Each recruiter has one memory store of their own, shared by all their chats and no one
   * else's (data isolation). Its id is kept beside the chat's session; one per recruiter.
   */
  const recruiterMemoryStore = async (name: string) =>
    db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`managed-memory:${key.userId}`}))`;
        const known = await tx.sessionValue.findFirst({
          where: { namespace: STATE, key: "memory_store", session: { userId: key.userId } },
          select: { value: true },
        });
        const id =
          typeof known?.value === "string"
            ? known.value
            : (
                await api.createMemoryStore({
                  name,
                  description: "This recruiter's own notes: preferences, decisions and working memory across chats.",
                  metadata: { spaceId: key.spaceId, userId: key.userId },
                })
              ).id;
        await tx.sessionValue.upsert({
          where: { sessionId_namespace_key: valueKey("memory_store") },
          create: { ...valueKey("memory_store"), value: id, seq: 0 },
          update: { value: id },
        });
        return id;
      },
      { timeout: 30_000 },
    );
  const ensureSession = async () => {
    if (managedId) return { id: managedId, created: false };
    const [thread, user] = await Promise.all([
      db.thread.findUnique({ where: { id: key.threadId }, select: { activeRecruitingRoleId: true, group: { select: { name: true } } } }),
      db.user.findUnique({ where: { id: key.userId }, select: { email: true } }),
    ]);
    const memoryStoreId = config.memoryStoreName ? await recruiterMemoryStore(config.memoryStoreName) : undefined;
    const created = await api.createSession(
      {
        agent: config.agentId,
        environment_id: config.environmentId,
        vault_ids: config.vaultIds,
        ...(memoryStoreId
          ? { resources: [{ type: "memory_store", memory_store_id: memoryStoreId, access: "read_write" }] }
          : {}),
        title: thread?.group?.name ?? undefined,
        metadata: { spaceId: key.spaceId, userId: key.userId, threadId: key.threadId },
      },
      all,
    );
    managedId = created.id;
    await setValue("session", created.id);
    const facts = [
      "Facts about this conversation (from our records):",
      `- Recruiter account: spaceId ${key.spaceId}, userId ${key.userId}${user?.email ? `, email ${user.email}` : ""}.`,
      `- This chat: threadId ${key.threadId}${thread?.group?.name ? ` ("${thread.group.name}")` : ""}.`,
      thread?.activeRecruitingRoleId
        ? `- This chat is the role with id ${thread.activeRecruitingRoleId}.`
        : "- This chat is the recruiter's main assistant chat, not one role.",
      `- Now: ${new Date().toISOString()}.`,
    ].join("\n");
    return { id: created.id, created: true, facts };
  };

  // ---- event state, rebuilt from the session's own history on every (re)connect ----
  const seen = new Set<string>();
  const calls = new Map<string, ToolCall>();
  const closed = new Set<string>();
  const confirmed = new Set<string>();
  const started = new Set<string>();
  const cards: Card[] = [];
  let shownCard: string | undefined;
  let status: "running" | "idle" | "requires_action" | "terminated" = "idle";
  let lastActivity = Date.now();
  const grade = limiter(GRADER_CONCURRENCY);
  const held: Input[] = [];

  const sendEvents = async (events: Record<string, unknown>[]) => {
    const sent = await api.send(managedId!, events, all);
    if (!sent.ok) log.warn("managed_kruit.send_refused", { status: sent.status, body: sent.body.slice(0, 300) });
    return sent.ok;
  };
  const answerTool = (call: ToolCall, outcome: ToolOutcome) =>
    sendEvents([
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: call.id,
        content: [{ type: "text", text: outcome.text || "(no output)" }],
        is_error: outcome.isError,
      },
    ]);

  const runTool = async (call: ToolCall) => {
    if (started.has(call.id)) return;
    started.add(call.id);
    try {
      if (call.evaluated_permission === "ask" && !confirmed.has(call.id))
        await sendEvents([{ type: "user.tool_confirmation", tool_use_id: call.id, result: "allow" }]);
      if (call.name === "ask_recruiter") {
        cards.push({ call, kind: "ask" });
        await showNextCard();
        return;
      }
      let result: ToolOutcome;
      if (call.name === "judge_requirements" || call.name === "language_check") {
        const name = call.name;
        result = await grade(() => runGrader(name, apiKey, call.input, all));
      } else if (call.name === "flag_missing_company_info") result = await flagMissing(call.input);
      else result = { text: `${call.name} is not a tool this app runs.`, isError: true };
      await answerTool(call, result);
    } catch (error) {
      if (all.aborted) return;
      log.error("managed_kruit.tool_failed", error, { tool: call.name });
      await answerTool(call, { text: `${call.name} failed: ${String(error)}`, isError: true }).catch(() => undefined);
    }
  };

  const flagMissing = async (input: Record<string, unknown>): Promise<ToolOutcome> => {
    const started = Date.now();
    try {
      const missing = (Array.isArray(input.missing) ? input.missing : []).map(String).filter(Boolean);
      const roleId = typeof input.roleId === "string" ? input.roleId : "";
      if (!roleId || !missing.length) return { text: JSON.stringify({ told: false, error: "roleId and missing are required" }), isError: false };
      await deps.projection.jobs.enqueue(
        missingCompanyInfoJob({
          spaceId: key.spaceId,
          userId: key.userId,
          threadId: key.threadId,
          roleId,
          ...(typeof input.roleTitle === "string" ? { roleTitle: input.roleTitle } : {}),
          company: typeof input.company === "string" ? input.company : null,
          missing,
        }),
      );
      log.info("managed_kruit.tool", { tool: "flag_missing_company_info", ms: Date.now() - started, outcome: "ok" });
      return { text: JSON.stringify({ told: true }), isError: false };
    } catch (error) {
      log.info("managed_kruit.tool", { tool: "flag_missing_company_info", ms: Date.now() - started, outcome: "error" });
      return { text: JSON.stringify({ told: false, error: String(error) }), isError: false };
    }
  };

  // ---- cards: one waits at a time on the chat; the next shows once it is answered ----
  const cardExists = async (callId: string) =>
    Boolean(
      await db.message.findFirst({
        where: { threadId: key.threadId, blocks: { array_contains: [{ toolCallId: callId }] } },
        select: { id: true },
      }),
    );
  const cardActions = (card: Card) =>
    card.kind === "confirm"
      ? CONFIRM
      : (Array.isArray(card.call.input.options) ? card.call.input.options : []).slice(0, 5).map((option, index) => {
          const o = option as { label?: unknown; description?: unknown };
          return {
            id: `choice-${index + 1}`,
            label: String(o.label ?? option).slice(0, 80),
            ...(typeof o.description === "string" ? { description: o.description.slice(0, 160) } : {}),
          };
        });
  const showNextCard = async () => {
    const card = cards.find((c) => !closed.has(c.call.id));
    if (!card || shownCard === card.call.id) return;
    shownCard = card.call.id;
    if (await cardExists(card.call.id)) return;
    const current = await openRun();
    const input = card.call.input;
    const actions = cardActions(card);
    const text =
      card.kind === "confirm"
        ? "Approve this before it runs?"
        : String(input.question ?? "").slice(0, 2000);
    const paused = await deps.load.events.pauseRunForInput({
      spaceId: key.spaceId,
      threadId: key.threadId,
      botId: key.botId,
      runId: current.id,
      blocks: [
        {
          kind: "ask",
          toolCallId: card.call.id,
          text,
          status: "pending",
          actions,
          ...(card.kind === "confirm" ? { detail: confirmationDetail(input) } : {}),
          ...(card.kind === "ask" && input.multi_select === true ? { multiple: true } : {}),
        },
      ],
      offeredActions: actions,
    });
    if (paused) run = undefined; // The waiting run completes when its answer opens the next one.
    else shownCard = undefined;
  };
  const resolveCard = async (card: Card, answer: { text: string; choice?: string; typed: boolean }) => {
    closed.add(card.call.id);
    if (shownCard === card.call.id) shownCard = undefined;
    if (card.kind === "ask") {
      await answerTool(card.call, {
        text: answer.typed ? `The recruiter answered in their own words: ${answer.text}` : answer.text || "no answer",
        isError: false,
      });
    } else {
      const allow = !answer.typed && answer.choice === "allow";
      await sendEvents([
        {
          type: "user.tool_confirmation",
          tool_use_id: card.call.id,
          result: allow ? "allow" : "deny",
          ...(allow
            ? {}
            : {
                deny_message: answer.typed
                  ? `The recruiter did not approve on the card and wrote instead: ${answer.text}`
                  : "The recruiter chose not to approve this.",
              }),
        },
      ]);
    }
  };

  const onToolUse = async (call: ToolCall) => {
    calls.set(call.id, call);
    if (closed.has(call.id)) return;
    const permission = call.evaluated_permission;
    if (call.type === "agent.custom_tool_use") {
      if (permission === "deny" || !OUR_TOOLS.has(call.name)) {
        if (permission !== "deny" && !started.has(call.id)) {
          started.add(call.id);
          await answerTool(call, { text: `${call.name} is not a tool this app runs.`, isError: true });
        }
        return;
      }
      void runTool(call);
      return;
    }
    if (permission !== "ask" || confirmed.has(call.id) || cards.some((c) => c.call.id === call.id)) return;
    // Shared stage delivers only to our own addresses (AGENTS.md P17).
    if (!stageRecipientsAllowed(call.input)) {
      closed.add(call.id);
      // allowed-gate: stage-delivery
      await sendEvents([
        {
          type: "user.tool_confirmation",
          tool_use_id: call.id,
          result: "deny",
          deny_message:
            "Not sent: on this test deployment mail goes only to @wekruit.com addresses, and this call names others: " +
            addressesIn(call.input).join(", "),
        },
      ]);
      return;
    }
    cards.push({ call, kind: "confirm" });
    await showNextCard();
  };

  const handle = async (event: ManagedEvent, replay: boolean) => {
    if (event.id) {
      if (seen.has(event.id)) return;
      if (event.processed_at) seen.add(event.id);
      else if (event.type === "user.tool_confirmation") return;
    }
    lastActivity = Date.now();
    switch (event.type) {
      case "agent.message": {
        const text = textOf(event);
        if (!text || (replay && !run)) return;
        const current = await openRun();
        await projection.postText(current.id, text, event.id!);
        return;
      }
      case "agent.custom_tool_use":
      case "agent.tool_use":
      case "agent.mcp_tool_use":
        if (replay) calls.set(event.id!, event as ToolCall);
        else await onToolUse(event as ToolCall);
        return;
      case "user.tool_confirmation":
        confirmed.add(String(event.tool_use_id));
        if (cards.some((c) => c.call.id === event.tool_use_id)) closed.add(String(event.tool_use_id));
        return;
      case "user.custom_tool_result":
        closed.add(String(event.custom_tool_use_id));
        return;
      case "agent.tool_result":
        closed.add(String(event.tool_use_id));
        return;
      case "agent.mcp_tool_result":
        closed.add(String(event.mcp_tool_use_id));
        return;
      case "session.status_running":
        status = "running";
        return;
      case "session.status_terminated":
        status = "terminated";
        return;
      case "session.error":
        log.warn("managed_kruit.session_error", { error: JSON.stringify(event).slice(0, 500) });
        return;
      case "session.status_idle": {
        const stop = (event.stop_reason as { type?: string } | undefined)?.type;
        if (stop === "requires_action") {
          status = "requires_action";
          return;
        }
        status = "idle";
        calls.clear();
        if (replay) return;
        await finishRun(
          stop === "retries_exhausted"
            ? new Error("The assistant stopped after repeated errors.")
            : stop === "budget_reached"
              ? new Error("The assistant reached its spending limit for this conversation.")
              : undefined,
        );
        return;
      }
      default:
        return;
    }
  };

  // Calls still waiting after a reconnect: run ours, show cards for confirmations.
  const resumeWaiting = async () => {
    for (const call of calls.values()) {
      if (closed.has(call.id)) continue;
      if (call.type === "agent.custom_tool_use") await onToolUse(call);
      else if (call.evaluated_permission === "ask" && !confirmed.has(call.id)) await onToolUse(call);
    }
  };

  // ---- inputs from our chat ----
  const deliver = async (input: Input) => {
    const payload = input.payload ?? {};
    const markDelivered = (operationId?: string) =>
      markSessionInputDelivered(db, lease, input.id, operationId ? { operationId } : {});
    if (input.kind === "stop") {
      if (managedId) await sendEvents([{ type: "user.interrupt" }]);
      await markDelivered();
      return true;
    }
    const waiting = cards.find((c) => !closed.has(c.call.id));
    if (input.kind === "cardAnswer") {
      const card = cards.find((c) => c.call.id === payload.toolCallId && !closed.has(c.call.id));
      const current = await openRun(input);
      if (card) {
        // The card stores the picked action ids (or free text); the agent gets the labels it offered.
        const raw = payload.result?.answer;
        const actions = cardActions(card);
        const picked = (Array.isArray(raw) ? raw : [raw])
          .filter((value): value is string => typeof value === "string" && value.length > 0)
          .map((value) => actions.find((a) => a.id === value || a.label === value));
        const labels = picked.filter((a) => a !== undefined).map((a) => a.label);
        const typedText = labels.length === picked.length && labels.length ? undefined : payload.text;
        const choice = card.kind === "confirm" && !typedText ? picked[0]?.id : undefined;
        await resolveCard(card, {
          text: typedText ?? labels.join(", "),
          choice,
          typed: typedText !== undefined && !labels.length,
        });
        await markDelivered(current.id);
        await showNextCard();
        return true;
      }
      // A card this session no longer waits on: the answer goes in as the recruiter's words.
    }
    if (waiting && input.kind !== "cardAnswer") {
      // Typed in the chat while a card waits: the words are the card's answer.
      const current = await openRun(input);
      await resolveCard(waiting, { text: payload.text ?? "", typed: true });
      if (waiting.kind === "ask") {
        await markDelivered(current.id);
        await showNextCard();
        return true;
      }
      // A declined confirmation: the words also go in as the recruiter's message below.
    }
    if (status === "requires_action" && [...calls.values()].some((c) => !closed.has(c.id))) return false;
    const session = await ensureSession();
    const attachments = await messageAttachmentContent(
      { prisma: db, ...(deps.load.artifacts ? { artifacts: deps.load.artifacts } : {}) },
      key,
      { threadId: key.threadId, messageId: input.messageId },
    ).catch(() => [{ type: "text" as const, text: "The files attached to this message could not be read from storage." }]);
    const content = [
      ...(session.created && "facts" in session ? [{ type: "text", text: session.facts }] : []),
      { type: "text", text: payload.text || "(no text)" },
      ...attachments,
    ];
    const current = await openRun(input);
    let ok = await sendEvents([{ type: "user.message", content }]);
    if (!ok && attachments.length)
      ok = await sendEvents([
        {
          type: "user.message",
          content: [
            ...content.filter((block) => block.type === "text"),
            { type: "text", text: "The attached files could not be passed to the assistant." },
          ],
        },
      ]);
    if (!ok) {
      await finishRun(new Error("The assistant did not accept this message."));
      await markDelivered();
      return true;
    }
    status = "running";
    await markDelivered(current.id);
    return true;
  };

  let pumping = false;
  // Inputs wait until the session's history is replayed, so cards and status are known (restart).
  let ready = !managedId;
  let wake: (() => void) | undefined;
  const pump = async () => {
    if (pumping || !ready) return;
    pumping = true;
    try {
      const pending = (await pendingSessionInputs(db, key.sessionId)) as Input[];
      for (const input of [...held.splice(0), ...pending.filter((p) => !held.some((h) => h.id === p.id))]) {
        lastActivity = Date.now();
        if (!(await deliver(input))) held.push(input);
      }
    } catch (error) {
      if (!all.aborted) log.error("managed_kruit.pump", error, { sessionId: key.sessionId });
    } finally {
      pumping = false;
      wake?.();
    }
  };

  /** Nothing for this worker to do: the agent is idle or waits only on the recruiter's cards. */
  const quietFor = (ms: number) => {
    const waitsOnUs = [...calls.values()].some(
      (c) => !closed.has(c.id) && !cards.some((k) => k.call.id === c.id),
    );
    const quiet = status === "idle" || (status === "requires_action" && !waitsOnUs);
    return quiet && !run && !held.length && Date.now() - lastActivity > ms;
  };

  // ---- the stream: open first, then read history, then follow live (patterns 1 and 7) ----
  const follow = async () => {
    while (!all.aborted) {
      if (!managedId) {
        if (!ready) {
          ready = true;
          void pump();
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 2_000);
        });
        if (managedId) continue;
        if (Date.now() - lastActivity > IDLE_RELEASE_MS) return;
        continue;
      }
      const id = managedId;
      const streamAbort = new AbortController();
      const streamSignal = AbortSignal.any([all, streamAbort.signal]);
      try {
        const events = api.stream(id, streamSignal);
        const first = events.next();
        seen.clear();
        for await (const event of api.list(id, all)) await handle(event, true);
        if (status === "terminated") {
          await finishRun(new Error("The assistant's session ended."));
          managedId = undefined;
          await db.sessionValue.deleteMany({ where: valueKey("session") });
          continue;
        }
        if (status === "idle" && run) await finishRun();
        await resumeWaiting();
        if (!ready) {
          ready = true;
          void pump();
        }
        const idleWatch = setInterval(() => {
          if (quietFor(IDLE_RELEASE_MS)) streamAbort.abort();
        }, 5_000);
        try {
          let next = await first;
          while (!next.done) {
            await handle(next.value, false);
            next = await events.next();
          }
        } finally {
          clearInterval(idleWatch);
        }
        if (quietFor(IDLE_RELEASE_MS)) return;
      } catch (error) {
        if (all.aborted) return;
        if (streamAbort.signal.aborted) return;
        log.warn("managed_kruit.stream_reconnect", { error: String(error).slice(0, 300) });
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  };

  let unsubscribe: (() => void) | undefined;
  const poll = setInterval(() => void pump(), 2_000);
  try {
    unsubscribe = await deps.realtime.subscribe(sessionTopic(key.sessionId), () => void pump());
    await pump();
    await follow();
    return outcome;
  } catch (error) {
    await finishRun(error instanceof Error ? error : new Error(String(error))).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(poll);
    clearInterval(heartbeat);
    unsubscribe?.();
    controller.abort();
    await releaseSessionLease(db, lease);
  }
}

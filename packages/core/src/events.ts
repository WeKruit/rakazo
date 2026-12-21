import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { cloudAgentBlockFromPayload } from "./cloud-agent.js";

export function projectMessages(
  events: Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId?: string | null;
    createdAt: Date | string;
    id: string;
    threadId: string;
    botId?: string | null;
  }>,
): ThreadMessage[] {
  const messages: ThreadMessage[] = [];
  type LiveProjection = {
    blocks: MessageBlock[];
    meta: {
      id: string;
      threadId: string;
      seq: number;
      botId?: string;
      runId?: string;
      createdAt: string;
    };
  };
  const liveById = new Map<string, LiveProjection>();
  const liveSubagents = new Map<string, ThreadMessage>();
  const durableSubagents = new Set<string>();
  const liveProjection = (event: (typeof events)[number], createdAt: string): LiveProjection => {
    const id = progressMessageId(event);
    const existing = liveById.get(id);
    if (existing) return existing;
    const projection: LiveProjection = {
      blocks: [],
      meta: {
        id,
        threadId: event.threadId,
        seq: event.seq,
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        createdAt,
      },
    };
    liveById.set(id, projection);
    return projection;
  };
  const clearLive = (event: (typeof events)[number]) => {
    if (event.runId) liveById.delete(progressMessageId(event));
    else liveById.clear();
  };
  for (const event of events) {
    const payload = asRecord(event.payload);
    const createdAt =
      typeof event.createdAt === "string" ? event.createdAt : event.createdAt.toISOString();
    if (event.type === "thread.message.created") {
      const role = (payload.role as ThreadMessage["role"]) ?? "bot";
      if (role !== "user") clearLive(event);
      const blocks = (payload.blocks as MessageBlock[]) ?? [];
      for (const block of blocks) {
        if (block.kind === "subagent") {
          durableSubagents.add(block.agentId);
          liveSubagents.delete(block.agentId);
        }
      }
      messages.push({
        id: (payload.messageId as string) ?? event.id,
        threadId: event.threadId,
        seq: event.seq,
        role,
        blocks,
        ...(payload.internal === true ? { internal: true } : {}),
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        createdAt,
      });
      continue;
    }
    if (event.type === "thread.cloud_agent") {
      const block = cloudAgentBlockFromPayload(payload);
      for (const message of messages) {
        if (message.id === payload.messageId)
          message.blocks = message.blocks.map((old) =>
            old.kind === "cloud_agent" && old.agentId === block.agentId ? block : old,
          );
      }
      continue;
    }
    if (event.type === "thread.progress") {
      const live = liveProjection(event, createdAt);
      live.blocks = reduceLiveMessageBlocks(live.blocks, { type: "progress", payload });
      live.meta = {
        ...live.meta,
        seq: event.seq,
        botId: event.botId ?? undefined,
        createdAt,
      };
      continue;
    }
    if (event.type === "agent.tool.called") {
      const live = liveProjection(event, createdAt);
      live.blocks = reduceLiveMessageBlocks(live.blocks, {
        type: "tool",
        name: String(payload.name ?? ""),
        startedAt: typeof payload.startedAt === "string" ? payload.startedAt : createdAt,
        executionId: typeof payload.executionId === "string" ? payload.executionId : undefined,
        ...toolCallStepFields(payload),
      });
      live.meta = {
        ...live.meta,
        seq: event.seq,
        botId: event.botId ?? undefined,
        createdAt,
      };
      continue;
    }
    if (event.type === "thread.cleared") {
      messages.length = 0;
      liveById.clear();
      liveSubagents.clear();
      durableSubagents.clear();
      continue;
    }
    if (event.type === "agent.tool.completed") {
      const live = liveById.get(progressMessageId(event));
      if (live) live.blocks = completeToolStep(live.blocks, payload);
      continue;
    }
    if (event.type === "thread.subagent") {
      const block = subagentBlockFromPayload(payload);
      if (durableSubagents.has(block.agentId)) continue;
      liveSubagents.set(block.agentId, {
        id: `subagent:${block.agentId}`,
        threadId: event.threadId,
        seq: event.seq,
        role: "bot",
        blocks: [block],
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        createdAt,
      });
      continue;
    }
    if (
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.cancelled" ||
      event.type === "run.requeued"
    ) {
      clearLive(event);
    }
  }
  for (const live of liveSubagents.values()) messages.push(live);
  for (const live of liveById.values()) {
    if (live.blocks.length > 0) {
      messages.push({
        id: live.meta.id,
        threadId: live.meta.threadId,
        seq: live.meta.seq,
        role: "bot",
        blocks: live.blocks,
        botId: live.meta.botId,
        runId: live.meta.runId,
        createdAt: live.meta.createdAt,
      });
    }
  }
  return messages;
}

export function progressMessageId(event: { runId?: string | null; id?: string }): string {
  return `progress:${event.runId ?? event.id ?? "live"}`;
}

export function isRunTerminalEvent(event: { type: string }): boolean {
  return (
    event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled"
  );
}

export const RESPONSE_STREAMING_STORAGE_KEY = "rakazo.responseStreaming";
export type ResponseStreamingPreference = "on" | "off";

/** Replies stream unless the user explicitly turned streaming off. */
export function normalizeResponseStreamingPreference(
  raw: string | null | undefined,
): ResponseStreamingPreference {
  return raw?.trim().toLowerCase() === "off" ? "off" : "on";
}

export function responseStreamingEnabled(preference: ResponseStreamingPreference = "on"): boolean {
  return preference === "on";
}

/** Hide assistant token text on synthetic progress rows. Tool activity stays. */
export function stripLiveStreamingProgress<
  T extends { id: string; blocks: readonly MessageBlock[] },
>(messages: readonly T[]): T[] {
  let changed = false;
  const next: T[] = [];
  for (const message of messages) {
    if (!message.id.startsWith("progress:")) {
      next.push(message);
      continue;
    }
    // A question being written is what the person waits for, not reply text.
    const blocks = message.blocks.filter(
      (block) =>
        block.kind !== "text" &&
        (block.kind !== "progress" || block.activity === true || block.question === true),
    );
    if (blocks.length === message.blocks.length) {
      next.push(message);
      continue;
    }
    changed = true;
    if (blocks.length === 0) continue;
    next.push({ ...message, blocks });
  }
  return changed ? next : (messages as T[]);
}

export function withLiveStreamingProgress<
  T extends { messages: readonly U[] },
  U extends { id: string; blocks: readonly MessageBlock[] },
>(snapshot: T | null, streamResponses: boolean): T | null {
  if (!snapshot || streamResponses) return snapshot;
  const messages = stripLiveStreamingProgress(snapshot.messages);
  if (messages === snapshot.messages) return snapshot;
  return { ...snapshot, messages };
}

const RUN_FAILURE_ERROR_MAX = 300;

/** Reason a run failed, clamped for display, or null when there is no usable error to show. */
export function runFailureError(event: {
  type: string;
  payload?: Record<string, unknown>;
}): string | null {
  if (event.type !== "run.failed") return null;
  const error = event.payload?.error;
  if (typeof error !== "string" || !error.trim()) return null;
  const message = error.trim();
  // A provider can fail with a stack or a whole response body; the run record keeps the full
  // text while the UI shows a bounded first line.
  return message.length > RUN_FAILURE_ERROR_MAX
    ? `${message.slice(0, RUN_FAILURE_ERROR_MAX)}…`
    : message;
}

export type LiveMessageUpdate =
  | { type: "progress"; payload: Record<string, unknown> | undefined }
  | {
      type: "tool";
      name: string;
      startedAt?: string;
      executionId?: string;
      activity?: string;
      detail?: string;
    };

/** The category and topic an `agent.tool.called` payload carries for its step. */
export function toolCallStepFields(payload: Record<string, unknown> | undefined): {
  activity?: string;
  detail?: string;
} {
  return {
    ...(typeof payload?.category === "string" && payload.category
      ? { activity: payload.category.slice(0, 40) }
      : {}),
    ...(typeof payload?.detail === "string" && payload.detail
      ? { detail: payload.detail.slice(0, 80) }
      : {}),
  };
}

export function reduceLiveMessageBlocks(
  blocks: readonly MessageBlock[],
  update: LiveMessageUpdate,
): MessageBlock[] {
  // The producer clears an abandoned draft with an empty full frame. Some sentences
  // may already be separate text blocks before tools, which remain part of this run.
  if (update.type === "progress" && update.payload?.streaming === true && update.payload.text === "")
    return blocks.filter((block) => block.kind === "steps");
  const tail = blocks.at(-1);
  // The question being written stays until its card replaces it; tool status does not cover it.
  const question =
    update.type === "progress"
      ? update.payload?.question === true
      : tail?.kind === "progress" && tail.question === true;
  if (
    tail?.kind === "progress" &&
    tail.question === true &&
    update.type === "progress" &&
    update.payload?.activity === true
  )
    return [...blocks];
  const segments = tail?.kind === "progress" ? blocks.slice(0, -1) : blocks;
  const priorText = liveMessageText(blocks);
  const flushedLength =
    tail?.kind === "progress" ? priorText.length - tail.text.length : priorText.length;
  const tailText =
    update.type === "progress"
      ? progressMessageText(update.payload, priorText).slice(flushedLength)
      : tail?.kind === "progress"
        ? tail.text
        : "";
  const pendingToolCalls = [
    ...(tail?.kind === "progress"
      ? (tail.pendingToolCalls ?? tail.pendingToolNames?.map((name) => ({ name })) ?? [])
      : []),
    ...(update.type === "tool"
      ? [
          {
            name: update.name,
            startedAt: update.startedAt,
            executionId: update.executionId,
            ...(update.activity ? { activity: update.activity } : {}),
            ...(update.detail ? { detail: update.detail } : {}),
          },
        ]
      : []),
  ];
  const pendingToolNames = pendingToolCalls.map((call) => call.name);
  const activity =
    update.type === "progress"
      ? update.payload?.activity === true
      : tail?.kind === "progress" && tail.activity === true;

  // Runtime phases with no text of their own still show until the next progress update.
  const phase =
    update.type === "progress" &&
    (update.payload?.phase === "thinking" ||
      update.payload?.phase === "compacting" ||
      update.payload?.phase === "retrying")
      ? update.payload.phase
      : undefined;
  const thinkingSince =
    phase === "thinking" &&
    update.type === "progress" &&
    typeof update.payload?.thinkingSince === "string"
      ? { thinkingSince: update.payload.thinkingSince }
      : {};
  if (pendingToolNames.length > 0 && endsSentence(tailText) && !question) {
    let next = activity ? [...segments] : appendTextSegment(segments, tailText);
    for (const call of pendingToolCalls) next = appendToolCallSegment(next, call.name, call);
    if (phase)
      return [
        ...next,
        {
          kind: "progress",
          text: "",
          activity: true,
          phase,
          ...(update.type === "progress" && typeof update.payload?.summary === "string"
            ? { summary: update.payload.summary.slice(0, 80) }
            : {}),
          ...thinkingSince,
        },
      ];
    return next;
  }
  if (!tailText && !phase) return [...segments];
  return [
    ...segments,
    {
      kind: "progress",
      text: tailText,
      ...(activity ? { activity: true as const } : {}),
      ...(question ? { question: true as const } : {}),
      ...(pendingToolNames.length > 0 ? { pendingToolNames } : {}),
      ...(pendingToolCalls.length > 0 ? { pendingToolCalls } : {}),
      ...(phase
        ? {
            phase,
            ...(update.type === "progress" && typeof update.payload?.summary === "string"
              ? { summary: update.payload.summary.slice(0, 80) }
              : {}),
            ...thinkingSince,
          }
        : {}),
    },
  ];
}

function liveMessageText(blocks: readonly MessageBlock[]): string {
  return blocks
    .filter((block) => block.kind === "text" || block.kind === "progress")
    .map((block) => block.text)
    .join("");
}

export type ToolStep = Extract<MessageBlock, { kind: "steps" }>["steps"][number];

/** Attach only closed outcomes and audited counts; raw results and errors stay in diagnostics. */
export function completeToolStep(
  blocks: readonly MessageBlock[],
  payload: Record<string, unknown>,
): MessageBlock[] {
  const status =
    payload.outcome === "error" ? "failed" : payload.outcome === "paused" ? "paused" : undefined;
  const lookup = asRecord(payload.lookup);
  const found =
    payload.outcome === "succeeded" &&
    Number.isSafeInteger(lookup.found) &&
    Number(lookup.found) >= 0
      ? Number(lookup.found)
      : undefined;
  const durationMs =
    typeof payload.durationMs === "number" &&
    Number.isFinite(payload.durationMs) &&
    payload.durationMs >= 0
      ? Math.round(payload.durationMs)
      : undefined;
  if (!status && found === undefined && durationMs === undefined) return [...blocks];
  const label = humanizeToolName(String(payload.name ?? ""));
  for (let b = blocks.length - 1; b >= 0; b--) {
    const block = blocks[b];
    if (block?.kind !== "steps") continue;
    for (let s = block.steps.length - 1; s >= 0; s--) {
      const step = block.steps[s]!;
      if (
        step.label !== label ||
        step.status ||
        step.peopleWithEmail !== undefined ||
        step.durationMs !== undefined ||
        (step.executionId && payload.executionId && step.executionId !== payload.executionId)
      )
        continue;
      const updated: ToolStep = {
        ...step,
        label,
        count: 1,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(status ? { status } : {}),
        ...(found === undefined ? {} : { peopleWithEmail: found }),
      };
      const steps = [
        ...block.steps.slice(0, s),
        updated,
        ...(step.count > 1 ? [{ ...step, count: step.count - 1 }] : []),
        ...block.steps.slice(s + 1),
      ];
      return [...blocks.slice(0, b), { ...block, steps }, ...blocks.slice(b + 1)];
    }
  }
  return [...blocks];
}

type ToolStepTiming = Pick<ToolStep, "startedAt" | "executionId" | "activity" | "detail"> & {
  name?: string;
};

export function appendToolStep(
  steps: readonly ToolStep[],
  toolName: string,
  timing: ToolStepTiming = {},
): ToolStep[] {
  const label = humanizeToolName(toolName);
  const last = steps.at(-1);
  if (
    last &&
    last.label === label &&
    !last.activity &&
    !last.detail &&
    !timing.activity &&
    !timing.detail &&
    !last.status &&
    last.peopleWithEmail === undefined &&
    !last.startedAt &&
    !last.executionId &&
    last.durationMs === undefined &&
    !timing.startedAt &&
    !timing.executionId
  ) {
    return [...steps.slice(0, -1), { label, count: last.count + 1 }];
  }
  return [
    ...steps,
    {
      label,
      count: 1,
      ...(timing.startedAt ? { startedAt: timing.startedAt } : {}),
      ...(timing.executionId ? { executionId: timing.executionId } : {}),
      ...(timing.activity ? { activity: timing.activity } : {}),
      ...(timing.detail ? { detail: timing.detail } : {}),
    },
  ];
}

export type ToolCallStreak = { key: string | undefined; count: number };

export function trackToolCallStreak(
  streak: ToolCallStreak,
  name: string,
  args: unknown,
): ToolCallStreak {
  const key = `${name}:${JSON.stringify(args)}`;
  return key === streak.key ? { key, count: streak.count + 1 } : { key, count: 1 };
}

export type ToolNameStreak = { name: string | undefined; count: number };

export function trackToolNameStreak(streak: ToolNameStreak, name: string): ToolNameStreak {
  return name === streak.name ? { name, count: streak.count + 1 } : { name, count: 1 };
}

const SENTENCE_END_RE = /[.!?]["'”’)\]]*\s*$/;

/** True once `text` ends at a sentence boundary (or is empty) — safe to flush without cutting a clause. */
export function endsSentence(text: string): boolean {
  return text.trim() === "" || SENTENCE_END_RE.test(text);
}

export function appendTextSegment(segments: readonly MessageBlock[], text: string): MessageBlock[] {
  if (!text) return [...segments];
  const last = segments.at(-1);
  if (last?.kind === "text") {
    return [...segments.slice(0, -1), { kind: "text", text: last.text + text }];
  }
  return [...segments, { kind: "text", text }];
}

export function appendToolCallSegment(
  segments: readonly MessageBlock[],
  toolName: string,
  timing: ToolStepTiming = {},
): MessageBlock[] {
  const last = segments.at(-1);
  const priorSteps = last?.kind === "steps" ? last.steps : [];
  const steps = appendToolStep(priorSteps, toolName, timing);
  if (last?.kind === "steps") {
    return [...segments.slice(0, -1), { kind: "steps", steps }];
  }
  return [...segments, { kind: "steps", steps }];
}

export function humanizeToolName(name: string): string {
  // Provider-prefixed names ("instantly_instantly_activate_campaign") say the provider once.
  const spaced = name
    .replace(/_/g, " ")
    .trim()
    .replace(/\b(\w+)(\s+\1\b)+/gi, "$1");
  if (!spaced) return name;
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function progressMessageText(
  payload: Record<string, unknown> | undefined,
  previousText = "",
): string {
  return typeof payload?.delta === "string"
    ? previousText + payload.delta
    : String(payload?.text ?? "");
}

export function subagentBlockFromPayload(
  payload: Record<string, unknown>,
): Extract<MessageBlock, { kind: "subagent" }> {
  const status = payload.status;
  return {
    kind: "subagent",
    agentId: String(payload.agentId ?? ""),
    name: String(payload.name ?? "subagent"),
    task: String(payload.task ?? ""),
    status: status === "completed" || status === "failed" ? status : "running",
    progress: payload.progress ? String(payload.progress) : undefined,
    result: payload.result ? String(payload.result) : undefined,
  };
}

export function redactSecrets(value: string, secrets: string[]): string {
  return secrets.reduce((acc, secret) => {
    if (!secret) return acc;
    return acc.split(secret).join("[redacted]");
  }, value);
}

export function containsSecret(value: unknown, secrets: string[]): boolean {
  const active = secrets.filter((secret) => secret.length > 0);
  if (active.length === 0) return false;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return false;
  const pending: unknown[] = [JSON.parse(serialized)];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (active.some((secret) => current.includes(secret))) return true;
      continue;
    }
    if (current === null || typeof current === "number" || typeof current === "boolean") {
      const primitive = String(current);
      if (active.some((secret) => primitive.includes(secret))) return true;
      continue;
    }
    if (Array.isArray(current)) {
      pending.push(...current);
      continue;
    }
    if (current && typeof current === "object") {
      for (const [key, nested] of Object.entries(current)) {
        if (active.some((secret) => key.includes(secret))) return true;
        pending.push(nested);
      }
    }
  }
  return false;
}

/** UTF-16 high surrogates (0xD800–0xDBFF) must be paired with a low surrogate for valid JSON. */
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END;
}

function endsWithHighSurrogate(value: string): boolean {
  return value.length > 0 && isHighSurrogate(value.charCodeAt(value.length - 1));
}

/**
 * Replace unpaired UTF-16 surrogates so the string is safe for JSON (Postgres rejects them).
 */
export function sanitizeUtf16ForJson(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (isLowSurrogate(next)) {
        result += value[i]! + value[i + 1]!;
        i += 1;
      } else {
        result += "\uFFFD";
      }
    } else if (isLowSurrogate(code)) {
      result += "\uFFFD";
    } else {
      result += value[i]!;
    }
  }
  return result;
}

/** Deep-sanitize string leaves so event payloads never carry unpaired surrogates into JSON. */
export function sanitizeJsonValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeUtf16ForJson(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const used = new Map<string, number>();
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      let safeKey = sanitizeUtf16ForJson(key);
      const seen = used.get(safeKey) ?? 0;
      used.set(safeKey, seen + 1);
      // Deterministic collision handling when sanitizing collapses distinct keys.
      if (seen > 0) safeKey = `${safeKey}#${seen + 1}`;
      out[safeKey] = sanitizeJsonValue(nested);
    }
    return out as T;
  }
  return value;
}

export function createStreamingRedactor(secrets: string[]) {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const maxLength = values[0]?.length ?? 0;
  let buffer = "";

  const drain = (final: boolean) => {
    let output: string;
    if (values.length === 0) {
      output = buffer;
      buffer = "";
    } else {
      const safeStartLimit = final ? buffer.length : Math.max(0, buffer.length - maxLength + 1);
      let offset = 0;
      output = "";
      while (offset < safeStartLimit) {
        const secret = values.find((value) => buffer.startsWith(value, offset));
        if (secret) {
          output += "[redacted]";
          offset += secret.length;
          continue;
        }
        const code = buffer.charCodeAt(offset);
        if (isHighSurrogate(code)) {
          const hasNext = offset + 1 < buffer.length;
          const next = hasNext ? buffer.charCodeAt(offset + 1) : -1;
          if (hasNext && isLowSurrogate(next)) {
            // Keep the pair together; hold both if the low unit is outside this drain window.
            if (!final && offset + 1 >= safeStartLimit) break;
            output += buffer[offset]! + buffer[offset + 1]!;
            offset += 2;
            continue;
          }
          if (!final && !hasNext) break; // trailing high surrogate — wait for the next chunk
        }
        output += buffer[offset];
        offset += 1;
      }
      buffer = buffer.slice(offset);
    }
    // No-secret path emits the whole buffer; hold a trailing high until the next chunk.
    if (!final && endsWithHighSurrogate(output)) {
      buffer = output.slice(-1) + buffer;
      output = output.slice(0, -1);
    }
    return sanitizeUtf16ForJson(output);
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      return drain(false);
    },
    finish() {
      return drain(true);
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

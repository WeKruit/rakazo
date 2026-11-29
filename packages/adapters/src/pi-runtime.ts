import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  Models,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntimeEvent,
  AgentThinking,
  AgentToolExecutionResult,
  ModelCallObserver,
} from "@rakazo/adapter-kit";
import { usableModelId } from "@rakazo/contracts";
import { readsSkillFile } from "./agent-skills.js";
import { connectionIdArgument, credentialArgument } from "./bot-secrets.js";
import { shortenToolResultText } from "./context-selection.js";
import { DEFAULT_OPENROUTER_MODEL_ID } from "./deployment-model.js";
import { PiRuntimeCredentialStore, toOAuthCredential } from "./pi-credentials.js";

// Moved to the runner's tools folder (plan step 5); the old bridge in session-tools.ts and the
// eval runtime keep reading them from here until the delete PR removes both.
export {
  jsonField,
  jsonSchemaParameters,
  normalizeAgentToolName,
  normalizeAgentToolNames,
  parametersFor,
} from "./agent-session/tools/parameters.js";

import { supplementPiModels } from "./pi-current-models.js";
import { registerLocalProvider } from "./pi-local-provider.js";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  registerOpenAiCompatibleCatalog,
  registerOpenAiCompatibleRuntime,
} from "./pi-openai-compatible-provider.js";
import {
  clipContentWithFullOutput,
  MODEL_STREAM_FIRST_EVENT_TIMEOUT_MS,
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_TOTAL_TIMEOUT_MS,
  REASONING_MODEL_MAX_TOKENS,
  resolveCompletionMaxTokens,
  type ToolOutputStore,
} from "./pi-runtime-limits.js";
import { VERBATIM_TOOL_RESULTS } from "./runtime-context.js";
import type { FinishedShellCommand } from "./shell-command-stream.js";

interface ToolCallBudget {
  count: number;
  exceeded: boolean;
  limit: number;
  inFlight: number;
}
// Built on first use, not at module load: entry points call loadRootEnv() after
// their imports, and ESM hoists those imports, so module-level env reads here
// would run before .env is loaded and miss the local provider entirely.
let catalogModelsCache: Models | undefined;

function catalogModels(): Models {
  catalogModelsCache ??= registerOpenAiCompatibleCatalog(
    registerLocalProvider(supplementPiModels(builtinModels())),
  );
  return catalogModelsCache;
}
const DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP = 2;

function configuredOpenRouterModel(
  id: string,
  contextWindow = 16_384,
): Model<"openai-completions"> {
  // A configured model can intentionally be newer than Pi's static catalog. Keep
  // pricing conservative, but enable reasoning: unknown OpenRouter endpoints
  // (e.g. gemini-3.7-flash before the snapshot catches up) often mandate it, and
  // thinkingLevel "off" becomes effort "none" which those endpoints reject.
  // Reserve half the conservative fallback window for input. A model card's
  // configured limits override this placeholder below.
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(REASONING_MODEL_MAX_TOKENS, Math.max(1, Math.floor(contextWindow / 2))),
  };
}

export function resolveRuntimeModel(modelConfig: AgentRunRequest["model"]): {
  provider: string;
  modelId: string;
  models: Models;
  model: Model<Api> | undefined;
  apiKey: string | undefined;
  /** Live credential store; OAuth refreshes swap the credential mid-run. */
  credentials: PiRuntimeCredentialStore | undefined;
} {
  const provider = modelConfig.provider === "scripted" ? "openrouter" : modelConfig.provider;
  const envDefaultModel = process.env.PI_DEFAULT_MODEL?.trim();
  const envDefaultProvider = process.env.PI_DEFAULT_PROVIDER?.trim() || "openrouter";
  const requestedId =
    modelConfig.id === "scripted" ? envDefaultModel || DEFAULT_OPENROUTER_MODEL_ID : modelConfig.id;
  const modelId = usableModelId(requestedId) ?? "";
  const credentials = credentialStoreForRequest({ model: modelConfig }, provider);
  const models = modelsForRequest({ model: modelConfig }, provider, credentials);
  let model = models.getModel(provider, modelId);
  if (!model && provider !== "openrouter" && provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
    model = models.getModel("openrouter", modelId);
  }
  if (
    !model &&
    provider === "openrouter" &&
    modelId &&
    ((envDefaultProvider === "openrouter" && modelId === envDefaultModel) ||
      modelConfig.contextWindow !== undefined)
  ) {
    model = configuredOpenRouterModel(modelId, modelConfig.contextWindow);
  }
  if (model && (modelConfig.contextWindow !== undefined || modelConfig.maxTokens !== undefined)) {
    model = {
      ...model,
      ...(modelConfig.contextWindow !== undefined
        ? { contextWindow: modelConfig.contextWindow }
        : {}),
      ...(modelConfig.maxTokens !== undefined ? { maxTokens: modelConfig.maxTokens } : {}),
    };
  }
  const apiKey = modelConfig.oauth
    ? undefined
    : modelConfig.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? modelConfig.apiKey || "local"
      : // Only OpenRouter may fall back to the OpenRouter env key. Handing it to
        // another provider would ship our key to a vendor it was not issued for.
        (modelConfig.apiKey ??
        (provider === "openrouter" ? process.env.OPENROUTER_API_KEY : undefined));
  return { provider, modelId, models, model, apiKey, credentials };
}

function credentialStoreForRequest(
  request: Pick<AgentRunRequest, "model">,
  provider: string,
): PiRuntimeCredentialStore | undefined {
  const oauth = request.model.oauth;
  if (!oauth) return undefined;
  const persist = oauth.persist;
  return new PiRuntimeCredentialStore(
    provider,
    toOAuthCredential(oauth.credential),
    persist ? (next) => persist(next) : undefined,
    oauth.retire,
    oauth.modify,
  );
}

/** A reply's own reasoning goes back only to the model that wrote it; signatures are model-bound. */
export function replayableThinking(thinking: AgentThinking | undefined, model: Model<Api>) {
  if (
    !thinking ||
    thinking.provider !== model.provider ||
    thinking.model !== model.id ||
    thinking.api !== model.api
  )
    return [];
  return thinking.blocks.map((block) => ({ type: "thinking" as const, ...block }));
}

/** Thinking blocks of one assistant message, or null when it streamed none. */
export function messageThinking(message: {
  content: unknown;
  provider?: string;
  model?: string;
  api?: string;
}): AgentThinking | null {
  if (!Array.isArray(message.content) || !message.provider || !message.model || !message.api)
    return null;
  const blocks = message.content
    .filter(
      (
        block,
      ): block is {
        type: "thinking";
        thinking: string;
        thinkingSignature?: string;
        redacted?: boolean;
      } =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "thinking",
    )
    .filter((block) => block.thinking || block.thinkingSignature)
    .map((block) => ({
      thinking: block.thinking ?? "",
      ...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
      ...(block.redacted ? { redacted: true } : {}),
    }));
  return blocks.length
    ? { provider: message.provider, model: message.model, api: message.api, blocks }
    : null;
}

/**
 * Normalize `request_secret` arguments.
 *
 * Missing label/purpose must fail rather than filling Code/otp placeholders.
 * `credential` and `replace` must survive: the executor stores a submitted
 * value only when `credential` is present, and it validates the destination
 * shape itself. An earlier version of this function listed only
 * label/purpose/connectionId, so every credential the model supplied was
 * dropped here and the saved value had nowhere to go. Top-level destination
 * fields and a JSON string credential are folded into `credential` so they
 * are not dropped the same way.
 */
export function prepareRequestSecretArguments(raw: Record<string, unknown>) {
  const label = raw.label == null ? "" : String(raw.label);
  const purpose = raw.purpose == null ? "" : String(raw.purpose);
  if (!label.trim() || !purpose.trim()) {
    throw new Error(
      `request_secret requires a non-empty label and purpose (received: ${
        Object.keys(raw).sort().join(", ") || "no arguments"
      })`,
    );
  }
  const credential = credentialArgument(raw);
  const connectionId = connectionIdArgument(raw.connectionId);
  return {
    label,
    purpose,
    ...(connectionId ? { connectionId } : {}),
    ...(credential !== undefined ? { credential } : {}),
    ...(raw.replace === true ? { replace: true } : {}),
  };
}

/**
 * Tools whose result is a view of the current page or screen. Each new result supersedes the
 * earlier ones, so older results only cost context: a long browsing run otherwise re-sends every
 * snapshot it ever took on every model call.
 */
const PAGE_STATE_TOOL_NAMES = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "computer_observe",
  "computer_act",
]);
const DEFAULT_PAGE_STATE_RESULTS_TO_KEEP = 3;
/**
 * Only results that actually carry a page (a snapshot tree, an observation) are worth trimming
 * or counting. Navigation confirmations, action receipts and errors are a line or two: trimming
 * them saves nothing, and counting them would push real page state out of the kept set.
 */
const STALE_PAGE_STATE_MIN_CHARS = 1_000;
const STALE_PAGE_STATE_NOTE =
  "[Earlier page state trimmed to save context. Facts you still need from that page should already be in your notes or tracker; otherwise take a fresh snapshot.]";

/**
 * Replace all but the most recent large page-state tool results with a short note. Runs on
 * every request from the untransformed agent history, so the same history always trims the same
 * way and the cached prompt prefix stays stable up to the newest trimmed result.
 */
export function pruneStalePageStateContext(
  messages: AgentMessage[],
  keep = DEFAULT_PAGE_STATE_RESULTS_TO_KEEP,
): AgentMessage[] {
  let remaining = Math.max(0, Math.floor(keep));
  let transformed: AgentMessage[] | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "toolResult" || !PAGE_STATE_TOOL_NAMES.has(message.toolName)) continue;
    // Failures are diagnostics, not fresh page state, even when their text is large.
    const returnedError = (message.details as { error?: unknown } | undefined)?.error;
    if (message.isError || (returnedError !== undefined && returnedError !== null)) continue;
    if (textLength(message) < STALE_PAGE_STATE_MIN_CHARS) continue;
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }
    transformed ??= [...messages];
    transformed[index] = {
      ...message,
      content: [{ type: "text", text: STALE_PAGE_STATE_NOTE }],
    };
  }
  return transformed ?? messages;
}

/** Large results below this size are left alone: clearing them saves too little. */
const STALE_TOOL_RESULT_MIN_CHARS = 4_000;
const TOOL_RESULTS_TO_KEEP = 6;
/** Results are cleared this many at a time, so the cached prompt prefix changes rarely. */
const TOOL_RESULT_CLEAR_BATCH = 6;

/**
 * Context editing for long runs: once a run holds more than TOOL_RESULTS_TO_KEEP large tool
 * results, the oldest are replaced by a short note, a batch at a time. The call itself stays, so
 * the model still sees what it did; errors stay whole, so it can still learn from them. Saved
 * records can be read again with their tool. Deterministic from the history, like the page-state
 * trim, so the same history always produces the same prompt.
 */
export function pruneStaleToolResults(
  messages: AgentMessage[],
  keep = TOOL_RESULTS_TO_KEEP,
  batch = TOOL_RESULT_CLEAR_BATCH,
): AgentMessage[] {
  const large: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== "toolResult") continue;
    // Instructions the run loaded on purpose stay for the whole run; the result names its path.
    if (
      PAGE_STATE_TOOL_NAMES.has(message.toolName) ||
      readsSkillFile(message.toolName, message.details)
    )
      continue;
    const returnedError = (message.details as { error?: unknown } | undefined)?.error;
    if (message.isError || (returnedError !== undefined && returnedError !== null)) continue;
    if (textLength(message) < STALE_TOOL_RESULT_MIN_CHARS) continue;
    large.push(index);
  }
  const clear = Math.floor(Math.max(0, large.length - keep) / batch) * batch;
  if (!clear) return messages;
  const transformed = [...messages];
  for (const index of large.slice(0, clear)) {
    const message = transformed[index] as Extract<AgentMessage, { role: "toolResult" }>;
    transformed[index] = {
      ...message,
      content: [
        {
          type: "text",
          text: `[Earlier ${message.toolName} result cleared to save context.]`,
        },
      ],
    };
  }
  return transformed;
}

function textLength(message: Extract<AgentMessage, { role: "toolResult" }>): number {
  let total = 0;
  for (const part of message.content) {
    if (part.type === "text") total += part.text.length;
  }
  return total;
}

/** Keep recent visual state while respecting an optional model image budget. */
export function pruneComputerScreenshotContext(
  messages: AgentMessage[],
  maxImagesPerPrompt?: number,
): AgentMessage[] {
  const imageLimit =
    maxImagesPerPrompt === undefined
      ? undefined
      : Number.isFinite(maxImagesPerPrompt)
        ? Math.max(0, Math.floor(maxImagesPerPrompt))
        : DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP;
  let remaining = imageLimit ?? DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP;
  if (imageLimit !== undefined) {
    const nonScreenshotImages = messages.reduce(
      (count, message) =>
        isComputerScreenshotMessage(message) ? count : count + imagePartCount(message),
      0,
    );
    if (nonScreenshotImages > imageLimit) {
      throw new Error(
        `The configured model image limit is ${imageLimit}, but the prompt contains ${nonScreenshotImages} non-screenshot images.`,
      );
    }
    remaining = imageLimit - nonScreenshotImages;
  }
  let transformed: AgentMessage[] | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isComputerScreenshotMessage(message)) continue;
    const images = imagePartCount(message);
    if (remaining >= images) {
      remaining -= images;
      continue;
    }
    transformed ??= [...messages];
    transformed[index] = {
      ...message,
      content: message.content.filter((part) => part.type !== "image"),
    };
  }
  return transformed ?? messages;
}

function imagePartCount(message: AgentMessage): number {
  if (!("content" in message) || !Array.isArray(message.content)) return 0;
  return message.content.filter(
    (part: unknown) =>
      part !== null && typeof part === "object" && "type" in part && part.type === "image",
  ).length;
}

function isComputerScreenshotMessage(
  message: AgentMessage | undefined,
): message is Extract<AgentMessage, { role: "toolResult" }> {
  if (message?.role !== "toolResult" || !message.content.some((part) => part.type === "image")) {
    return false;
  }
  const details = message.details;
  return Boolean(
    details &&
      typeof details === "object" &&
      "frameId" in details &&
      typeof (details as { frameId?: unknown }).frameId === "string",
  );
}

export function isAgentToolExecutionResult(result: unknown): result is AgentToolExecutionResult {
  if (
    !result ||
    typeof result !== "object" ||
    (result as { kind?: unknown }).kind !== "agent_tool_result" ||
    !("content" in result)
  ) {
    return false;
  }
  const content = (result as { content?: unknown }).content;
  return (
    Array.isArray(content) &&
    content.every(
      (item) =>
        item &&
        typeof item === "object" &&
        ((item as { type?: unknown }).type === "text" ||
          (item as { type?: unknown }).type === "image"),
    )
  );
}

export function serializeToolResult(
  result: unknown,
  _strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
) {
  try {
    if (
      result &&
      typeof result === "object" &&
      Object.hasOwn(result, "structuredContent") &&
      "structuredContent" in result &&
      "content" in result &&
      Array.isArray(result.content) &&
      result.content.length === 1
    ) {
      const part = result.content[0];
      if (
        part?.type === "text" &&
        typeof part.text === "string" &&
        Object.keys(part).length === 2 &&
        Object.hasOwn(part, "type") &&
        Object.hasOwn(part, "text") &&
        part.text === JSON.stringify(result.structuredContent)
      ) {
        const { content: _duplicateContent, ...envelope } = result;
        result = envelope;
      }
    }
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (text.length <= 12_000 || VERBATIM_TOOL_RESULTS.has(name) || readsSkillFile(name, args))
      return text;
    return shortenToolResultText(text, 12_000, { name, arguments: args });
  } catch {
    return "ok";
  }
}

/** The complete serialized result, before any context clipping. */
export function toolResultJson(result: unknown): string {
  try {
    if (
      result &&
      typeof result === "object" &&
      Object.hasOwn(result, "structuredContent") &&
      "structuredContent" in result &&
      "content" in result &&
      Array.isArray(result.content) &&
      result.content.length === 1
    ) {
      const part = result.content[0];
      if (
        part?.type === "text" &&
        typeof part.text === "string" &&
        Object.keys(part).length === 2 &&
        Object.hasOwn(part, "type") &&
        Object.hasOwn(part, "text") &&
        part.text === JSON.stringify(result.structuredContent)
      ) {
        const { content: _duplicateContent, ...envelope } = result;
        result = envelope;
      }
    }
    return JSON.stringify(result) || "ok";
  } catch {
    return "ok";
  }
}

export async function boundAgentToolResult<T>(
  result: AgentToolResult<T>,
  store?: ToolOutputStore,
): Promise<AgentToolResult<T>> {
  if (!result || !Array.isArray(result.content)) return result;
  return {
    ...result,
    content: await clipContentWithFullOutput(result.content, store),
  };
}

/** Executor-backed storage for clipped results; absent for runs without an artifact store. */
/** Tools that already read durable stored data; re-saving their pages would only duplicate it. */
const STORED_DATA_READ_TOOLS: ReadonlySet<string> = new Set([
  "artifact_read",
  "read_history",
  "search_history",
]);

export function toolOutputStore(
  host: ToolHost,
  name: string,
  executionId: string,
): ToolOutputStore | undefined {
  const store = host.request.storeToolOutput;
  if (!store || STORED_DATA_READ_TOOLS.has(name)) return undefined;
  return (text) => store({ name, executionId, text });
}

interface EventQueue {
  push(event: AgentRuntimeEvent): void;
  fail(error: Error): void;
  close(): void;
  iterate(): AsyncIterable<AgentRuntimeEvent>;
}

export interface ToolHost {
  context?: Partial<AdapterContext>;
  modelCallObserver?: ModelCallObserver;
  queue: EventQueue;
  request: AgentRunRequest;
  activeModel: RuntimeModelTarget;
  models: Models;
  model: Model<Api>;
  apiKey: string | undefined;
  toolCallBudget: ToolCallBudget;
  /** Fallback uniqueness when the model omits toolCallId. */
  toolCallSeq: { value: number };
  dispatchedToolCalls: Set<string>;
  abortTurn(): void;
  signal: AbortSignal;
  pausePending: boolean;
  /** The provider said the request exceeds its context: compact before the next request. */
  forceCompaction?: string;
  /** Shell commands that returned output and are still running. */
  pendingShells: Array<Promise<FinishedShellCommand>>;
}

function maybeAbortToolCallBudget(host: ToolHost) {
  if (host.toolCallBudget.exceeded && host.toolCallBudget.inFlight === 0) {
    host.abortTurn();
  }
}

export function beginToolCall(host: ToolHost): boolean {
  const budget = host.toolCallBudget;
  if (budget.limit <= 0) {
    budget.count += 1;
    return true;
  }
  if (budget.exceeded) {
    maybeAbortToolCallBudget(host);
    return false;
  }
  budget.count += 1;
  if (budget.count <= budget.limit) {
    budget.inFlight += 1;
    return true;
  }
  if (!budget.exceeded) {
    budget.exceeded = true;
    host.queue.push({
      type: "progress",
      text: `Stopped: more than ${budget.limit} tool calls in one turn.`,
    });
  }
  maybeAbortToolCallBudget(host);
  return false;
}

export function endToolCall(host: ToolHost) {
  host.toolCallBudget.inFlight = Math.max(0, host.toolCallBudget.inFlight - 1);
  maybeAbortToolCallBudget(host);
}

export function modelForCompletion(model: Model<Api>, configuredMaxTokens?: number): Model<Api> {
  const maxTokens = resolveCompletionMaxTokens(
    model.maxTokens,
    configuredMaxTokens,
    undefined,
    model.reasoning,
  );
  if (maxTokens === model.maxTokens) return model;
  return { ...model, maxTokens };
}

export interface RuntimeModelTarget {
  config: AgentRunRequest["model"];
  models: Models;
  model: Model<Api>;
  apiKey?: string;
  credentials?: PiRuntimeCredentialStore;
}

export function isCodexModel(model: Pick<Model<Api>, "api" | "provider">): boolean {
  return model.provider === "openai-codex" || model.api === "openai-codex-responses";
}
/** How long a stream may take to end on its own after the watchdog aborts it. */
const ABORT_GRACE_MS = 5_000;

/**
 * `timeoutMs` bounds each attempt's time-to-headers. After headers arrive, pi
 * reads the body until it ends or the request signal aborts, so silence can
 * stall a run. The watchdog composes an AbortController into `options.signal`
 * and re-arms on a 2xx `onResponse` — pi invokes it inside the retry loop when
 * an attempt's headers land — and on every stream event the agent consumes.
 * `idleTimeoutMs` of silence aborts the request.
 *
 * Arming only on a successful response — not at stream creation, and not on
 * retryable error headers — keeps each attempt's time-to-headers inside its
 * own `timeoutMs` budget and each retry backoff outside the idle bound. A
 * non-2xx body is bounded separately by `boundRetryableErrorBody`: pi reads it
 * with `response.text()` after the header timeout is gone, and failing that
 * read lets the attempt retry, whereas aborting this signal would also cancel
 * the backoff. pi reports any signal abort as a generic "Request was aborted",
 * so when the watchdog fired the wrapper relabels the terminal error as an
 * idle timeout rather than a caller abort.
 */
export function codexStreamIdleWatchdog(
  upstream: AbortSignal | undefined,
  idleTimeoutMs: number = MODEL_STREAM_IDLE_TIMEOUT_MS,
  totalTimeoutMs: number = MODEL_STREAM_TOTAL_TIMEOUT_MS,
  firstEventTimeoutMs: number = MODEL_STREAM_FIRST_EVENT_TIMEOUT_MS,
): StreamIdleWatchdog {
  const controller = new AbortController();
  let timedOut = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onUpstreamAbort = () => controller.abort(upstream?.reason);
  if (upstream?.aborted) controller.abort(upstream.reason);
  else upstream?.addEventListener("abort", onUpstreamAbort, { once: true });

  // Resolves when the watchdog itself gives up, so the wrapper can end a stream whose
  // transport never reacts to the abort.
  let stop!: () => void;
  const stopped = new Promise<"stopped">((resolve) => {
    stop = () => resolve("stopped");
  });
  // After the watchdog fires, the transport normally ends the stream itself, which keeps the
  // fallback chain's own error handling; only a stream that ignores the abort is ended here.
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let endGrace: (() => void) | undefined;
  const grace = stopped.then(
    () =>
      new Promise<"stopped">((resolve) => {
        endGrace = () => resolve("stopped");
        if (disposed) return endGrace();
        graceTimer = setTimeout(endGrace, ABORT_GRACE_MS);
        graceTimer.unref?.();
      }),
  );
  const fire = () => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new Error(CODEX_STREAM_IDLE_TIMEOUT_MESSAGE));
    stop();
  };

  const arm = () => {
    if (disposed || controller.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      fire();
    }, idleTimeoutMs);
    timer.unref?.();
  };

  const dispose = () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    if (capTimer !== undefined) clearTimeout(capTimer);
    if (firstEventTimer !== undefined) clearTimeout(firstEventTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    endGrace?.();
    timer = undefined;
    upstream?.removeEventListener("abort", onUpstreamAbort);
  };

  // Nothing arms the timer before a successful response's headers land: the
  // pre-headers window is bounded per attempt by timeoutMs and retry backoff
  // by maxRetryDelayMs, so idle budget must not burn there and a retry always
  // starts from a fresh full budget.
  // A stream that keeps sending events but never finishes is bounded by one overall cap,
  // started when the first successful response arrives.
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  // Tighter bound from the first successful response until the stream reports its first item.
  let firstEventTimer: ReturnType<typeof setTimeout> | undefined;
  let itemSeen = false;
  const ping = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    arm();
    if (capTimer === undefined && !disposed && !controller.signal.aborted) {
      capTimer = setTimeout(fire, totalTimeoutMs);
      capTimer.unref?.();
      if (!itemSeen) {
        firstEventTimer = setTimeout(fire, firstEventTimeoutMs);
        firstEventTimer.unref?.();
      }
    }
  };
  const sawItem = () => {
    itemSeen = true;
    if (firstEventTimer !== undefined) clearTimeout(firstEventTimer);
    firstEventTimer = undefined;
  };

  const describeTimeout = (message: AssistantMessage): AssistantMessage =>
    timedOut && message.stopReason === "aborted"
      ? {
          ...message,
          stopReason: "error",
          errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
        }
      : message;

  const rewrite = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type !== "error") return event;
    const error = describeTimeout(event.error);
    return error === event.error ? event : { type: "error", reason: "error", error };
  };

  return {
    signal: controller.signal,
    ping,
    dispose,
    wrap(inner, model) {
      let partial: AssistantMessage | undefined;
      const timeoutMessage = (): AssistantMessage => ({
        role: "assistant",
        content: [],
        api: model?.api ?? partial?.api ?? "openai-codex-responses",
        provider: model?.provider ?? partial?.provider ?? "openai-codex",
        model: model?.id ?? partial?.model ?? "",
        usage: partial?.usage ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        ...partial,
        stopReason: "error",
        errorMessage: CODEX_STREAM_IDLE_TIMEOUT_MESSAGE,
        timestamp: partial?.timestamp ?? Date.now(),
      });
      class Watched extends AssistantMessageEventStream {
        override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
          const iterator = inner[Symbol.asyncIterator]();
          try {
            while (true) {
              const next = await Promise.race([iterator.next(), grace]);
              if (next === "stopped") {
                void Promise.resolve(iterator.return?.()).catch(() => undefined);
                yield { type: "error", reason: "error", error: timeoutMessage() };
                return;
              }
              if (next.done) return;
              const event = next.value;
              if ("partial" in event && event.partial) partial = event.partial;
              // pi reports "start" as soon as headers land; anything after it comes from the model.
              if (!itemSeen && event.type !== "start") sawItem();
              ping();
              yield rewrite(event);
            }
          } finally {
            dispose();
          }
        }
        override result(): Promise<AssistantMessage> {
          return Promise.race([inner.result().then(describeTimeout), grace])
            .then((value) => (value === "stopped" ? timeoutMessage() : value))
            .finally(dispose);
        }
      }
      return new Watched();
    },
  };
}

/** How long a stopped run's tool call may take to honour the abort before the run stops waiting. */
export const STOPPED_TOOL_GRACE_MS = 10_000;

/**
 * What the model reads for a call a stop abandoned: Pi's own interruption marker says the same
 * for a call cut off by a crash (`drive/tools.js` INTERRUPTION_MARKER). A fact only.
 */
export const STOPPED_TOOL_OUTCOME =
  "Tool execution was interrupted by a stop before it finished; the external outcome is unknown.";

/**
 * A stopped run (user stop, lease loss or the silence watch) must end even when a tool call
 * never settles. The call gets a short grace to honour the abort; after that the run stops
 * waiting, `onAbandon` runs once, the call fails with STOPPED_TOOL_OUTCOME, and it is left to
 * finish or fail on its own. Its write effect stays `executing`, which every later attempt treats
 * as uncertain, so nothing is replayed.
 */
export function untilStopped<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbandon?: () => void,
  graceMs = STOPPED_TOOL_GRACE_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => {
        onAbandon?.();
        reject(new Error(STOPPED_TOOL_OUTCOME));
      }, graceMs);
      timer.unref?.();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export function modelsForRequest(
  request: Pick<AgentRunRequest, "model">,
  provider: string,
  credentials?: PiRuntimeCredentialStore,
): Models {
  const store = credentials ?? credentialStoreForRequest(request, provider);
  if (store) {
    return registerOpenAiCompatibleCatalog(
      registerLocalProvider(supplementPiModels(builtinModels({ credentials: store }))),
    );
  }
  if (
    provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    request.model.baseUrl &&
    request.model.id.trim()
  ) {
    const models = registerOpenAiCompatibleCatalog(
      registerLocalProvider(supplementPiModels(builtinModels())),
    );
    return registerOpenAiCompatibleRuntime(models, {
      modelId: request.model.id,
      baseUrl: request.model.baseUrl,
      reasoning: request.model.reasoning,
      acceptsImages: request.model.acceptsImages,
      maxTokens: request.model.maxTokens,
      contextWindow: request.model.contextWindow,
    });
  }
  return catalogModels();
}

/** The separator before a new model message's text: none at the start or after a line break. */
export function paragraphBreak(streamed: string): string {
  return streamed && !/\s$/.test(streamed) ? "\n\n" : "";
}

export const CODEX_STREAM_IDLE_TIMEOUT_MESSAGE = "Codex stream idle timeout";

export interface StreamIdleWatchdog {
  /** Composed abort signal to hand to the provider request. */
  signal: AbortSignal;
  /** Re-arms the idle bound; invoke on response headers and each delivered event. */
  ping(): void;
  /** Wraps the provider stream so every delivered event re-arms the idle bound. */
  wrap(
    stream: AssistantMessageEventStream,
    model?: Pick<Model<Api>, "api" | "provider" | "id">,
  ): AssistantMessageEventStream;
  /** Stops the timer and drops the caller-signal listener. */
  dispose(): void;
}

import type {
  Api,
  AssistantMessage,
  Model,
  Models,
  ModelsSimpleStreamOptions,
  Provider,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createModels, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { RuntimeModelTarget } from "../pi-runtime.js";
import {
  codexStreamIdleWatchdog,
  isCodexModel,
  isProviderRateLimited,
  modelForCompletion,
  nextFallbackTarget,
  resolveRuntimeModel,
  thinkingLevelFor,
} from "../pi-runtime.js";
import { hasPrice, highestCatalogRates } from "../pi-models.js";
import { MODEL_STREAM_BOUNDS } from "../pi-runtime-limits.js";

export type AccountModelRequest = Pick<
  AgentRunRequest,
  "model" | "fallbackModels" | "resolveFallbackModel" | "tools"
>;

/** The assistant request Pi is about to make, as its `before_request` hook reports it. */
export interface ModelRequestAttempt {
  runId: string;
  attempt: number;
  /** The last attempt Pi's retry policy allows for this step. */
  finalAttempt: boolean;
}

/** One account's models for a harness lane. */
export interface AccountModels {
  models: Models;
  /** The agent's configured model. */
  model: Model<Api>;
  /**
   * Makes another of the account's models available to the lane (a routine's pin, a changed
   * setting), with its own key; undefined when the runtime has no such model.
   */
  add(config: AgentRunRequest["model"]): Model<Api> | undefined;
  /** Pi `before_request`: the run and attempt the next assistant request belongs to. */
  beforeRequest(request: ModelRequestAttempt): void;
}

type StreamEvent = Parameters<AssistantMessageEventStream["push"]>[0];

/** Text, thinking or a tool call the model has produced; a bare start is not output yet. */
function hasOutput(message: AssistantMessage): boolean {
  return message.content.some((part) =>
    part.type === "toolCall"
      ? true
      : part.type === "text"
        ? part.text.length > 0
        : part.thinking.length > 0 || Boolean(part.redacted),
  );
}

const targetKey = (provider: string, id: string) => JSON.stringify([provider, id]);

/**
 * The model with its key, priced: Pi's ledger prices each call from the model's rates, and the
 * usage records and spend limits read that one number, so a model the price table leaves at zero
 * takes the table's highest rates, and is refused when the table prices nothing.
 */
function targetOf(config: AgentRunRequest["model"]): RuntimeModelTarget | undefined {
  const resolved = resolveRuntimeModel(config);
  if (!resolved.model) return undefined;
  const model = modelForCompletion(resolved.model, config.maxTokens);
  const cost = hasPrice(model.cost) ? model.cost : highestCatalogRates();
  if (!cost) return undefined;
  return {
    config,
    models: resolved.models,
    model: cost === model.cost ? model : { ...model, cost },
    apiKey: resolved.apiKey,
    credentials: resolved.credentials,
  };
}

function failure(target: RuntimeModelTarget, error: unknown, aborted: boolean): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: target.model.api,
    provider: target.model.provider,
    model: target.model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

/**
 * Claude Code's fallback chain moves on overload, unavailability or a server error, never on a
 * rate limit, quota, auth or request error: those follow their normal retry. Pi's classifier
 * already leaves quota, billing and request errors out.
 */
function movesToBackup(message: AssistantMessage): boolean {
  return isRetryableAssistantError(message) && !isProviderRateLimited(message);
}

/**
 * One attempt on one model, bounded once its headers arrive: the first item, silence between
 * items and the whole response (OpenAI Agents SDK `ModelSettings.timeout` covers the complete
 * attempt). The time to headers is the request's own `timeoutMs`, and pi-ai's provider retry
 * waits as `retry-after` says before them, so neither counts against these bounds.
 */
function boundedStream(
  target: RuntimeModelTarget,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
  attempt: number,
  bounds: typeof MODEL_STREAM_BOUNDS,
): AssistantMessageEventStream {
  // Codex reports its first item within seconds of its headers; other models may think silently.
  const firstEventMs = isCodexModel(target.model)
    ? attempt > 1
      ? bounds.retryFirstEventMs
      : bounds.firstEventMs
    : bounds.idleMs;
  const watchdog = codexStreamIdleWatchdog(
    options?.signal,
    bounds.idleMs,
    bounds.totalMs,
    firstEventMs,
  );
  try {
    const stream = target.models.streamSimple(target.model, context, {
      ...options,
      apiKey: target.credentials?.accessToken ?? target.apiKey ?? options?.apiKey,
      signal: watchdog.signal,
      onResponse: (response, model) => {
        if (response.status >= 200 && response.status < 300) watchdog.ping();
        return options?.onResponse?.(response, model);
      },
    });
    return watchdog.wrap(stream, target.model);
  } catch (error) {
    watchdog.dispose();
    throw error;
  }
}

/**
 * One account's models for a harness lane: a delegate provider per provider id streams the model
 * the lane asks for, bounded per attempt. Pi's retry policy repeats a failed request on the same
 * model; only its last attempt may move to the account's next backup, and a backup chosen in a
 * run serves the rest of that run only (Claude Code: "The switch lasts for the current turn
 * only, so your next message tries the primary model first again").
 */
export function createAccountModels(
  request: AccountModelRequest,
  timing: Partial<typeof MODEL_STREAM_BOUNDS> = {},
): AccountModels | undefined {
  const primary = targetOf(request.model);
  if (!primary) return undefined;
  const bounds = { ...MODEL_STREAM_BOUNDS, ...timing };
  const targets = new Map<string, RuntimeModelTarget>();
  let current:
    | { runId: string; backup?: RuntimeModelTarget; attempted: Set<string>; nextIndex: number }
    | undefined;
  let pending: ModelRequestAttempt | undefined;
  const models = createModels();

  const streamFor = (
    lane: RuntimeModelTarget,
    context: TranscriptContext,
    options: ModelsSimpleStreamOptions | undefined,
  ): AssistantMessageEventStream => {
    // A request with no before_request (a compaction summary) streams the lane's model alone.
    const attempt = pending;
    pending = undefined;
    const run = attempt ? current : undefined;
    const output = new AssistantMessageEventStream();
    const aborted = () => options?.signal?.aborted === true;
    const optionsFor = (target: RuntimeModelTarget) => {
      if (target === lane) return options;
      const level = thinkingLevelFor(
        target.model,
        target.config.thinkingLevel ?? options?.reasoning ?? request.model.thinkingLevel,
      );
      return { ...options, reasoning: level === "off" ? undefined : level };
    };
    const finish = (terminal: AssistantMessage) => {
      if (terminal.stopReason === "error" || terminal.stopReason === "aborted")
        output.push({ type: "error", reason: terminal.stopReason, error: terminal });
      else if (terminal.stopReason !== "pending")
        output.push({ type: "done", reason: terminal.stopReason, message: terminal });
      output.end(terminal);
    };
    const drive = async () => {
      let target = run?.backup ?? lane;
      for (;;) {
        // Events wait until the model produces output, so a request that fails before any can
        // move to a backup without the lane seeing two starts.
        const held: StreamEvent[] = [];
        let producing = false;
        let terminal: AssistantMessage | undefined;
        try {
          const stream = boundedStream(
            target,
            context,
            optionsFor(target),
            attempt?.attempt ?? 1,
            bounds,
          );
          for await (const event of stream) {
            if (!producing && event.type === "error") {
              terminal = event.error;
              break;
            }
            if (!producing && "partial" in event && !hasOutput(event.partial)) {
              held.push(event);
              continue;
            }
            producing = true;
            for (const waiting of held.splice(0)) output.push(waiting);
            output.push(event);
            if (event.type === "done" || event.type === "error") {
              output.end(event.type === "done" ? event.message : event.error);
              return;
            }
          }
          terminal ??= await stream.result();
        } catch (error) {
          terminal = failure(target, error, aborted());
        }
        if (producing) {
          finish(terminal);
          return;
        }
        if (run && attempt?.finalAttempt && !aborted() && movesToBackup(terminal)) {
          const next = await nextFallbackTarget(request, run, target, context, options, aborted);
          if (next && !aborted()) {
            run.backup = next;
            target = next;
            continue;
          }
        }
        for (const waiting of held) output.push(waiting);
        finish(terminal);
        return;
      }
    };
    void drive().catch((error: unknown) => finish(failure(lane, error, aborted())));
    return output;
  };

  const laneTarget = (model: Model<Api>) =>
    targets.get(targetKey(model.provider, model.id)) ?? primary;
  const delegate = (id: string): Provider => ({
    id,
    name: id,
    auth: { apiKey: { name: "account", resolve: async () => ({ auth: {} }) } },
    getModels: () =>
      [...targets.values()].filter((target) => target.model.provider === id).map((t) => t.model),
    // The harness requests through streamSimple only; a direct stream goes to the lane's model.
    stream: (model, context, options) => {
      const target = laneTarget(model);
      return target.models.stream(target.model, context, {
        ...options,
        apiKey: options?.apiKey ?? target.credentials?.accessToken ?? target.apiKey,
      });
    },
    streamSimple: (model, context, options) => streamFor(laneTarget(model), context, options),
  });
  const register = (target: RuntimeModelTarget) => {
    const known = [...targets.values()].some(
      (existing) => existing.model.provider === target.model.provider,
    );
    targets.set(targetKey(target.model.provider, target.model.id), target);
    if (!known) models.setProvider(delegate(target.model.provider));
    return target.model;
  };
  register(primary);

  return {
    models,
    model: primary.model,
    add(config) {
      const target = targetOf(config);
      return target ? register(target) : undefined;
    },
    beforeRequest(next) {
      pending = next;
      if (current?.runId !== next.runId)
        current = { runId: next.runId, attempted: new Set(), nextIndex: 0 };
    },
  };
}

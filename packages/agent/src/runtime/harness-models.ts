import type {
  Api,
  AssistantMessage,
  Model,
  Models,
  ModelsSimpleStreamOptions,
  Provider,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { hasPrice, highestCatalogRates } from "@rakazo/adapters/modules/pi-models";
import type { RuntimeModelTarget } from "@rakazo/adapters/modules/pi-runtime";
import {
  codexStreamIdleWatchdog,
  isCodexModel,
  modelForCompletion,
  resolveRuntimeModel,
} from "@rakazo/adapters/modules/pi-runtime";
import { MODEL_STREAM_BOUNDS } from "@rakazo/adapters/modules/pi-runtime-limits";

export type AccountModelRequest = Pick<AgentRunRequest, "model" | "tools">;

/** The assistant request Pi is about to make, as its `before_request` hook reports it. */
export interface ModelRequestAttempt {
  runId: string;
  attempt: number;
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
 * model; the lane's model is the agent's one setting or a routine's pin (Pi `lane.setModel`).
 */
export function createAccountModels(
  request: AccountModelRequest,
  timing: Partial<typeof MODEL_STREAM_BOUNDS> = {},
): AccountModels | undefined {
  const primary = targetOf(request.model);
  if (!primary) return undefined;
  const bounds = { ...MODEL_STREAM_BOUNDS, ...timing };
  const targets = new Map<string, RuntimeModelTarget>();
  let pending: ModelRequestAttempt | undefined;
  const models = createModels();

  const streamFor = (
    target: RuntimeModelTarget,
    context: TranscriptContext,
    options: ModelsSimpleStreamOptions | undefined,
  ): AssistantMessageEventStream => {
    // A request with no before_request (a compaction summary) counts as a first attempt.
    const attempt = pending?.attempt ?? 1;
    pending = undefined;
    const output = new AssistantMessageEventStream();
    const aborted = () => options?.signal?.aborted === true;
    const finish = (terminal: AssistantMessage) => {
      if (terminal.stopReason === "error" || terminal.stopReason === "aborted")
        output.push({ type: "error", reason: terminal.stopReason, error: terminal });
      else if (terminal.stopReason !== "pending")
        output.push({ type: "done", reason: terminal.stopReason, message: terminal });
      output.end(terminal);
    };
    const drive = async () => {
      const stream = boundedStream(target, context, options, attempt, bounds);
      for await (const event of stream) {
        output.push(event);
        if (event.type === "done" || event.type === "error") {
          output.end(event.type === "done" ? event.message : event.error);
          return;
        }
      }
      finish(await stream.result());
    };
    void drive().catch((error: unknown) => finish(failure(target, error, aborted())));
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
    },
  };
}

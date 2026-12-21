import type {
  AgentHarness,
  AgentHarnessOptions,
  AgentHarnessStreamOptions,
  AgentHarnessTool,
  AgentLane,
  AgentMessage,
  AgentTool,
  CompactionSettings,
  HookHandler,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models, RetryPolicy } from "@earendil-works/pi-ai";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  pruneComputerScreenshotContext,
  pruneStalePageStateContext,
  pruneStaleToolResults,
} from "@rakazo/adapters/modules/pi-runtime";
import {
  MODEL_PROVIDER_MAX_RETRIES,
  MODEL_PROVIDER_MAX_RETRY_DELAY_MS,
  MODEL_STREAM_TIMEOUT_MS,
} from "@rakazo/adapters/modules/pi-runtime-limits";
import type { GuardrailDeps } from "./guardrails.js";
import { installGuardrails } from "./guardrails.js";
import type { ModelRequestAttempt } from "./harness-models.js";
import type { RakazoToolContext } from "./harness-tools.js";
import { toHarnessTool } from "./harness-tools.js";
import type { ContextSeen } from "../input/role-context.js";
import { ROLE_CONTEXT_KEY } from "../input/role-context.js";
import { createToolSearch } from "./tool-search.js";
import type { SessionToolSet } from "./pi-tool-set.js";

/** Pi's defaults (compaction.js:75-79), stated so a Pi upgrade cannot move them silently. */
export const SESSION_COMPACTION: CompactionSettings = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
};

/**
 * Same-model retries of one assistant request, after pi-ai's provider retry inside each attempt:
 * Claude Code retries transient failures "up to 10 times with exponential backoff"; this waits
 * 2, 4, 8, 16, 32 and 60 s, about two minutes, while the recruiter sees "retrying".
 */
export const SESSION_RETRY: RetryPolicy = {
  enabled: true,
  maxRetries: 6,
  baseDelayMs: 2_000,
  maxAgentDelayMs: 60_000,
};

/** Each request's time to headers and its provider-level retries (pi-ai `retryProviderRequest`). */
export const SESSION_STREAM_OPTIONS: AgentHarnessStreamOptions = {
  timeoutMs: MODEL_STREAM_TIMEOUT_MS,
  maxRetries: MODEL_PROVIDER_MAX_RETRIES,
  maxRetryDelayMs: MODEL_PROVIDER_MAX_RETRY_DELAY_MS,
};

/** A run's own model, as its input names it (a routine's choice). */
export interface SessionModelPin {
  modelProvider: string;
  modelId: string;
  thinkingLevel?: string | null;
}

/** The model a run starts on and its thinking level. */
export interface SessionRunModel {
  model: Model<Api>;
  thinkingLevel?: ThinkingLevel;
}

/** Everything the session host needs to attach a harness to one (thread, bot) session. */
export interface SessionConfig {
  models: Models;
  model: Model<Api>;
  thinkingLevel?: ThinkingLevel;
  systemPrompt: NonNullable<AgentHarnessOptions<RakazoToolContext>["systemPrompt"]>;
  tools: AgentHarnessTool<RakazoToolContext>[];
  /** The tools offered from the start; the others are found with the tool search. */
  activeTools: string[];
  /** Pi resolves it for each tool batch (`drive/tools.js` `resolveToolContext`). */
  toolContext?: NonNullable<AgentHarnessOptions<RakazoToolContext>["toolContext"]>;
  /** The runner's tools by stored name, for a card answered with a press (`dispatchApproved`). */
  toolSet?: Pick<SessionToolSet, "byName">;
  compaction: CompactionSettings;
  retry: RetryPolicy;
  streamOptions: AgentHarnessStreamOptions;
  /**
   * Read when an input starts a run: the input's pin, else the agent's current setting, with the
   * input's trigger (a recruiter's own turn takes the chat's effort mode). Undefined keeps the
   * lane's model.
   */
  modelFor?(
    pin: SessionModelPin | undefined,
    trigger: string,
  ): Promise<SessionRunModel | undefined>;
  /** A tool's stored name from the name the model calls it by (`ToolDefinition.exposedName`). */
  storedToolName?(name: string): string;
  /** The `before_tool` checks, also met by an approved call that replays in run setup. */
  checkTool?: GuardrailDeps["checkTool"];
  /** Registers hooks once the harness and its lane exist; returns their disposer. */
  install?(harness: AgentHarness<RakazoToolContext>, lane: AgentLane): () => void;
}

export function piToolScope({ toolContext }: Pick<SessionConfig, "toolContext">) {
  return typeof toolContext === "function" ? toolContext(BACKGROUND_CONTEXT) : undefined;
}

export interface SessionConfigPieces {
  models: Models;
  model: Model<Api>;
  thinkingLevel?: ThinkingLevel;
  systemPrompt: SessionConfig["systemPrompt"];
  /** Plain Pi tools beside the runner's `toolSet` (the tool search adds its own). */
  tools: AgentTool[];
  /** The runner's Pi tools (tools/factory.ts `buildToolSet`), each running its own definition. */
  toolSet?: SessionToolSet;
  toolContext?: SessionConfig["toolContext"];
  guardrails?: GuardrailDeps;
  /** Pi `after_tool` beside the guardrails' own (hooks/before-tool-guards.ts `afterTool`). */
  afterTool?: HookHandler<"after_tool">;
  maxImagesPerPrompt?: number;
  /** Connector tools offered once the tool search finds them, by their exposed names. */
  deferred?: ConnectorTool[];
  retry?: RetryPolicy;
  /** Pi `before_request` for the account's models (`AccountModels.beforeRequest`). */
  beforeRequest?(request: ModelRequestAttempt): void;
  modelFor?: SessionConfig["modelFor"];
  storedToolName?: SessionConfig["storedToolName"];
  /** Pi `before_run`: the facts a run starts with, placed after its prompt (run-facts.ts). */
  runFacts?(
    prompt: AgentMessage[],
    signal: AbortSignal,
    seen: ContextSeen,
  ): Promise<AgentMessage[] | AgentMessage | undefined>;
}

function installContextHooks(
  harness: AgentHarness<RakazoToolContext>,
  lane: AgentLane,
  pieces: SessionConfigPieces,
): () => void {
  const disposers = [
    harness.hooks.on("before_run", async (event, context) => {
      // A context message the session holds since its last compaction is not added again.
      const seen: ContextSeen = async (key) =>
        (
          await lane.findEntries(
            { type: "message", stopAtType: "compaction", order: "newestFirst" },
            context,
          )
        ).some(
          (entry) =>
            entry.type === "message" &&
            (entry.message as unknown as Record<string, unknown>)[ROLE_CONTEXT_KEY] === key,
        );
      const facts = await pieces.runFacts?.(
        event.prompt,
        context.abortSignal ?? new AbortController().signal,
        seen,
      );
      const messages = facts === undefined ? [] : Array.isArray(facts) ? facts : [facts];
      return messages.length ? { messages } : undefined;
    }),
    harness.hooks.on("before_request", (event) => {
      if (event.step === "assistant")
        pieces.beforeRequest?.({
          runId: event.runId,
          attempt: event.attempt,
        });
      return undefined;
    }),
    harness.hooks.on("transform_context", (event) => ({
      messages: pruneComputerScreenshotContext(
        pruneStaleToolResults(pruneStalePageStateContext(event.messages)),
        pieces.maxImagesPerPrompt,
      ),
    })),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

/**
 * Assembles a session's configuration from pieces the caller has already built for the
 * (thread, bot): models, system prompt and runtime tools.
 */
export function buildSessionConfig(pieces: SessionConfigPieces): SessionConfig {
  const deferred = new Set(pieces.deferred?.map((tool) => tool.name));
  const search = deferred.size ? createToolSearch(pieces.deferred ?? []) : undefined;
  const tools = [...pieces.tools, ...(search ? [search.tool] : [])];
  const retry = pieces.retry ?? SESSION_RETRY;
  const bridged = tools.map((tool) => toHarnessTool(tool));
  return {
    models: pieces.models,
    model: pieces.model,
    ...(pieces.thinkingLevel === undefined ? {} : { thinkingLevel: pieces.thinkingLevel }),
    systemPrompt: pieces.systemPrompt,
    tools: [...(pieces.toolSet?.tools ?? []), ...bridged],
    activeTools: [
      ...(pieces.toolSet?.activeTools ?? []),
      ...tools.map((tool) => tool.name).filter((name) => !deferred.has(name)),
    ],
    ...(pieces.toolSet ? { toolSet: pieces.toolSet } : {}),
    ...(pieces.toolContext ? { toolContext: pieces.toolContext } : {}),
    ...(pieces.storedToolName ? { storedToolName: pieces.storedToolName } : {}),
    ...(pieces.guardrails?.checkTool ? { checkTool: pieces.guardrails.checkTool } : {}),
    compaction: SESSION_COMPACTION,
    retry,
    streamOptions: SESSION_STREAM_OPTIONS,
    ...(pieces.modelFor ? { modelFor: pieces.modelFor } : {}),
    install(harness, lane) {
      search?.bind(lane);
      const disposers = [
        installContextHooks(harness, lane, pieces),
        installGuardrails(harness, lane, pieces.guardrails ?? {}),
        ...(pieces.afterTool ? [harness.hooks.on("after_tool", pieces.afterTool)] : []),
      ];
      return () => {
        for (const dispose of disposers) dispose();
      };
    },
  };
}

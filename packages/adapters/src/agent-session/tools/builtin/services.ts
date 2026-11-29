import type {
  AdapterContext,
  BrowserProvider,
  ComputerRef,
  ConnectorTool,
  DurableMemoryScope,
  SemanticMemoryProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type { CloudAgentConnection } from "../../../cloud-agent-factory.js";
import type { UnchangedVisualStreak } from "../../../computer-tools.js";
import type { ExecutorDeps } from "../../../executor.js";
import type { ToolCall } from "../contract.js";

// What the builtin and coordination tools call (runner workstream A). The closure in executor.ts
// read these from its own locals; here they are one worker-wide set of services plus the facts of
// the operation a call runs in, resolved from records by the session runner (workstream D). The
// catalogs are built from these services (catalog.ts), so `ToolServices` gets no member here.

/** The worker's deps the builtin tools use: the privileged handle, scoped by `ToolScope` ids. */
export type BuiltinDeps = Pick<
  ExecutorDeps,
  | "prisma"
  | "events"
  | "jobs"
  | "sandbox"
  | "memory"
  | "home"
  | "artifacts"
  | "connectors"
  | "secretStore"
  | "secretHttp"
  | "embedder"
  | "email"
  | "webOrigin"
  | "onTicketChange"
  | "mcpAllowPrivateEndpoint"
  | "notifications"
>;

/** The run a call belongs to: the run row of Pi's operation (`call.operationId`). */
export interface OperationRun {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  trigger: string;
  sourceMessageId: string | null;
  /** The attempt row an ask card pauses (`pauseRunForInput`). */
  attemptId: string;
}

export interface OperationBot {
  id: string;
  name: string;
  spaceId: string;
}

export interface OperationThread {
  id: string;
  groupId: string | null;
  nextMessageSeq: number;
  historyCompactedUpToSeq: number | null;
  historyCompactionGeneration: number;
}

/**
 * The run's computer, started the first time a tool needs it (`lazyRunComputer`), with the screen
 * facts the closure kept beside it. One per operation.
 */
export interface OperationComputer {
  /** The stored computer row id (background-launch marker, `sleepComputerIfIdle`). */
  storedId: string;
  mode: "team" | "dedicated";
  get(): Promise<ComputerRef>;
  readonly ready: ComputerRef | undefined;
  /** The workspace changed: export it at the run's end (`createRunWorkspaceCheckpoint`). */
  markDirty(): void;
  flush(): Promise<unknown>;
  /** The person holds the screen (takeover). */
  heldForTakeover: boolean;
  /** A locked computer reaches only allowed sites and holds no shell secrets. */
  networkLocked(): boolean;
  /** Re-applies the site rules to a started computer. */
  applyNetwork(computer: ComputerRef): Promise<void>;
  /** Screen state across this run's computer calls. */
  visual: { streak: UnchangedVisualStreak; lastFrameId?: string };
}

/** The facts of one operation, as the executor's run setup held them. */
export interface BuiltinOperation {
  run: OperationRun;
  bot: OperationBot;
  thread: OperationThread;
  /** The adapter context of this operation; its signal is Pi's (`call.signal`). */
  context: AdapterContext;
  /** Secret values redacted from what the model and the screen read; grows during the run. */
  secrets: { readonly values: string[]; register(values: string[]): void };
  /** The bot's space variables for shell commands. */
  agentEnvironment: Record<string, string>;
  /** Supplier names hidden from this recruiter (`ToolScope.hideVendors`). */
  visible(text: string): string;
  computer: OperationComputer;
  /** Semantic memory, when the deployment configures one. */
  semanticMemory?: {
    provider: SemanticMemoryProvider;
    scope: DurableMemoryScope;
  };
  /** The messaging channel the run came from, if any. */
  channelId: string | undefined;
  /** History search reads only messages before this one. */
  historySearchBeforeSeq: number;
  /** The tools this run is offered, for `task_catalog`. */
  tools: readonly Pick<ConnectorTool, "name" | "description" | "readOnly" | "route">[];
  /** The recruiter's newest own message in this conversation: the request a hand-off carries. */
  recruiterMessage?: { id: string; text: string };
  /** The recruiter's newest message delivered into this operation while it ran. */
  steeredMessage?: { id: string; text: string };
  /** Conversations this operation gave the request to, and roles it was told are open. */
  delegation: { given: Set<string>; overruled: Set<string> };
  /** The voice call this turn was spoken on (`end_call`). */
  voiceCall?: { clientNonce: string | null; ended: boolean };
}

export interface BuiltinServices {
  deps: BuiltinDeps;
  web: WebProvider;
  browser: BrowserProvider;
  cloudAgent?: CloudAgentConnection | null;
  /**
   * The operation's facts, read once per operation by the session runner and kept by its id. The
   * catalog checks the run, bot and thread against `call.scope` and puts `call.signal` on the context.
   */
  operation(call: ToolCall): Promise<BuiltinOperation>;
}

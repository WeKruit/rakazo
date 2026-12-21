import type {
  AskRequestedSchema,
  CacheCapabilities as ConnectionCacheCapabilities,
  ConnectionCatalogItem,
  RecruitingCorrespondence,
  SandboxKind,
  UsageRecordedPayload,
} from "@rakazo/contracts";

export interface AdapterContext {
  /** Paid jobs from a scoped lookup receipt. Status reads only, never supplied by a tool. */
  contactLookupJobs?: ReadonlyMap<string, string>;
  operationId: string;
  traceId: string;
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  /** Internal lifecycle CAS captured after claiming suspending; never accepted from RPC input. */
  homeLifecycleClaim?: { computerId: string; providerRef: string | null; updatedAt: Date };
  /** Trusted: the run is in the account-wide conversation above the role teams. */
  accountWideConversation?: boolean;
  /** The reconciler reads the verified account conversation before a candidate has woken an agent. */
  mailboxCheckinThreadId?: string;
  /** Trusted in-process scheduling confirmation binding; never a provider argument. */
  schedulingConfirmationEffectId?: string;
  /** Reviewed queue content; checked inside the same campaign lock as edits and dispatch. */
  sendNowRevision?: string;
  /** Trusted native approval for creating/selecting a sending identity; never an RPC/tool argument. */
  senderConfirmationEffectId?: string;
  /** A committed role removal. Clear this role's queue without persisting a separate contact ban. */
  removedFromRole?: { effectId: string; candidateKeys: readonly string[] };
  /** Opaque fence for releasing a graphical screen without tearing down its replacement. */
  screenLeaseId?: string;
  /** When releasing a screen after cancel, also stop orphaned browser work on that screen. */
  cancelRunWork?: boolean;
  /** Trusted in-process authorization fence before external mutations; never RPC/provider input. */
  reauthorize?: () => Promise<void>;
  /** Native in-process read timing; never a provider argument or recruiter-facing output. */
  recruitingCampaignSourceRevision?: number;
  onFreeAddressRequest?: () => Promise<void>;
  onRecruitingCampaignRead?: (read: {
    roleId: string;
    campaignId: string;
    observedAt: string;
  }) => void;
  signal: AbortSignal;
  /** Connected external accounts available to this run, including their owning connector. */
  connectedConnections?: ConnectedConnector[];
  /** @deprecated Prefer connectedConnections so providers with the same app slug cannot collide. */
  connectedProviders?: string[];
}

export interface ConnectedConnector {
  id: string;
  connectorId: string;
  externalId: string;
  displayName: string;
  providerRef?: string;
}

export interface AdapterDescriptor<TCapabilities> {
  id: string;
  contractVersion: string;
  adapterVersion: string;
  capabilities: TCapabilities;
}

/**
 * In-process OAuth material for a single agent run. Not part of any RPC or
 * persisted contract. Extra provider fields such as `accountId` are copied
 * through at runtime.
 */
export interface AgentModelOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
}

/**
 * Why a stored OAuth credential is being dropped. `terminal-refresh-failure`
 * means the provider permanently rejected the refresh token; `account-changed`
 * means a refreshed token belongs to a different account than the stored one.
 */
export type ModelCredentialRetireReason = "terminal-refresh-failure" | "account-changed";

/**
 * Identity of the stored credential material whose refresh attempt triggered
 * retirement. Implementations compare access, refresh, and expiry to the secret
 * still on the credential row so a concurrently persisted newer credential —
 * same row rewritten by a successful refresh, or a reconnect — is not deleted
 * by the stale failure.
 */
export interface ModelCredentialFailedState {
  access: string;
  refresh: string;
  expires: number;
}

export interface PortableFile {
  path: string;
  content: Uint8Array;
  executable?: boolean;
}

export interface ComputerRef {
  id: string;
  botId: string;
  kind: SandboxKind;
  providerRef: string;
  /** True when the provider created an empty replacement rather than reconnecting existing state. */
  fresh?: boolean;
  /** True when this call started a stopped computer. Providers that cannot tell leave it unset. */
  started?: boolean;
}

export interface CommandRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Remove these variables after all environment overlays, including inherited values. */
  unsetEnv?: string[];
  pty?: boolean;
  /** Maximum wall-clock runtime before the command and its descendants are terminated. */
  timeoutMs?: number;
}

export type ProcessEvent =
  | { type: "stdout"; data: string }
  | { type: "stderr"; data: string }
  | { type: "exit"; code: number };

export interface ScreenRequest {
  view: "stream" | "snapshot";
  /** Request a separately authorized control stream instead of the read-only viewer. */
  interactive?: boolean;
  /** Fences an interactive stream so an older lease cannot revoke its replacement. */
  controlToken?: string;
}

export interface TerminalRequest {
  /** The active screen control token; a terminal exists only while the user holds control. */
  controlToken: string;
  /** Workspace-relative starting directory. */
  cwd?: string;
}

export interface ScreenSession {
  url: string | null;
  mimeType: string;
  close(): Promise<void>;
}

export type ComputerInput =
  | { kind: "key"; key: string; modifiers?: string[] }
  | {
      kind: "pointer";
      x: number;
      y: number;
      button?: "left" | "right";
      type: "move" | "down" | "up" | "click";
    }
  | { kind: "clipboard"; text: string };

export type ComputerAction =
  | ComputerInput
  | { kind: "scroll"; direction: "up" | "down"; amount?: number }
  | { kind: "wait"; ms: number }
  | { kind: "open"; path: string }
  | { kind: "launch"; application: string; uri?: string }
  | { kind: "focus"; application: string; uri?: string };

export interface ComputerObservation {
  frameId: string;
  capturedAt: string;
  mimeType: "image/png" | "image/jpeg";
  image: Uint8Array;
  width: number;
  height: number;
  cursor?: { x: number; y: number };
  activeWindow?: { id: string; title?: string };
}

export interface ComputerActionRequest {
  actions: ComputerAction[];
  observe?: boolean;
  settleMs?: number;
}

export interface ComputerActionResult {
  completed: number;
  observation?: ComputerObservation;
}

export interface ComputerFileEntry {
  path: string;
  kind: "file" | "dir";
  size: number;
  executable?: boolean;
}

export type AgentToolResultContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" };

/** A provider-neutral tool result an agent runtime can forward without flattening images. */
export interface AgentToolExecutionResult {
  kind: "agent_tool_result";
  content: AgentToolResultContent[];
  details: unknown;
}

/** Hooks for a tool call that can report output before it returns. */
export interface AgentToolExecutionObserver {
  /**
   * A shell command has already produced output and is still running.
   * Resolves with the final redacted result when the process exits.
   */
  onShellStillRunning?: (
    completion: Promise<{ stdout: string; stderr: string; code: number }>,
  ) => void;
}

/** Ephemeral completion data for audit hooks; result contents must be redacted before persistence. */
export interface AgentToolCompletion {
  name: string;
  executionId: string;
  durationMs: number;
  result?: unknown;
  error?: unknown;
  paused?: boolean;
  /** Declared read-only flag of a dispatched connector call; undefined for other tools. */
  readOnly?: boolean;
}

export interface ControlLeaseRef {
  leaseId: string;
  holder: "user" | "bot";
  fence: number;
}

export interface SnapshotRef {
  id: string;
  createdAt: string;
}

export interface SandboxCapabilities {
  graphical: boolean;
  pty: boolean;
  snapshots: boolean;
  takeover: boolean;
  persistentHome: boolean;
  /** Distinct graphical screens for concurrent Team bots on one computer. */
  multiScreen?: boolean;
}

export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Declared effect. `false` forces approval; `true` never relaxes the name-based gate. */
  readOnly?: boolean;
  /** In-process routing metadata. It is never exposed to the model. */
  route?: ConnectorRoute;
  /** Offered once found with the tool search, then called by its own name. */
  deferred?: boolean;
}

export interface ConnectorRoute {
  connectorId: string;
  toolName: string;
  resourceId?: string;
  resourceRevision?: string | number;
  /** Source label the tool search groups names by. Never exposed as a model schema field. */
  catalogGroup?: string;
}

export interface ConnectorCall {
  tool: string;
  args: Record<string, unknown>;
  connectionId?: string;
  executionId: string;
  route?: ConnectorRoute;
}

export type ConnectorEvent =
  | { type: "log"; message: string }
  | { type: "result"; data: unknown }
  | {
      type: "error";
      message: string;
      logIds?: string[];
      /** The provider call was invoked; its side effect may have occurred despite the error. */
      outcome?: "uncertain";
      /** The provider's HTTP status, when it answered with one. */
      status?: number;
      /** A role-contract failure code, when this error is one the role already knows how to recover. */
      code?: string;
      /** What to do next for `code`. Facts for the model, not a second instruction channel. */
      nextStep?: string;
    };

export interface ConnectorCapabilities {
  discover: boolean;
  oauth: boolean;
  secretsBrokered: boolean;
}

export type ConnectorCatalogItem = ConnectionCatalogItem;

/** "group" memory is shared by the assistants in one of the user's group conversations. */
export type MemoryDocumentScope = "bot" | "user" | "group";

export interface MemoryReadRequest {
  scope: MemoryDocumentScope;
  botId?: string;
  /** Required for group scope. */
  groupId?: string;
  path?: string;
}

export interface MemorySnapshot {
  documents: Array<{
    id: string;
    path: string;
    content: string;
    /** The structured form saved with the document, when its writer saved one. */
    data?: unknown;
    revision: number;
    updatedAt?: string;
  }>;
}

export interface MemorySearchRequest {
  query: string;
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemorySearchResult {
  path: string;
  snippet: string;
  score: number;
}

/** A full-document save lost the race to another writer. The caller should read again. */
export const MEMORY_REVISION_CONFLICT_ERROR =
  "Memory changed since it was read. Read the latest version and save again.";

export class MemoryRevisionConflictError extends Error {
  constructor() {
    super(MEMORY_REVISION_CONFLICT_ERROR);
  }
}

/** A file or response larger than the byte limit the caller set. */
export class ByteLimitError extends Error {}

export interface MemoryCommitRequest {
  scope: MemoryDocumentScope;
  botId?: string;
  /** Required for group scope. */
  groupId?: string;
  path: string;
  content: string;
  /**
   * The structured form of this content, for a document the server reads back. A save without
   * it clears the stored one, so data never outlives the text it described.
   */
  data?: unknown;
  /** Revision used to prepare this replacement; 0 creates a new document. */
  expectedRevision: number;
  sourceRunId?: string;
  sourceThreadId?: string;
}

export interface MemoryRevision {
  id: string;
  path: string;
  revision: number;
  content: string;
}

export interface MemoryImportFile extends PortableFile {
  /** Target document revision used to prepare this import; 0 creates a new document. */
  expectedRevision: number;
}

export interface MemoryExportRequest {
  scope: "bot" | "user" | "all";
  botId?: string;
}

export interface MemoryCapabilities {
  search: boolean;
  revisions: boolean;
  markdownPortable: boolean;
}

export interface AgentInputImage {
  name: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  data: Uint8Array;
}

export interface AgentSteeringMessage {
  id: string;
  messageId: string;
  text: string;
  /** Persisted history text before attachment paths are appended. */
  historyText?: string;
  images?: AgentInputImage[];
}

/** Adapter-supplied cache policy metadata; absent fields mean unknown. */
export type CacheCapabilities = ConnectionCacheCapabilities;

export interface AgentRunModel {
  cacheCapabilities?: CacheCapabilities;
  provider: string;
  id: string;
  apiKey?: string;
  /** Cloudflare account id stored with a gateway BYOK credential. */
  accountId?: string;
  /** Cloudflare AI Gateway id stored with a gateway BYOK credential. */
  gatewayId?: string;
  baseUrl?: string;
  /** Whether this custom connection accepts standard reasoning_effort. */
  reasoning?: boolean;
  /** Whether this custom connection accepts image input. */
  acceptsImages?: boolean;
  /** Maximum number of image inputs the model connection accepts in one request. */
  maxImagesPerPrompt?: number;
  /** Maximum completion tokens sent to the model endpoint. */
  maxTokens?: number;
  /** Generic connection context window, overriding catalog limits when configured. */
  contextWindow?: number;
  /** Preferred thinking effort for reasoning models; clamped to the model’s supported set. */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** Thinking effort for the run's first model step only; later steps use thinkingLevel. */
  firstStepThinkingLevel?: "low";
  /** In-process OAuth credential from the encrypted store for this run. */
  oauth?: {
    credential: AgentModelOAuthCredential;
    persist?: (credential: AgentModelOAuthCredential) => Promise<void>;
    /** Authoritative load-modify-persist operation, shared by API and workers. */
    modify?: (
      fn: (current: AgentModelOAuthCredential) => Promise<AgentModelOAuthCredential | undefined>,
      signal?: AbortSignal,
    ) => Promise<AgentModelOAuthCredential>;
    /** Drop the stored credential after a terminal provider rejection. */
    retire?: (
      reason: ModelCredentialRetireReason,
      detail?: string,
      failed?: ModelCredentialFailedState,
    ) => Promise<boolean | undefined>;
  };
}

export type AgentContextStrategy = "current" | "retrieval" | "snapshots" | "cache-aware";
export const DEFAULT_CONTEXT_STRATEGY: AgentContextStrategy = "retrieval";

export interface AgentRunRequest {
  /** Awaited producer-side accounting, independent of event-consumer cancellation. */
  onUsage?: (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => void | Promise<void>;
  contextStrategy?: AgentContextStrategy;
  /** Exclusive workflow cost bucket; retrieval tool turns are detected for answer calls. */
  usageOperationKind?: UsageOperationKind;
  botId: string;
  threadId: string;
  runId: string;
  /** Native source represented by the current prompt; run authorization retains its immutable source separately. */
  sourceMessageId?: string | null;
  prompt: string;
  instructions: string;
  history: Array<{
    id?: string;
    createdAt?: string;
    role: "user" | "assistant" | "system";
    content: string;
    /** Proven current-task context must survive history windows and context selection. */
    requiredForRun?: true;
    /** Stands in for older messages (a compaction summary or recalled memory). */
    summary?: true;
    /** Images attached to this message, hydrated only for recent user turns. */
    images?: AgentInputImage[];
    /** The model's own reasoning behind this reply; replayed only to the same model. */
    thinking?: AgentThinking;
  }>;
  currentTurnImages?: AgentInputImage[];
  tools: ConnectorTool[];
  model: AgentRunModel;
  /** Ordered, user-selected models eligible after provider unavailability. */
  fallbackModels?: Array<Pick<AgentRunModel, "provider" | "id">>;
  /** Resolve one configured backup lazily so healthy primary turns do no extra auth work. */
  resolveFallbackModel?: (provider: string, modelId: string) => Promise<AgentRunModel>;
  /** Persist the selected backup against the active run lease before requesting it. */
  onModelChange?: (provider: string, modelId: string) => Promise<void>;
  /** Resolve an explicitly requested helper model within the active user and space scope. */
  resolveModel?: (provider: string, modelId: string) => Promise<AgentRunModel>;
  resumeFromCheckpoint?: string;
  script?: ScriptedTurn[];
  /**
   * FYI bot-message wakes and scheduled routines may finish with no text.
   * When set, skip synthetic empty-turn fallbacks (including after tools).
   */
  allowSilentEmpty?: boolean;
  /** Contextual fallback when a non-silent run produces no written response. */
  emptyResponseText?: string;
  executeTool?: (
    name: string,
    args: Record<string, unknown>,
    executionId: string,
    route?: ConnectorRoute,
    observer?: AgentToolExecutionObserver,
  ) => Promise<unknown>;
  /** The arguments of a tool call parsed so far while the model is still writing them. */
  onToolCallDelta?: (call: { id: string; name: string; args: Record<string, unknown> }) => void;
  /** Called after a tool returns; implementations must not persist raw result contents. */
  onToolCompleted?: (completion: AgentToolCompletion) => Promise<void> | void;
  /**
   * Keep a tool result that exceeds the context clip as a thread artifact so the model can read
   * the rest with artifact_read. Returns undefined when storage is unavailable or refused.
   */
  storeToolOutput?: (output: {
    name: string;
    executionId: string;
    text: string;
  }) => Promise<{ artifactId: string; length: number } | undefined>;
  /** Atomically claim durable user steering at the runtime's next safe turn boundary. */
  /**
   * One short notice of memory, skills or tools changed since the run started, claimed at the
   * next turn boundary. The run's instructions stay as they were, keeping the cached prefix.
   */
  claimContextNotice?: () => Promise<string | undefined>;
}

export interface ScriptedTurn {
  assistant?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  ask?: {
    text: string;
    detail?: string;
    actions?: Array<{ id: string; label: string }>;
    requestedSchema?: AskRequestedSchema;
  };
  takeover?: { reason: string };
  files?: Array<{ path: string; content: string }>;
  memory?: Array<{
    scope: "bot" | "user";
    path: string;
    content: string;
    expectedRevision: number;
  }>;
  complete?: boolean;
}

/** Provider-neutral per-call measurements. Null means unavailable, never free/zero.
 * Input excludes cache buckets. Reasoning is already included in output.
 */
export interface AgentUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  costSource?: string | null;
  pricingVersion?: string | null;
  usageSource?: string | null;
}

/** Provider reasoning blocks of one assistant message and the model that wrote them. */
export interface AgentThinking {
  provider: string;
  model: string;
  api: string;
  blocks: Array<{ thinking: string; thinkingSignature?: string; redacted?: boolean }>;
}

export type UsageOperationKind = "answer" | "setup" | "retrieval" | "subagent" | "compaction";

export interface ModelCallObserver {
  beforeCall(call: {
    provider: string;
    modelId: string;
    inputTokensEstimate: number;
    maxOutputTokens: number;
    /** Explicit adapter-known write bucket required by this request, not a billing prediction. */
    cacheWriteRetention?: "1h";
  }): string | Promise<string>;
  afterCall(reservationId: string, usage: AgentUsage | null): void | Promise<void>;
}

export type AgentRuntimeEvent =
  | { type: "text"; text: string }
  | {
      type: "progress";
      text: string;
      /** Provider-generated tool status rather than assistant-authored narration. */
      activity?: true;
      /** Runtime phase behind an empty activity line, e.g. native context compaction. */
      phase?: "compacting" | "thinking" | "retrying";
      /** ≤8-word user-safe label for a thinking phase; never raw reasoning. */
      summary?: string;
      /** ≤200-char user-safe thinking line: sanitized reasoning summary or last tool intent. */
      thought?: string;
      /** ISO time the phase update was produced. */
      at?: string;
      /** ISO time the current thinking stretch began, for a running thinking clock. */
      thinkingSince?: string;
    }
  | { type: "tool"; name: string; args: Record<string, unknown>; executionId: string }
  | {
      type: "ask";
      text: string;
      detail?: string;
      actions?: Array<{ id: string; label: string }>;
      /** The person may pick several of the actions. */
      multiple?: boolean;
      requestedSchema?: AskRequestedSchema;
    }
  | { type: "takeover"; reason: string }
  /** The reasoning behind the latest assistant message, for that model's next turn. */
  | ({ type: "thinking" } & AgentThinking)
  | ({
      type: "usage";
      /** Producer-side onUsage completed; consumers must not account it again. */
      accounted?: boolean;
      /** Measured model stream time, excluding usage accounting and budget settlement. */
      timing?: Omit<UsageRecordedPayload, "callId">;
      provider: string;
      model: string;
      callId?: string;
      operationKind?: UsageOperationKind;
      agentId?: string;
    } & AgentUsage)
  | { type: "checkpoint"; blob: string }
  | { type: "done"; text?: string; failed?: true };

export interface AgentRuntimeCapabilities {
  streaming: boolean;
  compaction: boolean;
  tools: boolean;
  scripted: boolean;
}

export interface VoiceInfo {
  id: string;
  label: string;
  description?: string;
}

export interface SpeechClip {
  bytes: Uint8Array;
  mimeType: "audio/mpeg" | "audio/wav" | "audio/ogg";
}

export interface VoiceCapabilities {
  catalog: boolean;
  synthesize: boolean;
  transcribe: boolean;
}

export interface VoiceVerifyResult {
  ok: boolean;
  message?: string;
}

export interface VoiceSynthesizeRequest {
  text: string;
  voiceId: string;
  apiKey: string;
  /** Connection speech model. Fish uses this, then `FISH_TTS_MODEL`, then s2.1-pro. */
  model?: string;
  signal?: AbortSignal;
}

export interface VoiceTranscribeRequest {
  audio: Uint8Array;
  mimeType: string;
  apiKey: string;
  /**
   * Language of the recording, as a BCP-47 tag or an ISO 639-1 code. Providers treat it
   * as a hint: Fish Audio guesses when it is missing, and a wrong guess turns speech in
   * one language into lookalike words of another.
   */
  language?: string;
  signal?: AbortSignal;
}

/** Server-normalized rows from one authorized live mailbox GET, never raw provider output. */
export interface RecruitingInboxObservation {
  threadId: string;
  roleId: string;
  sourceId: string;
  sourceRevision: number;
  botId: string;
  campaignId: string;
  observedAt: string;
  emails: RecruitingCorrespondence["emails"];
}

/** The sent email as the mail service's `email_sent` webhook carries it (guides/webhook-events). */
export type InstantlySentNotice = {
  workspace: string;
  eaccount: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  sentAt: string;
};

export interface BackgroundJobPayloads {
  "routine.wakeup": { routineId: string; scheduledFor: string };
  "computer.sleep": { computerId: string };
  "computer.update": { updateId: string };
  "computer.control-expire": { computerId: string; leaseId: string };
  "skill.teaching-expire": { skillId: string };
  "messaging.deliver": { runId?: string };
  /** Reconcile durable remote-agent intent; scope is loaded from the database. */
  "cloud_agent.poll": { agentId: string };
  /** Look for new candidate replies on a role conversation and tell the recruiter about them. */
  "recruiting_checkin.start": { threadId: string };
  /** Run the quick people search beside a started discovery and save its people. */
  "recruiting_quick_search.run": { threadId: string; botId: string; creationEffectId: string };
  /** Read companies people worked at that no account has read yet, a batch at a time. */
  "recruiting_companies.read": Record<string, never>;
  /** Read and grade the people a recruiter supplied by profile link (one link, or a CSV). */
  "recruiting_supplied_people.grade": { threadId: string; botId: string; effectId: string };
  /** Re-read shown people's saved profiles against changed hard requirements (user card 12-14). */
  "recruiting_recheck.rejudge": {
    threadId: string;
    botId: string;
    runId: string;
    /** One batch of the system's re-check after a role edit. */
    automatic?: true;
    /** The tool call that asked for the re-check; one re-read per call (absent on older jobs). */
    invocationId?: string;
    roleId: string;
    requirementsRevision: number;
    candidateKeys: string[];
    /** Only the role's nice-to-haves are read; the grade and hard findings stay (P2). */
    preferencesOnly?: true;
  };
  /** Bring a people-search agent run that outlived its turn back to the agent that started it. */
  "recruiting_agent_run.wait": { threadId: string; botId: string; agentRunId: string };
  /** Tell a conversation once when the sending mailbox a send waited on becomes active. */
  "sending_mailbox.wait": {
    runId: string;
    roleId: string | null;
    sourceMessageId: string | null;
    threadId: string;
    botId: string;
    serverId: string;
    since: string;
    /** The conversation that asked, when it is not the thread that armed the wait. */
    originThreadId?: string;
    originBotId?: string;
  } & (
    | { email: string; freeOrder?: never }
    | { email?: never; freeOrder: { userId: string; createdAt: string } }
  );
  /** Tell the originating conversation once when a delayed email lookup is stored. */
  "email_lookup.wait": {
    roleId?: string;
    threadId: string;
    botId: string;
    spaceId: string;
    userId: string;
    effectId: string;
    since: string;
  };
  /** Project facts from one newly saved candidate page; authorization is re-read by the worker. */
  "recruiting_profile.project": { pageEffectId: string };
  /**
   * Save one sent email the mail service announced to its role's mail: from the notice's own copy
   * of the email when it carries one, else read by its id.
   */
  "recruiting_inbox.sent": {
    threadId: string;
    campaignId: string;
    emailId: string;
    email?: InstantlySentNotice;
  };
  /** Save a role's Interview read again after a calendar write from its conversation. */
  "recruiting_interviews.refresh": { threadId: string };
  /** Rebuild one account's Contacts read model; queued by the database's change triggers. */
  "recruiting_contacts.build": { userId: string; spaceId: string };
  /** Normalize a canonical native mailbox receipt without blocking its caller. */
  "recruiting_inbox.project": { effectId: string } | { observation: RecruitingInboxObservation };
  /** Place the mailbox orders an account paid for and assign it the delivered mailboxes. */
  "mailbox.order": { userId: string };
  /** Read a role campaign's people from the mail service into the Sent emails observation. */
  "recruiting_outreach.sync": { userId: string; spaceId: string; roleCampaignId: string };
  /** After a conversation goes quiet, make sure the person's newest message got a reply. */
  "thread.reply_check": { threadId: string };
  /** Ask the judge whether a person's own message is frustrated or a complaint; flag it if so. */
  "user_message.flag": { messageId: string };
  "admin_flag.missing_company_info": {
    spaceId: string;
    userId: string;
    threadId: string;
    roleId: string;
    roleTitle?: string;
    company?: string | null;
    missing: string[];
  };
  /** Deliver a run notification whose first push failed; the queue retries with backoff. */
  "notification.retry": { runId: string; message: NotificationMessage };
  /** Close a poll card at its deadline (or early once everyone voted) and wake its asker. */
  "poll.close": { messageId: string; pollId: string };
  /** List a bot's tools ahead of its first run; scope is loaded from the database. */
  "discovery.warm": { botId: string };
  /** Own one agent's conversation session and hand its inputs to its Pi lane. */
  "session.drive": { sessionId: string; approvalEffectId?: string };
  /** One-time upgrade: turn work still live on the run harness into session inputs. */
  "session.cutover": Record<string, never>;
}

export type BackgroundJobName = keyof BackgroundJobPayloads;

export type BackgroundJob = {
  [Name in BackgroundJobName]: {
    name: Name;
    payload: BackgroundJobPayloads[Name];
    availableAt?: Date;
    replaceKey?: string;
    /**
     * Leave an existing job with `replaceKey` alone while it still has attempts
     * left, including one waiting out backoff. A started, exhausted or missing
     * job is replaced. Every "make sure this job exists" request sets it; omit it
     * when the request carries something new, such as a changed schedule.
     */
    keepExisting?: boolean;
    /** Cap retried executions; omit to use the job queue's default. */
    maxAttempts?: number;
    /** Graphile named queue: the jobs of one queue run one at a time, so a queue bounds them. */
    queue?: string;
  };
}[BackgroundJobName];

/** `signal` is the queue's shutdown signal: it aborts when the job should exit early. */
export type BackgroundJobHandlers = {
  [Name in BackgroundJobName]: (
    payload: BackgroundJobPayloads[Name],
    signal: AbortSignal,
  ) => Promise<void>;
};

export interface JobPublisher {
  enqueue(job: BackgroundJob): Promise<void>;
  cancel(key: string): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeFanout {
  describe(): AdapterDescriptor<{ distributed: boolean; push: boolean }>;
  publish(topic: string, payload: string): Promise<void>;
  subscribe(topic: string, onMessage: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export interface SecretRecord {
  id: string;
  /** Opaque reference; persisted in the existing ciphertext column. */
  ref: string;
  ciphertext: string;
}

export type SecretContext = string | { recordId: string; signal?: AbortSignal };
export interface SecretPutOptions {
  recordId?: string;
  ephemeral?: boolean;
}
export type SecretChangeListener = (ref: string) => void;

export interface ArtifactPut {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface NotificationMessage {
  kind: "completion" | "failure" | "help" | "takeover";
  title: string;
  body: string;
  botId: string;
  threadId: string;
  /** Group chat that owns threadId, so a tap does not open the bot's direct thread. */
  groupId?: string;
}

/** A product-authored transactional email, independent of its delivery vendor. */
export interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MessagingCapabilities {
  direct: boolean;
  groups: boolean;
  typing: boolean;
}

/** One messaging platform behind the chat surface (sendblue, slack, …). */
export interface MessagingPlatformDescriptor {
  provider: string;
  capabilities: MessagingCapabilities;
}

/** Send into an existing conversation, addressed by its opaque thread id. */
export interface MessagingSendRequest {
  threadId: string;
  body: string;
  /** Stable key so retries of the same logical send can be deduped upstream. */
  idempotencyKey?: string;
}

export interface MessagingSendResult {
  handle: string;
}

/** Provider-neutral inbound message after platform webhook parsing. */
export type TeamChatMessageKind = "direct" | "mention" | "ambient";

export interface MessagingInboundMessage {
  type: "message";
  provider: string;
  /** Per-message transport when one provider spans multiple networks (for example SMS vs RCS). */
  transport?: string;
  /** Provider message id; drives replay-safe client nonces downstream. */
  handle: string;
  /** Opaque conversation id — pass back to sendToThread to reply. */
  threadId: string;
  /** True for a 1:1 conversation with the deployment's line/bot. */
  isDirect: boolean;
  /** Sender address within the provider (E.164, Slack user id, …). */
  from: string;
  /** Sender display name when the platform provides one. */
  fromLabel: string | null;
  /** Group/channel display name; null for DMs or when unknown. */
  channelName: string | null;
  /** Group roster addresses when the platform reports them; often empty. */
  participants: string[];
  content: string;
  mediaUrl: string | null;
  /** Team-room workspace/team id when the platform reports one (Slack team_id, …). */
  workspaceId?: string;
  /** Stable conversation key within the workspace (channel id, DM key, …). */
  conversationKey?: string;
  /** How this message should engage the team-chat bot. */
  kind?: TeamChatMessageKind;
  /** Provider thread id for in-channel replies (Slack thread_ts); null for channel root. */
  replyThreadId?: string | null;
  /** True when the sender is another bot/app. */
  senderIsBot?: boolean;
  /** Display names for room participants when the platform reports them. */
  participantNames?: string[];
}

/** Provider-neutral inbound team/external room message for TeamChatBridge. */
export interface TeamChatInboundMessage {
  eventId: string;
  workspaceId: string;
  kind: TeamChatMessageKind;
  conversationType?: "im" | "channel" | "group" | "mpim";
  conversationKey: string;
  /** Messaging threadId used with sendToThread. */
  conversationId: string;
  conversationName?: string;
  participantNames?: string[];
  replyThreadId: string | null;
  senderId: string;
  senderName: string;
  senderIsBot?: boolean;
  content: string;
}

export interface TeamChatSendRequest {
  conversationId: string;
  replyThreadId: string | null;
  content: string;
  idempotencyKey?: string;
}

export interface TeamChatSendResult {
  handle: string;
}

/** Provider-neutral outbound delivery status after platform webhook parsing. */
export interface MessagingOutboundStatus {
  type: "status";
  provider: string;
  handle: string;
  status: string;
}

export type MessagingInboundEvent = MessagingInboundMessage | MessagingOutboundStatus;

export interface WebSearchCapabilities {
  search: boolean;
  /** True when results come from the active model’s native search, not a third-party API. */
  native?: boolean;
  /** True when search works without a hosted search vendor or API key. */
  keyless?: boolean;
}

export interface WebFetchCapabilities {
  fetch: boolean;
  /** True when readable extraction runs without executing page JavaScript. */
  readability: boolean;
}

export interface WebSearchRequest {
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
}

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebFetchRequest {
  url: string;
  maxChars?: number;
  /** Where in the page's text this read starts (0 by default). */
  startIndex?: number;
  signal?: AbortSignal;
}

export interface WebFetchResult {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}

/** Page-level browser on the bot computer (DOM refs), not a hosted browser vendor. */
export interface BrowserCapabilities {
  page: boolean;
  /** True when element refs from snapshot can be clicked or filled. */
  refs: boolean;
  /** True when the adapter runs without a hosted browser vendor or API key. */
  keyless?: boolean;
}

export interface BrowserNavigateRequest {
  url: string;
  signal?: AbortSignal;
}

export interface BrowserNavigateResult {
  url: string;
  title: string;
  /** When set, the page tool could not operate; use computer_act instead. */
  fallback?: "computer_act";
  error?: string;
}

export interface BrowserSnapshotRequest {
  signal?: AbortSignal;
}

export interface BrowserSnapshotNode {
  /** Stable element ref for browser_act (e.g. e12). */
  ref: string;
  role: string;
  name: string;
  value?: string;
  tag?: string;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  /** Compact accessibility-style tree for the model. */
  tree: string;
  elements: BrowserSnapshotNode[];
  fallback?: "computer_act";
  error?: string;
}

export type BrowserActKind = "click" | "fill" | "type";

export type BrowserActStep =
  | { kind: "click"; ref: string }
  | {
      kind: "fill" | "type";
      ref: string;
      text: string;
      /** Refuse the step unless the page is on this origin when it is applied. */
      origin?: string;
    };

export interface BrowserActRequest {
  actions: BrowserActStep[];
  signal?: AbortSignal;
}

export interface BrowserActResult {
  ok: boolean;
  completed: number;
  /** An action may have taken effect before its response was lost. Observe before continuing. */
  uncertain?: boolean;
  url: string;
  title: string;
  /** Snapshot after the actions when available. */
  tree?: string;
  elements?: BrowserSnapshotNode[];
  fallback?: "computer_act";
  error?: string;
}

/** A sandbox must route these commands through its owned screen, never generic host execution. */
export type PageBrowserCommand =
  | { command: "navigate"; url: string }
  | { command: "snapshot" }
  | { command: "act"; actions: BrowserActStep[] };

export type PageBrowserResult = Partial<BrowserSnapshotResult & BrowserActResult> & { ok: boolean };

/** Vendor-neutral status for a remote cloud coding agent. */
export type CloudAgentStatus = "running" | "finished" | "failed" | "cancelled";

export interface CloudAgentCapabilities {
  launch: boolean;
  reply: boolean;
  cancel: boolean;
  /** True when the adapter never leaves the process (tests / Playwright). */
  offline?: boolean;
}

export type CloudAgentImage = { data: string; mimeType: string } | { url: string };

export interface CloudAgentLaunchRequest {
  /** Repeated launches with this key must resolve to the same remote agent. */
  idempotencyKey: string;
  prompt: string;
  repository?: string;
  images?: CloudAgentImage[];
  openPr?: boolean;
  signal?: AbortSignal;
}

export interface CloudAgentHandle {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  /** Latest remote run id when the vendor exposes one (needed for cancel). */
  latestRunId?: string;
}

export interface CloudAgentSnapshot {
  id: string;
  url: string;
  title: string;
  status: CloudAgentStatus;
  branch?: string;
  prUrl?: string;
  latestRunId?: string;
}

export interface CloudAgentReplyRequest {
  prompt: string;
  images?: CloudAgentImage[];
  signal?: AbortSignal;
}

/** Provider-neutral subscription state. Vendor-specific states map onto these. */
export type BillingSubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "incomplete"
  | "canceled";

export interface BillingPrice {
  /** Minor currency units, e.g. cents. */
  amount: number;
  currency: string;
  interval: "day" | "week" | "month" | "year";
  intervalCount: number;
}

/** Full subscription state for one billing customer, re-fetched from the provider on every sync. */
export interface BillingSubscriptionSnapshot {
  subscriptionId: string;
  subscriptionItemId: string;
  priceId: string;
  status: BillingSubscriptionStatus;
  seats: number;
  trialEndsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
}

export interface BillingCheckoutRequest {
  customerId: string;
  seats: number;
  /** Omitted when the customer has already used its trial. */
  trialDays?: number;
  /** One-time charges billed with the first invoice, such as a setup fee per unit. */
  oneTime?: BillingOneTimeItem;
  successUrl: string;
  cancelUrl: string;
}

export interface BillingOneTimePrice {
  /** Minor currency units, e.g. cents. */
  amount: number;
  currency: string;
}

export interface BillingOneTimeItem {
  priceId: string;
  quantity: number;
}

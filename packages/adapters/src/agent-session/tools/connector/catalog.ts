import type { ExternalMeeting } from "@rakazo/contracts";
import type { JsonValue } from "@earendil-works/pi-agent-core";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorCall,
  ConnectorProvider,
  ConnectorTool,
  JobPublisher,
} from "@rakazo/adapter-kit";
import {
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  connectorToolRequiresApproval,
  exposedConnectorToolName,
  GMAIL_MCP_ENDPOINT,
  GOOGLE_CALENDAR_ENDPOINT,
  GOOGLE_CALENDAR_READ_TOOLS,
  internalMcpWriteEndpoint,
  platformToolGroup,
  toolRequiresExplicitApproval,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  approvedMailRecipients,
  candidateMailDispatchLock,
  googleEventWithMeetingLink,
  publishMailReplyCard,
} from "@rakazo/db";
import { deferApprovalVerification } from "../../../approval-verification.js";
import { calendarChangeInterval } from "../../../google-calendar-approval.js";
import { checkStageCalendarGuests } from "../../../stage-delivery.js";
import { calendarEvidenceHash } from "../../../calendar-approval.js";
import { collectLogIds } from "../../../composio-connector.js";
import { sanitizeConnectorError } from "../../../connector-safety.js";
import { GMAIL_SENT_RECEIPT } from "../../../gmail-reply-approval.js";
import { isOwnGmailSend } from "../../../gmail-send.js";
import { reviewedMaterialDrafts } from "../../../material-sharing.js";
import { oneAtATime } from "../../../one-at-a-time.js";
import { beginOwnMailboxDelivery, ownMailboxSendRecord } from "../../../own-mailbox-sends.js";
import { retryWhileOutOfCredits } from "../../../provider-credits.js";
import { isPeopleSearchEndpoint } from "../../../recruiting/candidates/profiles.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../../../recruiting/search/people-search-runs.js";
import { createMeetingLink, followMeetingLink, type ManagedEvent } from "../../../recruiting/scheduling/meeting-links.js";
import type { SendCardInput } from "../../../send-cards.js";
import {
  ApprovalSourceUnavailable,
  activationCardChanged,
  candidateMailCardRefusal,
  prepareSendCard,
  requireStandaloneCorrespondence,
  reviewInterviewCalendar,
} from "../../../send-cards.js";
import type { ReplySteps } from "../connector-reply.js";
import type {
  ActionToolDefinition,
  SendOutcome,
  SendToolDefinition,
  ToolCall,
  ToolCatalog,
  ToolDefinition,
  ToolEffect,
  ToolScope,
} from "../contract.js";
import type { Ledger } from "../effects.js";
import { effectKey, failureText, storedOutcome } from "../effects.js";
import { normalizeAgentToolNames, parametersFor } from "../parameters.js";
import { standingSendKind } from "../standing-send-approval.js";
import { gmailBatchDefinition } from "./gmail-batch.js";
import { instantlyReplyBatchDefinition } from "./instantly-reply-batch.js";
import { reviewRoleMaterialShare } from "./material-review.js";

// The connector family (plan step 5, workstream C): every `ConnectorTool` discovery returns (MCP,
// Gmail, Google Calendar, Composio, Pipedream, Instantly) becomes one definition through this one
// adapter, whose `run` or `dispatch` calls `connector.execute` with the effect key as its
// `executionId` (the provider's idempotency key). The effect class is a structured fact from the
// approval lists in core/action-approval.ts (P9); a write no list classifies is `send`.

export interface ConnectorCatalogDeps {
  artifacts?: ArtifactStore;
  jobs?: Pick<JobPublisher, "enqueue">;
  events?: Pick<import("@rakazo/db").ThreadEvents, "notify">;
  /** The privileged client: send cards and own-mailbox checks read the role, its campaigns, the account's sends and outreach stops. */
  prisma: PrismaClient;
  connector: ConnectorProvider;
  effects: Ledger;
  /** The adapter context of a call, built by the composition root from the call's scope. */
  context(
    scope: Omit<ToolScope, "roleId"> & { roleId?: string | null },
    call?: ToolCall,
  ): Promise<AdapterContext>;
  /** Secret values never shown in a failure message. */
  secrets?: readonly string[];
  /** Records a provider log id against the run (`effect.recorded`), as the executor did. */
  recordLog?(call: ToolCall, tool: string, logId: string): Promise<void>;
  /** A reply to an email: its card before the send, its receipt and card after (connector-reply.ts). */
  replies?: Pick<ReplySteps, "prepare" | "sent">;
  /** Before a read: the arguments it is called with, or a result that needs no call. */
  beforeRead?(
    call: ToolCall,
    tool: ConnectorTool,
    args: Record<string, unknown>,
  ): Promise<{ args: Record<string, unknown>; note?: string } | { result: JsonValue }>;
  /**
   * What a read returned, after it is stored: domain steps may replace the result the model
   * reads (a people search saved to Results as it returns, a candidate email's files).
   */
  afterRead?(
    call: ToolCall,
    read: {
      tool: ConnectorTool;
      endpoint: string | undefined;
      effectId: string;
      result: unknown;
      showMessageId?: string;
      /** What `beforeRead` noted (a lookup's countdown). */
      note?: string;
    },
  ): Promise<JsonValue>;
}

/**
 * A connector call's stored request: the bound form the executor wrote (`__rakazoCatalogTool`,
 * the route and the arguments), which every reader of stored calls takes (saved searches,
 * looked-up profiles, creation receipts: `listRunToolResults`, `recruiting-research.ts`).
 */
const CATALOG_MARKER = "__rakazoCatalogTool";
function storedRequest(tool: ConnectorTarget, args: Record<string, unknown>): JsonValue {
  const route = tool.route;
  if (!route?.resourceId) return args as JsonValue;
  return boundDirectApprovalRequest(
    {
      connectorId: route.connectorId,
      resourceId: route.resourceId,
      ...(route.resourceRevision !== undefined ? { resourceRevision: route.resourceRevision } : {}),
      toolName: route.toolName,
    },
    args,
    CATALOG_MARKER,
  ) as JsonValue;
}
function storedArgs(request: JsonValue): Record<string, unknown> {
  const bound = boundDirectApprovalDetails(request, CATALOG_MARKER);
  if (bound) return bound.args;
  return request && typeof request === "object" && !Array.isArray(request)
    ? (request as Record<string, unknown>)
    : {};
}

const officialEndpoint = (endpoint: string | null | undefined) => {
  const url = endpoint ? URL.parse(endpoint) : null;
  return url ? `${url.origin}${url.pathname.replace(/\/$/, "")}` : undefined;
};

/**
 * A connector tool's effect class. An internal write (draft campaigns, leads into a paused
 * campaign, Gmail drafts) counts only at its exact official endpoint; a one-time or declared
 * write, or a name the read list does not cover, is a send.
 */
/** The people search's own tools (P1, P2): the search agent finds and grades people; nothing is sent. */
const PEOPLE_SEARCH_TOOLS = new Set(["agent_run", "web_search_exa", "web_search_advanced_exa"]);

export function connectorToolEffect(tool: ConnectorTool, endpoint?: string | null): ToolEffect {
  const route = tool.route;
  // The executor ran these without a card (P17: finding people reaches nobody outside).
  if (
    route?.connectorId === "mcp" &&
    endpoint &&
    isPeopleSearchEndpoint(endpoint) &&
    PEOPLE_SEARCH_TOOLS.has(route.toolName)
  )
    return "read";
  const official = officialEndpoint(endpoint);
  const operation = route?.toolName ?? tool.name;
  if (
    route?.connectorId === "mcp" &&
    official === GOOGLE_CALENDAR_ENDPOINT &&
    GOOGLE_CALENDAR_READ_TOOLS.includes(operation) &&
    tool.readOnly !== false
  )
    return "read";
  if (route?.connectorId === "mcp" && official) {
    const internal = internalMcpWriteEndpoint(route.toolName);
    // Choosing a sending address is confirmed on its card (toolRequiresExplicitApproval).
    if (internal === official && route.toolName !== "native_instantly_ensure_sender")
      return "internal";
  }
  if (toolRequiresExplicitApproval(tool.name, route, undefined, endpoint ?? undefined))
    return "send";
  if (route?.toolName === "native_instantly_ensure_sender") return "send";
  return connectorToolRequiresApproval(tool.name, tool.readOnly) ||
    connectorToolRequiresApproval(operation, tool.readOnly)
    ? "send"
    : "read";
}

/** One connector call through the provider: its result, or `unknown` when it may have landed. */
/** The connector tool a call reaches: its name and route, as discovery gave them. */
export type ConnectorTarget = Pick<ConnectorTool, "name" | "route">;

async function execute(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTarget,
  args: Record<string, unknown>,
  call: ToolCall,
  executionId: string,
  extra: Partial<AdapterContext> = {},
  paidSearch = false,
): Promise<{ result: unknown } | { unknown: unknown }> {
  const connectorCall: ConnectorCall = {
    tool: tool.name,
    args,
    executionId,
    ...(tool.route ? { route: tool.route } : {}),
  };
  const context = { ...(await deps.context(call.scope, call)), ...extra, signal: call.signal };
  const once = async (): Promise<{ result: unknown } | { unknown: unknown }> => {
    let result: unknown = { error: `unknown tool ${tool.name}` };
    for await (const event of deps.connector.execute(connectorCall, context)) {
      if (event.type === "result") {
        result = event.data;
        for (const logId of collectLogIds(event.data))
          await deps.recordLog?.(call, tool.name, logId);
      }
      if (event.type === "error") {
        for (const logId of event.logIds ?? []) await deps.recordLog?.(call, tool.name, logId);
        if (event.outcome === "uncertain") return { unknown: { error: event.message } };
        result = { error: event.message };
      }
    }
    return { result };
  };
  // A drained balance that auto top-up refills soon is waited out with the same call, which the
  // provider refused without doing or charging anything (provider-credits.ts).
  if (paidSearch) return once();
  return retryWhileOutOfCredits(once, {
    failure: (outcome) => ("result" in outcome ? failureText(outcome.result) : undefined),
    signal: call.signal,
  });
}

function failure(deps: ConnectorCatalogDeps, error: unknown): Error {
  return new Error(sanitizeConnectorError(error, [...(deps.secrets ?? [])]));
}

export function readDefinition(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  exposedName: string,
  endpoint: string | undefined,
): ActionToolDefinition {
  return {
    ...base(tool, exposedName),
    effect: "read",
    async run(given, call) {
      const gmailOriginal =
        endpoint === GMAIL_MCP_ENDPOINT && tool.route?.toolName === "get_message";
      const { show, ...providerArgs } = given;
      const argsForRead = gmailOriginal ? providerArgs : given;
      const before = deps.beforeRead
        ? await deps.beforeRead(call, tool, argsForRead)
        : { args: argsForRead };
      if ("result" in before) return before.result;
      const { args, note } = before;
      // Stored like every connector call, so a read already done is never paid for again.
      const key = effectKey(call.invocationId);
      const claimed = await deps.effects.claim({
        scope: call.scope,
        runId: call.operationId,
        kind: tool.name,
        idempotencyKey: key,
        request: storedRequest(tool, args),
      });
      const after = (result: unknown) =>
        deps.afterRead
          ? deps.afterRead(call, {
              tool,
              endpoint,
              effectId: claimed.effectId,
              result,
              ...(gmailOriginal && show === true && typeof args.messageId === "string"
                ? { showMessageId: args.messageId } : {}),
              ...(note ? { note } : {}),
            })
          : (result as JsonValue);
      if (claimed.duplicate?.status === "completed") return after(claimed.duplicate.result);
      const paidSearch =
        endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT &&
        tool.route?.toolName === "agent_run" &&
        args.runId === undefined;
      if (paidSearch) {
        if (!(await deps.effects.begin(claimed.effectId, "intended"))) {
          const previous = await deps.prisma.externalEffect.findUnique({
            where: { id: claimed.effectId },
            select: { status: true, result: true },
          });
          if (previous?.status === "completed") return after(previous.result);
          const refused = previous?.status === "failed" ? failureText(previous.result) : undefined;
          if (refused !== undefined) throw failure(deps, refused);
          throw new Error(
            "The original search was already dispatched. Check its receipt before starting another.",
          );
        }
      }
      const fail = async (result: JsonValue) => {
        // A definitively unsubmitted retry retains its wake even if this tool call ended mid-backoff.
        if (
          paidSearch &&
          (await deps.prisma.$executeRaw`UPDATE external_effects SET status='failed',
          "updatedAt"=CURRENT_TIMESTAMP WHERE id=${claimed.effectId} AND status='executing'
          AND result ? 'retryableRecruitingDiscovery'`)
        )
          return;
        // Only a definitive provider refusal cleared the pending dispatch token. A transport
        // failure can follow a successful POST; preserve its snapshot for read-only recovery.
        if (
          paidSearch &&
          (await deps.prisma.$executeRaw`UPDATE external_effects SET status='uncertain',
          "updatedAt"=CURRENT_TIMESTAMP WHERE id=${claimed.effectId} AND status IN ('executing','uncertain')
          AND result ? 'pendingRecruitingSearch'`)
        )
          throw new Error(
            "Search dispatch is unconfirmed. Its original receipt must be reconciled before another attempt.",
          );
        await deps.effects.complete(claimed.effectId, "failed", result);
      };
      let result: unknown;
      try {
        const executed = await execute(deps, tool, args, call, key, {}, paidSearch);
        result = "result" in executed ? executed.result : executed.unknown;
      } catch (error) {
        await fail({ error: sanitizeConnectorError(error, [...(deps.secrets ?? [])]) });
        throw error;
      }
      const error = failureText(result);
      if (error !== undefined) {
        await fail(result as JsonValue);
        throw failure(deps, error);
      }
      await deps.effects.complete(claimed.effectId, "succeeded", result as JsonValue);
      return after(result);
    },
  };
}

function internalDefinition(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  exposedName: string,
): ActionToolDefinition {
  return {
    ...base(tool, exposedName),
    effect: "internal",
    run: (args, call) => runInternal(deps, tool, args, call),
  };
}

/** An internal write: recorded under the call's effect key, run once, its outcome stored. */
async function runInternal(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  args: Record<string, unknown>,
  call: ToolCall,
) {
  const key = effectKey(call.invocationId);
  const claimed = await deps.effects.claim({
    scope: call.scope,
    runId: call.operationId,
    kind: tool.name,
    idempotencyKey: key,
    request: storedRequest(tool, args),
  });
  if (claimed.duplicate) {
    const stored = storedOutcome(claimed.duplicate, tool.name);
    if ("result" in stored) return stored.result;
  }
  return (await dispatchOnce(deps, tool, args, call, claimed.effectId, key, "intended")).result;
}

function sendDefinition(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  exposedName: string,
  endpoint?: string,
): SendToolDefinition {
  // Choosing a sending address is confirmed on its card; setting one up or reading it is an
  // internal write (toolRequiresExplicitApproval: only `confirm` and `select`).
  const sender = tool.route?.toolName === "native_instantly_ensure_sender";
  return {
    ...base(tool, exposedName),
    effect: "send",
    ...(sender
      ? {
          confirms: (args: Record<string, unknown>) =>
            args.operation === "confirm" || args.operation === "select",
          run: (args: Record<string, unknown>, call: ToolCall) =>
            runInternal(deps, tool, args, call),
        }
      : {}),
    async prepareSend(args, call) {
      const standing = standingSendKind(tool.route);
      const reply = await deps.replies?.prepare(call, tool, args);
      if (reply) return standing && "card" in reply ? { ...reply, standing } : reply;
      // The sending tools' own cards (campaign, sending address, Gmail reply); any other send
      // shows its arguments.
      const prepared = await prepareSendCard({
        ...(await cardInput(deps, tool, args, call, effectKey(call.invocationId))),
        endpoint: officialEndpoint(endpoint),
      });
      // A calendar invitation's text is reviewed for the candidate's sharing limits before its
      // card; a change to an existing event goes to that event's guests.
      if (call.scope.roleId) {
        const guests = (prepared?.display as { calendar?: { originalEvent?: { attendees?: unknown } | null } } | undefined)
          ?.calendar?.originalEvent?.attendees;
        const reviewed = Array.isArray(args.attendees) || !Array.isArray(guests) ? args : { ...args, attendees: guests };
        const refusal = await reviewRoleMaterialShare(deps, call, reviewedMaterialDrafts(null, [], reviewed), "prepare");
        if (refusal) throw new Error(refusal);
      }
      return {
        request:
          sender || prepared?.display?.calendar
            ? storedRequest(tool, prepared?.request ?? args)
            : ((prepared?.request ?? args) as JsonValue),
        card: { title: "", recipients: [], content: "" },
        ...(prepared?.display ? { display: prepared.display } : {}),
        ...(prepared?.evidence ? { evidence: prepared.evidence as JsonValue } : {}),
        ...(standing ? { standing } : {}),
      };
    },
    async dispatch(request, call, effectId) {
      const args = storedArgs(request);
      // The recruiter confirmed the exact emails and people the card showed (P17); a send
      // already taken reads its stored outcome below instead.
      const sender =
        tool.route?.toolName === "native_instantly_ensure_sender" &&
        (args.operation === "confirm" || args.operation === "select")
          ? { senderConfirmationEffectId: effectId }
          : {};
      // A reply's card state is saved on its effect; read it before the send replaces it.
      const shown = deps.replies
        ? (await deps.prisma.externalEffect.findUnique({ where: { id: effectId } }))?.result
        : undefined;
      const sent = await createConnectorSend(deps)(call, { tool, args }, effectId, sender);
      return deps.replies ? deps.replies.sent(call, tool, effectId, shown, sent) : sent;
    },
  };
}

async function cardInput(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTarget,
  args: Record<string, unknown>,
  call: ToolCall,
  executionId: string,
): Promise<SendCardInput> {
  return {
    prisma: deps.prisma,
    connector: deps.connector,
    context: { ...(await deps.context(call.scope, call)), signal: call.signal },
    route: tool.route,
    args,
    threadId: call.scope.threadId,
    roleId: call.scope.roleId,
    executionId,
  };
}

/**
 * Sends one confirmed request through a connector tool, once, under its effect. The one connector
 * send: the connector tools' own `dispatch` and the recruiting send tools' `dispatch` (workstream
 * B: booking, reply, CRM import) both call it, so the provider loop exists once. `extra` carries
 * trusted context bindings such as `schedulingConfirmationEffectId`, never provider arguments.
 */
export type ConnectorSend = (
  call: ToolCall,
  target: {
    tool: ConnectorTarget;
    args: Record<string, unknown>;
    ownGmail?: boolean;
    schedulingCandidate?: string;
    externalMeeting?: ExternalMeeting;
  },
  effectId: string,
  extra?: Partial<AdapterContext>,
  /** `begun`: a domain service already moved the effect to `executing` in its own transaction. */
  options?: { begun?: true },
) => Promise<SendOutcome>;

export function createConnectorSend(deps: ConnectorCatalogDeps): ConnectorSend {
  return async (
    call,
    { tool, args, ownGmail, schedulingCandidate, externalMeeting },
    effectId,
    extra = {},
    options = {},
  ) => {
    const effect = await deps.prisma.externalEffect.findUniqueOrThrow({
      where: { id: effectId },
      select: { idempotencyKey: true, spaceId: true, status: true, result: true, createdAt: true },
    });
    const binding = call.approvalVerification;
    if (
      binding &&
      (binding.effectId !== effectId ||
        binding.roleId !== call.scope.roleId ||
        binding.route.connectorId !== tool.route?.connectorId ||
        binding.route.resourceId !== tool.route?.resourceId ||
        binding.route.resourceRevision !== tool.route?.resourceRevision ||
        binding.route.toolName !== tool.route?.toolName)
    )
      throw new Error(
        "The role or connection on the original approval changed. Nothing was dispatched.",
      );
    if (effect.spaceId !== call.scope.spaceId)
      throw new Error("This send does not belong to this space.");
    // A row the caller did not actually take reads its stored outcome instead of sending.
    const from = options.begun && effect.status === "executing" ? "begun" : "approved";
    if (from !== "begun" && effect.status !== "approved")
      return dispatchOnce(deps, tool, args, call, effectId, effect.idempotencyKey, from, extra, undefined, ownGmail);
    return dispatchOnce(deps, tool, args, call, effectId, effect.idempotencyKey, from, extra, {
      result: effect.result,
      createdAt: effect.createdAt,
      externalMeeting,
      ownGmail,
      recipients: schedulingCandidate
        ? [schedulingCandidate]
        : approvedMailRecipients(ownGmail ? { gmailSend: true } : effect.result, args),
    });
  };
}

/**
 * Runs a write once under its effect: `begin` takes it (so a second caller reads the stored
 * outcome instead of sending again), the provider is called with the effect key, and the outcome
 * is stored. A provider that may have acted is `unknown` and is never repeated (#1946).
 */
async function dispatchOnce(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTarget,
  args: Record<string, unknown>,
  call: ToolCall,
  effectId: string,
  key: string,
  from: "approved" | "intended" | "begun",
  extra: Partial<AdapterContext> = {},
  approval?: { result: unknown; createdAt: Date; recipients: string[]; ownGmail?: boolean; externalMeeting?: ExternalMeeting },
  gmailRecovery = false,
): Promise<SendOutcome> {
  const begin = async () =>
    from === "begun" ||
    (approval?.ownGmail
      ? await beginOwnMailboxDelivery(deps.prisma, call.scope, effectId, from)
      : await deps.effects.begin(effectId, from));
  // The video link of the event an approved move or cancel changes, read behind its card.
  let originalMeeting: ManagedEvent | undefined;
  let meetingContext: AdapterContext | undefined;
  const externalMeeting = approval?.externalMeeting;
  let bookedMeetingLink: string | undefined;
  const dispatch = async (): Promise<{ result: unknown } | { unknown: unknown } | { previous: true }> => {
    let refusal: string | undefined;
    if (approval) {
      try {
        if (tool.route?.toolName === "create_event" && !call.scope.roleId &&
            Array.isArray((approval.result as { standaloneCalendarGuests?: unknown } | null)?.standaloneCalendarGuests)) {
          await requireStandaloneCorrespondence(deps.prisma, call.scope, call.scope.threadId, approval.recipients);
        }
        const drafts = reviewedMaterialDrafts(approval.result, approval.recipients, args);
        refusal =
          (call.scope.roleId
            ? await reviewRoleMaterialShare(deps, call, drafts, "dispatch")
            : undefined) ??
          (await candidateMailCardRefusal(
            deps.prisma,
            call.scope,
            approval.recipients,
            approval.createdAt,
            approval.result,
          )) ??
          (tool.route?.toolName === "native_instantly_activate_campaign"
            ? await activationCardChanged(
                await cardInput(deps, tool, args, call, effectKey(call.invocationId)),
                approval.result,
              )
            : undefined);
        const original = (approval.result as { calendarOriginalHash?: string } | null)?.calendarOriginalHash;
        if (!refusal && original && tool.route) {
          const input = await cardInput(deps, tool, args, call, key);
          const calendar = await reviewInterviewCalendar({ ...input, route: tool.route });
          meetingContext = input.context;
          if (calendarEvidenceHash(calendar.originalEvent ?? null) !== original)
            refusal = "The calendar event changed after this card was reviewed; nothing was changed.";
          const event = calendar.originalEvent as ManagedEvent | null;
          if (event?.managedMeeting) originalMeeting = event;
        }
      } catch (cause) {
        if (cause instanceof ApprovalSourceUnavailable) throw cause;
        refusal = failure(deps, cause).message;
      }
    }
    call.signal.throwIfAborted();
    if (call.approvalVerification && Date.now() >= call.approvalVerification.deadline)
      refusal = "The approval verification expired before dispatch. Nothing was sent.";
    if (!(await begin())) return { previous: true };
    if (refusal) return { result: { error: refusal } };
    // Create the room only inside the claimed effect, after all rechecks. A competing
    // dispatch reads this effect's receipt and can create neither a room nor an invitation.
    let calendarArgs = args;
    if (externalMeeting) {
      try {
        await checkStageCalendarGuests("create_event", args, async () => ({}));
      } catch (cause) {
        return { result: { error: failure(deps, cause).message, sent: false } };
      }
      try {
        meetingContext = { ...await deps.context(call.scope, call), signal: call.signal };
        bookedMeetingLink = await createMeetingLink(
          deps, meetingContext,
          externalMeeting, args, effectId + ":meeting",
        );
        calendarArgs = googleEventWithMeetingLink(args, bookedMeetingLink);
      } catch (cause) {
        const providerAnswer = failure(deps, cause).message;
        return { result: {
          error: providerAnswer + " (MEETING_LINK_UNAVAILABLE; nothing was sent)",
          meetingLinkUnavailable: true, sent: false, providerAnswer,
        } };
      }
    }
    try {
      return await execute(deps, tool, calendarArgs, call, key, extra);
    } catch (error) {
      return { unknown: { error } };
    }
  };
  const attempt = () =>
    approval?.recipients.length
      ? oneAtATime(deps.prisma, candidateMailDispatchLock(call.scope), dispatch)
      : dispatch();
  let executed: Awaited<ReturnType<typeof attempt>>;
  try {
    executed = await attempt();
  } catch (cause) {
    if (!(cause instanceof ApprovalSourceUnavailable) || from !== "approved" || !tool.route)
      throw cause;
    if (call.approvalVerification)
      return {
        status: "queued",
        result: { approved: true, dispatched: false, verificationPending: true, effectId },
      };
    return deferApprovalVerification(deps, call.scope, effectId, tool.route, call.operationId);
  }
  if ("previous" in executed) {
    // Another call took this effect: its stored outcome is this call's, and nothing is resent.
    const current = await deps.effects.outcome(effectId, tool.name);
    if (current.status === "uncertain" && tool.route?.toolName === "send_message" &&
        tool.route.connectorId === "mcp" && (approval?.ownGmail || gmailRecovery)) {
      const verifier = { ...tool, route: { ...tool.route, toolName: GMAIL_SENT_RECEIPT } };
      const receipt = await execute(deps, verifier, args, call, key).catch(() => undefined);
      if (receipt && "result" in receipt && ownMailboxSendRecord(receipt.result)?.messageId) {
        await deps.effects.complete(effectId, "succeeded", receipt.result as JsonValue);
        return { status: "sent", result: receipt.result as JsonValue };
      }
    }
    if (current.status === "uncertain") return { status: "unknown", result: current.result };
    const stored = storedOutcome(current, tool.name);
    if ("result" in stored) return { status: "sent", result: stored.result };
    throw new Error(`The ${tool.name} send is ${current.status}; it was not dispatched again.`);
  }
  if ("unknown" in executed) {
    const cause = (executed.unknown as { error?: unknown }).error;
    const result = {
      error: `The ${tool.name} outcome is unknown (${sanitizeConnectorError(cause, [...(deps.secrets ?? [])])}); it may have landed, and it is not sent again.`,
      uncertain: true,
      ...(bookedMeetingLink && externalMeeting && { bookedMeetingLink, externalMeeting }),
    };
    await deps.effects.complete(effectId, "unknown", result);
    return { status: "unknown", result };
  }
  const error = failureText(executed.result);
  // Only a definitive refusal leaves a disposable room. An uncertain calendar write may
  // have delivered the invitation, so its room is retained for later readback.
  const meeting = error !== undefined && bookedMeetingLink && externalMeeting
    ? { meetingLink: bookedMeetingLink, managedMeeting: externalMeeting } : originalMeeting;
  const changedTime = args.startTime !== undefined || args.endTime !== undefined;
  const followed = meeting && meetingContext && (error === undefined || bookedMeetingLink)
    ? await followMeetingLink(
        deps, meetingContext,
        {
          toolName: error !== undefined ? "delete_event" : tool.route!.toolName,
          link: meeting.meetingLink, source: meeting.managedMeeting,
          ...(changedTime && {
            ...calendarChangeInterval(args, meeting),
            timeZone: args.timeZone ?? meeting.timeZone,
          }),
        },
      )
    : undefined;
  const content = (executed.result as { content?: unknown } | null)?.content;
  const result = (followed || bookedMeetingLink
    ? {
        ...(executed.result && typeof executed.result === "object" ? executed.result : { result: executed.result }),
        ...(bookedMeetingLink && externalMeeting && { bookedMeetingLink, externalMeeting }),
        ...(followed && {
          meetingLinkFollowUp: followed,
          // Native tool consumers see content. Keep the original calendar receipt parseable.
          ...(Array.isArray(content) && { content: [
            ...content, { type: "text", text: "Meeting link outcome\n" + JSON.stringify(followed) },
          ] }),
        }),
      }
    : executed.result) as JsonValue;
  if (error !== undefined) {
    await deps.effects.complete(effectId, "failed", result);
    if (
      approval?.result &&
      typeof approval.result === "object" &&
      "mailReplyApproval" in approval.result
    ) {
      await publishMailReplyCard(deps.prisma, call.scope, effectId).catch(() => undefined);
    }
    throw failure(deps, followed ? error + "\nMeeting link outcome\n" + JSON.stringify(followed) : error);
  }
  await deps.effects.complete(effectId, "succeeded", result);
  return { status: "sent", result };
}

function base(tool: ConnectorTool, exposedName: string) {
  return {
    name: tool.name,
    ...(exposedName !== tool.name ? { exposedName } : {}),
    description: tool.description,
    parameters: parametersFor(tool),
    family: "connector" as const,
    ...(tool.deferred ? { deferred: true } : {}),
  };
}

/** The definitions of a session's connector tools, in discovery order. */
export function connectorDefinitions(
  deps: ConnectorCatalogDeps,
  tools: readonly ConnectorTool[],
  endpoints: ReadonlyMap<string, string>,
): ToolDefinition[] {
  const endpointOf = (tool: ConnectorTool) =>
    tool.route?.resourceId ? endpoints.get(tool.route.resourceId) : undefined;
  // A platform service's tools carry neutral names for the model (plan step 14f); the stored
  // name stays the definition's `name`.
  const names = normalizeAgentToolNames(
    tools.map((tool) => ({ ...tool, name: exposedConnectorToolName(tool.name, endpointOf(tool)) })),
  );
  return tools.map((tool, index) => {
    const exposed = names[index]!;
    const endpoint = endpointOf(tool);
    const effect = connectorToolEffect(tool, endpoint);
    const group = platformToolGroup(endpoint);
    const named = (definition: ToolDefinition): ToolDefinition =>
      group ? { ...definition, exposedGroup: group } : definition;
    if (effect === "send" && isOwnGmailSend(tool, endpoint))
      return named(
        gmailBatchDefinition(
          deps,
          tool,
          exposed,
          (call, args, effectId, key, createdAt) =>
            dispatchOnce(
              deps,
              tool,
              args,
              call,
              effectId,
              key,
              "intended",
              {},
              {
                result: null,
                createdAt,
                ownGmail: true,
                recipients: approvedMailRecipients({ gmailSend: true }, args),
              },
            ),
          (call, args, effectId) =>
            createConnectorSend(deps)(call, { tool, args, ownGmail: true }, effectId),
        ),
      );
    if (
      effect === "send" &&
      tool.route?.connectorId === "mcp" &&
      tool.route.toolName === "native_instantly_reply_to_email"
    )
      return named(
        instantlyReplyBatchDefinition(
          deps,
          tool,
          sendDefinition(deps, tool, exposed, endpoint),
          (call, request, effectId, key, approval) =>
            dispatchOnce(deps, tool, storedArgs(request), call, effectId, key, "intended", {}, approval),
        ),
      );
    if (effect === "send") return named(sendDefinition(deps, tool, exposed, endpoint));
    if (effect === "internal") return named(internalDefinition(deps, tool, exposed));
    return named(readDefinition(deps, tool, exposed, endpoint));
  });
}

export function connectorCatalog(deps: ConnectorCatalogDeps): ToolCatalog {
  return {
    family: "connector",
    async load(scope, tools) {
      // Assignment and definitions share one account-scoped discovery. Each actual call still reads its own live context.
      const resourceIds = [
        ...new Set(
          tools.flatMap((tool) =>
            tool.route?.connectorId === "mcp" && tool.route.resourceId
              ? [tool.route.resourceId]
              : [],
          ),
        ),
      ];
      const servers = resourceIds.length
        ? await deps.prisma.mcpServer.findMany({
            where: { id: { in: resourceIds }, spaceId: scope.spaceId, userId: scope.userId },
            select: { id: true, endpoint: true },
          })
        : [];
      const endpoints = new Map(
        servers.flatMap((server) => (server.endpoint ? [[server.id, server.endpoint]] : [])),
      );
      return connectorDefinitions(deps, tools, endpoints);
    },
  };
}

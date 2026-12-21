import { createHash, randomUUID } from "node:crypto";
import { SdkHttpError } from "@modelcontextprotocol/client";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorRoute,
  ConnectorTool,
  JobPublisher,
  SecretStore,
} from "@rakazo/adapter-kit";
import { recruitingInterviewsRefreshJob, SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { RecruitingCrmTarget } from "@rakazo/contracts";
import {
  isLocalMcpHost,
  RecruitingCrmPresenceReadSchema,
  RecruitingCrmRoleCampaignsReadSchema,
  RecruitingCrmRoleMailReadSchema,
  RecruitingSequenceOutputSchema,
} from "@rakazo/contracts";
import {
  AUTOMATIC_REPLY_HEADERS,
  abortableDelay,
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  GMAIL_DRAFT_TOOLS,
  GMAIL_SEND_TOOLS,
  GOOGLE_CALENDAR_ENDPOINT,
  GOOGLE_CALENDAR_SCHEDULING_TOOLS,
  classifyEmailLookupError,
  emailLookupNotices,
  platformToolGroup,
  recruitingBotKey,
} from "@rakazo/core";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { McpServer, PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { IsolationError } from "@rakazo/db"
import { bindRecruitingSchedulingOperation, googleEventMatches, loadVerifiedRecruitingSchedulingPlan } from "@rakazo/domain/interviews"
import { getRecruitingWorkspaceCrmTarget, recruitingGlobalGroupId } from "@rakazo/domain/roles"
import { RecruitingDiscoveryDeferred, RecruitingSearchProviderRefusal, releaseRefusedRecruitingSearch } from "@rakazo/domain/search"
import { rememberRecruitingSequenceObservation } from "@rakazo/domain/outreach";
import { getLogger, noteProviderCall } from "@rakazo/logging";
import addressparser from "nodemailer/lib/addressparser";
import { z } from "zod";
import { appendToolCompletionAudit } from "@rakazo/agent/runtime/run-projection";
import { calendarEvidenceHash } from "./calendar-approval.js";
import { matchingCandidateMailRoles, roleMayReadCandidateMail } from "./candidate-mail-arrival.js";
import { readBoundedText } from "./connector-http.js";
import {
  describeArgumentError,
  providerRefusesConnection,
  providerSignedOut,
  redactConnectorPayload,
  sanitizeConnectorError,
  scopeRefusal,
} from "./connector-safety.js";
import { NATIVE_CRM_WRITES } from "./crm-write-operations.js";
import { withFileLink } from "./file-link.js";
import { withProposedTimes } from "./recruiting/scheduling/calendar-holds.js";
import { checkStageCalendarGuests, requireStageConnectorRead, stageDeliveryRestricted } from "./stage-delivery.js";

export { PATH_REFUSAL_NOTE, scopeRefusal } from "./connector-safety.js";

import {
  GMAIL_MAILBOX_PROFILE,
  GMAIL_THREAD_SIGNALS,
  GmailAnswerError,
  gmailSignalHeaders,
} from "./gmail-message.js";
import { GMAIL_RECEIVED_FILES, readRoleGmailFiles } from "./gmail-received-files.js";
import {
  GMAIL_REPLY_HEADERS,
  GMAIL_SENDER,
  GMAIL_SENT_RECEIPT,
} from "./gmail-reply-approval.js";
import { accountGmailOriginal, accountGmailOriginalTools, gmailReadScope, gmailRoleScope, readableGmailIds, requireGmailMailId } from "./gmail-role-mail.js";
import { GmailSendInput, sendGmail } from "./gmail-send.js";
import { gmailRouteNote, withGmailOutreachRoute } from "./own-mailbox-sends.js";
import { googleCalendarToolResult, readCalendarResult } from "./google-calendar-approval.js";
import { recruiterTimeZone } from "./recruiter-language.js";
import {
  InstantlyRestError,
  instantlyRest,
  isNativeInstantlyWrite,
  MailReplySendingError,
  nativeInstantlyWrites,
  ownedInstantly,
  roleCampaignIds,
  runInstantlyWrite,
  SERVICE_ONLY_INSTANTLY_WRITES,
} from "./instantly-native-writes.js";
import { requireTestEmailScope, TestEmailDispatchError } from "./instantly-test-email.js";
import type { InstantlyEmail } from "./instantly-reply.js";
import {
  accountOwnsEmail,
  keepOwnCampaignEmails,
  readInstantlyEmail,
  readInstantlyEmailPage,
  receivedInstantlyAnchor,
  sameInstantlyAddresses,
} from "./instantly-reply.js";
import { ownMailboxSendingAllowed, SenderSetupPending, SendingMailboxError } from "./instantly-senders.js";
import {
  DIRECT_TOOL_LIMIT,
  deferTools,
  relatedTools,
  resolveRoutedCall,
} from "./lazy-tool-catalog.js";
import { reconcileInstantlyReplyWebhooks } from "./mail-push.js";
import type { McpOAuthBroker, OAuthMaterial } from "./mcp-oauth.js";
import { oauthMaterialSecrets } from "./mcp-oauth.js";
import { McpNotConnectedError, type McpRuntimeAuth, McpSession } from "./mcp-transport.js";
import { addressTypedInConversation } from "./named-address.js";
import { armOutreachSync } from "./outreach-people-sync.js";
import {
  FULLENRICH_MCP,
  INSTANTLY_MCP,
  deploymentContactKeys,
  platformMcpCredential,
  sharedInstantlyAccount,
  unconnectedOutreachMail,
} from "./platform-mcp-credential.js";
import { ProviderLimitPause, ProviderSpacing, providerLimitMessage } from "./provider-limit.js";
import { FindEmailsInput, findEmails, parseFindEmailsInput } from "./recruiting/candidates/contact-lookup.js";
import { withinMonthlyLookups } from "./recruiting/candidates/contact-allowance.js";
import type { EmailOwnerJudge } from "./recruiting/candidates/email-owner.js";
import {
  callPeopleSearchRun,
  hasPeopleSearchRunKey,
  PeopleSearchConnectError,
  PeopleSearchReadDeferred,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
} from "@rakazo/providers/exa";
import { credentialDigest } from "./secrets/credential-digest.js";

export {
  hasPlatformMcpCredential,
  sharedInstantlyAccount,
  unconnectedOutreachMail,
} from "./platform-mcp-credential.js";

import {
  peopleSearchRunFailure,
  platformToolFailure,
  providerAnswer,
  remotePlatformToolDescription,
  platformInputSchema,
} from "./platform-tool-text.js";
import { poolMailboxesSince, receivingMailboxes } from "./receiving-mailboxes.js";
import type { ExaRunBinding } from "./recruiting/search/exa-evidence.js";
import {
  lookedUpContacts,
  prepareAgentRun,
  profileLookupArgs,
  recordAgentRunCost,
  requireRoleForPeopleSearch,
  searchSchemaForAgent,
} from "./recruiting/search/research.js";
import {
  assertSchedulingCall,
  SchedulingApprovalEvidenceSchema,
  schedulingPlanHash,
} from "./recruiting-scheduling.js";
import { unresolvedContactEmailError } from "./recruiting-tools.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import {
  readInstantlyEmailsRest,
  readInstantlyEmailsWithFallback,
} from "./instantly-email-reads.js";
import { createSafeRemoteFetch } from "./remote-mcp.js";
import { withOpenQuestions } from "./reply-open-questions.js";
import { writeOutcomeUnknown } from "./send-outcome.js";
import { armSendingMailboxWait } from "./sending-mailbox-wait.js";
import { actorMayUsePrivateEndpoint } from "./web/private-endpoint.js";

const GMAIL_MCP = "https://gmailmcp.googleapis.com/mcp/v1";
/** Model-facing: a call refused because the recruiter has not connected this account. */
export function signedOutMessage(service: string): string {
  return `${service} is not connected for this recruiter, so this call did nothing: nothing was sent, saved or read. Anything already shown in the conversation, such as a drafted email, is still there.`;
}
const MAIL_ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const THREAD_HISTORY = "native_instantly_get_thread_history";
const CONTACT_EMAILS = "native_instantly_search_contact_emails";
const MAILBOX_EMAILS = "native_instantly_list_mailbox_emails";
const ThreadHistoryInput = z.strictObject({
  anchor_id: z.uuid(),
  campaign_id: z
    .uuid()
    .optional()
    .describe(
      "Exact campaign of the current recruiting role; required when the role has multiple campaigns.",
    ),
  limit: z.number().int().min(1).max(100).default(100),
  starting_after: z
    .string()
    .max(1600)
    .refine((value) => value.trim().length > 0)
    .optional(),
});
const ContactEmailsInput = ThreadHistoryInput.omit({ anchor_id: true }).extend({
  email: z
    .email()
    .max(254)
    .describe(
      "The person's STORED address from recruiting_candidates resolve. Never a guessed address or your own sending mailbox.",
    ),
  name: z
    .string()
    .max(240)
    .optional()
    .describe("The resolved person's name, checked against the stored address."),
  eaccount: z
    .email()
    .max(254)
    .optional()
    .describe(
      "Your connected sending mailbox that sent or received the mail (e.g. the address the contact wrote to). Never the contact.",
    ),
});
const CreatedAt = z.iso.datetime({ offset: true }).optional();
const MailboxEmailsInput = ThreadHistoryInput.omit({ anchor_id: true }).extend({
  eaccount: z
    .email()
    .max(254)
    .optional()
    .describe(
      "Your connected sending mailbox to list. Never a contact address. Optional when you have one mailbox.",
    ),
  search: z
    .string()
    .max(500)
    .refine((value) => value.trim().length > 0)
    .optional()
    .describe("Provider-side text search, e.g. part of a subject."),
  min_timestamp_created: CreatedAt.describe("ISO datetime; only mail created at or after it."),
  max_timestamp_created: CreatedAt.describe("ISO datetime; only mail created at or before it."),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Exact active-workspace scope. Missing or conflicting arguments never broaden a query. */
export async function agentCrmCandidatesArgs(
  args: Record<string, unknown>,
  bindings: RecruitingCrmTarget[] = [],
) {
  if (bindings.length !== 1)
    throw new IsolationError(
      "CRM candidates are read one role at a time, in that role's conversation; across roles use recruiting_candidates, and for one role delegate_work",
    );
  const target = bindings[0]!;
  if (
    (args.p_org !== undefined && args.p_org !== target.organizationId) ||
    (args.p_client !== undefined && args.p_client !== target.clientLabel) ||
    (args.p_role !== undefined &&
      args.p_role !== target.roleLabel &&
      args.p_role !== target.crmRoleId)
  )
    throw new IsolationError("CRM query does not match the current role workspace");
  return {
    p_not_reviewed: false,
    ...args,
    p_org: target.organizationId,
    p_client: target.clientLabel,
    p_role: target.roleLabel,
  };
}

/** Candidate mail/context tools lack a role parameter: prove exact current-role membership first. */
export async function agentCrmScopedArgs(
  tool: string,
  args: Record<string, unknown>,
  target: RecruitingCrmTarget,
  readMembership: (args: {
    p_org: string;
    p_role: string;
    p_view: "presence";
    p_candidate_ids: string[];
  }) => Promise<unknown>,
): Promise<Record<string, unknown>> {
  if (tool === "list_crm_candidate_correspondence")
    throw new IsolationError(
      "Use list_crm_role_correspondence with p_candidate for this candidate's current-role email; the candidate-only tool cannot isolate role campaigns",
    );
  if (tool === "list_crm_candidates" && args.p_view !== "presence")
    return agentCrmCandidatesArgs(args, [target]);
  if (args.p_org !== undefined && args.p_org !== target.organizationId)
    throw new IsolationError("CRM organization does not match the current role workspace");
  if (args.p_role !== undefined && args.p_role !== target.crmRoleId)
    throw new IsolationError("CRM role does not match the current role workspace");
  if (args.p_client !== undefined && args.p_client !== target.crmClientId)
    throw new IsolationError("CRM client does not match the current role workspace");
  const next = { ...args, p_org: target.organizationId };
  if (tool === "list_crm_candidates" && args.p_view === "presence") {
    if (
      !Array.isArray(args.p_candidate_ids) ||
      !args.p_candidate_ids.length ||
      args.p_candidate_ids.length > 50 ||
      args.p_candidate_ids.some((id) => typeof id !== "string" || !UUID.test(id))
    )
      throw new IsolationError();
    return { ...next, p_role: target.crmRoleId };
  }
  if (["get_crm_role", "list_crm_role_correspondence", "crm_import_candidate"].includes(tool)) {
    if (
      tool === "list_crm_role_correspondence" &&
      args.p_candidate !== undefined &&
      (typeof args.p_candidate !== "string" || !UUID.test(args.p_candidate))
    )
      throw new IsolationError();
    return { ...next, p_role: target.crmRoleId };
  }
  if (typeof args.p_candidate !== "string" || !UUID.test(args.p_candidate))
    throw new IsolationError(
      "Select a candidate in the current CRM role workspace before this operation",
    );
  if (args.p_cursor !== undefined) {
    const cursor = args.p_cursor as Record<string, unknown> | null;
    if (
      !cursor ||
      cursor.p_org !== target.organizationId ||
      cursor.p_candidate !== args.p_candidate
    )
      throw new IsolationError("CRM cursor does not match the current candidate");
  }
  const result = await readMembership({
    p_org: target.organizationId,
    p_role: target.crmRoleId,
    p_view: "presence",
    p_candidate_ids: [args.p_candidate],
  });
  const proof = (result as { isError?: boolean })?.isError
    ? null
    : RecruitingCrmPresenceReadSchema.safeParse(mcpObject(result)?.data);
  if (
    !proof?.success ||
    proof.data.candidate_ids.length !== 1 ||
    proof.data.candidate_ids[0] !== args.p_candidate ||
    proof.data.role_candidate_ids?.length !== 1 ||
    proof.data.role_candidate_ids[0] !== args.p_candidate
  )
    throw new IsolationError("Candidate is not a verified member of the current CRM role");
  return next;
}

/** No campaign was named among several: the one refusal the agent can fix itself. */
class CampaignChoiceError extends IsolationError {}

export function scopedInstantlyCampaign(
  args: Record<string, unknown>,
  campaigns: readonly string[],
): string {
  const selected = args.campaign_id ?? (campaigns.length === 1 ? campaigns[0] : undefined);
  if (selected === undefined && campaigns.length > 1)
    throw new CampaignChoiceError(
      `Select an exact campaign of the current recruiting role before reading its email: pass campaign_id, one of ${campaigns.join(", ")}`,
    );
  if (typeof selected !== "string" || !campaigns.includes(selected))
    throw new CampaignChoiceError(
      "Select an exact campaign of the current recruiting role before reading its email",
    );
  return selected;
}

const EMAIL_PAGE_BOUND = 4_000_000; // 100 full bodies can pass 1 MB
/** Instantly's short error code only (never the body): a bare token from `error`/`code`. */
function instantlyErrorCode(text: string) {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const code = [body.code, body.error].find(
      (value) => typeof value === "string" && /^[\w.-]{1,64}$/.test(value),
    );
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** No campaign is assigned to this scope in the outreach service. */
export class NoOutreachCampaignError extends IsolationError {
  constructor(readonly scope: "account" | "role" = "account") {
    super(`This ${scope} has no outreach campaign yet`);
  }
}
export const noEmailHistoryYet = (scope: "account" | "role" = "account") =>
  `No outreach campaign exists for this ${scope}. This lookup covers only campaign mail. Check the connected Gmail thread or recruiting_candidates mail_history for the role before reporting correspondence.`;
export const NO_EMAIL_HISTORY_YET = noEmailHistoryYet();
const nativeInstantlyReads = [
  {
    name: "get_thread_history",
    toolName: THREAD_HISTORY,
    inputSchema: z.toJSONSchema(ThreadHistoryInput, { io: "input" }),
    description:
      "Reads one exact thread page from a fresh anchor email. Returns the raw native anchor, raw REST page, exact query and honest page/body coverage. Continue only with the returned cursor; an exhausted page does not by itself prove an entire thread was read. No computer or credentials are needed in arguments. Replies still use the assigned official MCP tool.",
  },
  {
    name: "search_contact_emails",
    toolName: CONTACT_EMAILS,
    inputSchema: z.toJSONSchema(ContactEmailsInput, { io: "input" }),
    description:
      "Reads campaign mail only. For Gmail or mixed correspondence, use recruiting_candidates mail_history in the role. Looks up one bounded page of emails sent to or received from an exact contact email, optionally within one of your connected sending mailboxes (eaccount), whichever side sent the mail. Uses the official lead filter and verifies each returned contact address. Returns the raw REST page, exact query, provider email IDs and honest page/body coverage; continue with the returned cursor and the same email/account. An exhausted page is not a full-thread receipt; use get_email and get_thread_history for the selected provider email before replying. No computer or credentials are needed in arguments. Does not send email.",
  },
  {
    name: "list_mailbox_emails",
    toolName: MAILBOX_EMAILS,
    inputSchema: z.toJSONSchema(MailboxEmailsInput, { io: "input" }),
    description:
      "Lists one bounded page (newest first) of all mail in one of your connected sending mailboxes (eaccount), sent and received, inside or outside campaigns, optionally narrowed by provider-side text search (e.g. subject) and an ISO created-time window. Use when you do not know the contact address; otherwise prefer search_contact_emails. Verifies each returned mailbox and created time. Returns the raw REST page, exact query and honest page/body coverage; continue with the returned cursor and the same filters. No computer or credentials are needed in arguments. Does not send email.",
  },
];

type SessionEntry = {
  session: McpSession;
  revision: number;
  material: OAuthMaterial;
  digest?: string;
  ref?: string;
  recordId?: string;
  invalidated?: boolean;
  changeVersion?: number;
};
type PendingSession = {
  revision: number;
  promise: Promise<McpSession>;
  invalidated?: boolean;
  changeVersion?: number;
  ref?: string;
};

/**
 * Local mail tools for an assigned official mail server. They call the REST API with the same
 * connection, so they stay available when the remote server cannot list its own tools.
 */
function localInstantlyTools(
  assignment: {
    serverId: string;
    allowAllTools: boolean;
    allowedTools: unknown;
    server: McpServer;
  },
  listed: readonly { name: string }[],
): ConnectorTool[] {
  if (
    assignment.server.transport !== "streamable_http" ||
    assignment.server.endpoint !== INSTANTLY_MCP ||
    !["get_email", "list_emails"].every(
      (name) =>
        assignment.allowAllTools ||
        (Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes(name)),
    )
  )
    return [];
  const route = (toolName: string) => ({
    connectorId: "mcp",
    resourceId: assignment.serverId,
    resourceRevision: assignment.server.revision,
    toolName,
    catalogGroup: assignment.server.slug,
  });
  const tools: ConnectorTool[] = [];
  for (const local of nativeInstantlyReads) {
    if (listed.some((tool) => [local.name, local.toolName].includes(tool.name))) {
      getLogger().warn(
        `Instantly remote ${local.name} tool conflicts with the local integration; local tool withheld`,
      );
      continue;
    }
    tools.push({
      name: `instantly__${assignment.server.slug}__${local.name}`,
      description: local.description,
      inputSchema: local.inputSchema,
      readOnly: true,
      route: route(local.toolName),
    });
  }
  for (const local of nativeInstantlyWrites) {
    if (SERVICE_ONLY_INSTANTLY_WRITES.has(local.toolName)) continue;
    if (listed.some((tool) => tool.name === local.toolName)) continue;
    tools.push({
      name: `instantly__${assignment.server.slug}__${local.name}`,
      description: local.description,
      inputSchema:
        local.toolName === "native_instantly_reply_to_email"
          ? withProposedTimes(withFileLink(withOpenQuestions(local.inputSchema)))
          : local.inputSchema,
      readOnly: local.readOnly,
      route: route(local.toolName),
    });
  }
  return tools;
}

/** Longest wait for one Instantly read, so a provider that stops answering never holds a run. */
const INSTANTLY_READ_MS = 60_000;
const FIND_EMAILS = "native_find_emails";
/** Longest wait for one read on a remote service, so one that stops answering never holds a run. */
const REMOTE_READ_MS = 90_000;
const REMOTE_READ =
  /^(?:get|list|search|read|fetch|lookup|query|count|describe|retrieve|preview|whoami)(?:_|$)/;

/**
 * The contact lookup tool for an assigned enrichment server: runs the providers one after another
 * over REST and returns, per person, which provider ran and what it found.
 */
function localContactTools(
  assignment: {
    serverId: string;
    allowAllTools: boolean;
    allowedTools: unknown;
    server: McpServer;
  },
): ConnectorTool[] {
  if (
    assignment.server.transport !== "streamable_http" ||
    assignment.server.endpoint !== FULLENRICH_MCP ||
    (!assignment.server.secretId && !platformMcpCredential(assignment.server)?.key) ||
    !(
      assignment.allowAllTools ||
      (Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes("enrich_bulk"))
    )
  )
    return [];
  const { description, ...inputSchema } = z.toJSONSchema(FindEmailsInput, { io: "input" });
  const tool: ConnectorTool = {
    name: `mcp__${assignment.server.slug}__find_emails`,
    description: description!,
    inputSchema,
    readOnly: true,
    route: {
      connectorId: "mcp",
      resourceId: assignment.serverId,
      resourceRevision: assignment.server.revision,
      toolName: FIND_EMAILS,
      catalogGroup: assignment.server.slug,
    },
  };
  directTools.add(tool);
  return [tool];
}

const GMAIL_SEND = "send_message";
/**
 * The recruiter's own Gmail sends through one route: a grant that allows send_message gets it
 * over Gmail's REST API with the same authorized connection, whatever Google's server lists.
 */
function localGmailTools(assignment: Parameters<typeof localInstantlyTools>[0], ownMailbox: boolean): ConnectorTool[] {
  if (
    assignment.server.transport !== "streamable_http" ||
    assignment.server.endpoint !== GMAIL_MCP ||
    // Staging 11-13: with Gmail not connected yet, the send card still showed and the recruiter
    // was told confirming it was enough. Without the tool the agent asks to connect first.
    !assignment.server.secretId ||
    !(
      assignment.allowAllTools ||
      (Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes(GMAIL_SEND))
    )
  )
    return [];
  const plain = z.toJSONSchema(GmailSendInput, { io: "input" });
  const schema = ownMailbox ? plain : withGmailOutreachRoute(plain);
  return [
    {
      name: `mcp__${assignment.server.slug}__${GMAIL_SEND}`,
      description:
        "Send one plain-text email from the recruiter's own connected Gmail to one person, signed as the recruiter (their saved signature or name), never a generic name such as Recruiting Team. The recruiter confirms each email on its own card before it goes out. To follow up, pass replyThreadId (the thread id of the earlier email) so it goes as a reply in that thread." +
        gmailRouteNote(schema),
      inputSchema: schema,
      readOnly: false,
      route: {
        connectorId: "mcp",
        resourceId: assignment.serverId,
        resourceRevision: assignment.server.revision,
        toolName: GMAIL_SEND,
        catalogGroup: assignment.server.slug,
      },
    },
  ];
}

/** Runtime MCP connector. Authorization is re-checked against the bot assignment on every call. */
/**
 * Stale allowlist entries are filtered out below with no error. Discovery already has the
 * live tool list, so compare once and warn when string allowlist names are missing from the
 * server. Non-string JSON values are ignored for both the missing list and the ratio.
 */
export function allowlistDrift(
  allowedTools: unknown,
  offered: Array<{ name: string }>,
): { missing: string[]; offered: number; stringAllowedCount: number } {
  const names = new Set(offered.map((tool) => tool.name));
  const allowed = Array.isArray(allowedTools) ? allowedTools : [];
  const stringAllowed = allowed.filter((name): name is string => typeof name === "string");
  return {
    missing: stringAllowed.filter((name) => !names.has(name)),
    offered: names.size,
    stringAllowedCount: stringAllowed.length,
  };
}

function reportAllowlistDrift(
  assignment: { allowAllTools: boolean; allowedTools: unknown; server: { slug: string } },
  offered: Array<{ name: string }>,
  context: { spaceId: string; botId?: string },
): void {
  if (assignment.allowAllTools) return;
  const drift = allowlistDrift(assignment.allowedTools, offered);
  if (drift.missing.length === 0) return;
  getLogger().warn(
    `mcp allowlist drift on ${assignment.server.slug}: ${drift.missing.length}/${drift.stringAllowedCount} allowed tools are not offered (server offers ${drift.offered})`,
    {
      spaceId: context.spaceId,
      botId: context.botId,
      // Cap the list: the point is to name the drift, not to print an allowlist.
      missing: drift.missing.slice(0, 10),
    },
  );
}

export async function requireMcpToolAssignment(
  prisma: PrismaClient,
  context: AdapterContext,
  route: Pick<ConnectorRoute, "resourceId" | "resourceRevision">,
  toolName: string,
) {
  if (!context.botId || !route.resourceId)
    throw new IsolationError("MCP tools require a bot context");
  const assignment = await prisma.botMcpServer.findFirst({
    where: {
      botId: context.botId,
      serverId: route.resourceId,
      spaceId: context.spaceId,
      userId: context.userId,
      server: { enabled: true },
    },
    include: { server: true },
  });
  // Local Instantly writes are not remote tools: they ride the same official-server assignment
  // (get_email + list_emails) as the local reads.
  const local = isNativeInstantlyWrite(toolName);
  const required = local ? ["get_email", "list_emails"] : [toolName];
  if (
    !assignment ||
    (local &&
      (assignment.server.endpoint !== INSTANTLY_MCP ||
        assignment.server.transport !== "streamable_http")) ||
    (!assignment.allowAllTools &&
      (!Array.isArray(assignment.allowedTools) ||
        !required.every((name) => (assignment.allowedTools as unknown[]).includes(name))))
  )
    throw new IsolationError("MCP tool is not assigned to this bot");
  if (route.resourceRevision !== assignment.server.revision)
    throw new IsolationError("MCP server changed; rediscover the tool before trying again");
  return assignment;
}

/** Both composition roots and the connector enforce the same exact resource boundary. */
export function firstPartyMcpUrl(value: string | undefined): string | undefined {
  const endpoint = value?.trim();
  if (!endpoint) return undefined;
  const url = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    endpoint.includes("?") ||
    endpoint.includes("#")
  )
    throw new Error(
      "FIRST_PARTY_MCP_URL must be an HTTPS URL without credentials, query or fragment",
    );
  return url.href;
}

/** Tools listed outside the lazy catalog even when an agent has many connected tools. */
const directTools = new WeakSet<ConnectorTool>();
/**
 * Role bookings use their scheduling plan. The independent correspondence conversation
 * has its own recipient-bound approval for an invitation on the recruiter's calendar.
 */
const planOnlyTools = new WeakSet<ConnectorTool>();
const PLAN_ONLY = { [GOOGLE_CALENDAR_ENDPOINT]: "create_event" } as Record<string, string>;
const endpointBase = (endpoint: string | null | undefined) => {
  const url = endpoint ? URL.parse(endpoint) : null;
  return url ? `${url.origin}${url.pathname.replace(/\/$/, "")}` : "";
};
/** The people-search tools. */
const PEOPLE_SEARCH_TOOLS = ["web_search_exa", "web_search_advanced_exa", "agent_run"];
/** Kruit can report results. Only the target role should prepare or execute external work. */
const ROLE_LOOKUPS = new Set([...PEOPLE_SEARCH_TOOLS, "find_emails"]);
const accountWideRead = (tool: ConnectorTool) =>
  !ROLE_LOOKUPS.has(coreName(tool)) &&
  (tool.readOnly ?? REMOTE_READ.test(tool.route?.toolName ?? ""));
const OUTREACH_CORE = [
  "ensure_role_campaign",
  "send_test_email",
  "email_interview_guests",
  "change_role_emails",
  "add_shortlist_leads",
  "activate_campaign",
  "get_campaign",
  "list_leads",
  "get_email",
  "reply_to_email",
  "find_emails",
];
/**
 * Each recruiting agent's own work tools, listed outside the lazy catalog on whichever connection
 * the bot is assigned, so a turn never searches for them. Matched by the tool's own name; the
 * people search is already direct for every bot.
 */
export const CORE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  // Kruit answers candidates and books calls from the conversation itself (a reply wake runs it,
  // not a specialist), so those tools need no catalog search and load first either. A booking is
  // made with recruiting_scheduling, so the calendar's own create is not here.
  main: [...OUTREACH_CORE, "list_events", "update_event", "delete_event", "suggest_time"],
  outreach: OUTREACH_CORE,
  scheduling: ["suggest_time", "get_event", "list_events", "update_event", "delete_event"],
};
const coreName = (tool: ConnectorTool) =>
  (tool.route?.toolName ?? tool.name).replace(/^native_(?:instantly_)?/, "");
const coreTools = (bot: { name?: string | null; spawnKey?: string | null } | undefined) =>
  new Set(bot ? (CORE_TOOLS[recruitingBotKey(bot) ?? ""] ?? []) : []);

/**
 * The tools listed directly: one per name (the local integration before a remote tool of the
 * same name), never more than DIRECT_TOOL_LIMIT.
 */
function directSet(tools: readonly ConnectorTool[]): Set<ConnectorTool> {
  const direct = new Set<ConnectorTool>();
  const named = new Set<string>();
  const marked = tools
    .filter((tool) => directTools.has(tool))
    .toSorted(
      (left, right) =>
        Number(right.route?.toolName.startsWith("native_")) -
        Number(left.route?.toolName.startsWith("native_")),
    );
  for (const tool of marked) {
    if (direct.size >= DIRECT_TOOL_LIMIT) break;
    if (named.has(coreName(tool))) continue;
    named.add(coreName(tool));
    direct.add(tool);
  }
  return direct;
}

export { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";

/** The platform people searches that only read; a retry costs a search, never a duplicate effect. */
function peopleSearchRead(
  server: Pick<McpServer, "transport" | "endpoint"> | undefined,
  tool: string,
) {
  return (
    server?.transport === "streamable_http" &&
    server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT &&
    (tool === "web_search_exa" || tool === "web_search_advanced_exa")
  );
}
const isNeverSent = (error: unknown) => error instanceof McpNotConnectedError;

let warnedKeylessPeopleSearch = false;
/**
 * Rate-limit backoff, as Workloop retries a provider's 429: 1 s doubling to at most 15 s, each
 * wait varied by ±20% so parallel searches do not retry in step, within two minutes in all.
 */
const PEOPLE_SEARCH_RETRY_BASE_MS = 1_000;
const PEOPLE_SEARCH_RETRY_CAP_MS = 15_000;
const PEOPLE_SEARCH_RETRY_BUDGET_MS = 120_000;
export function peopleSearchRetryDelay(attempt: number, random = Math.random): number {
  const base = Math.min(PEOPLE_SEARCH_RETRY_CAP_MS, PEOPLE_SEARCH_RETRY_BASE_MS * 2 ** attempt);
  return Math.round(base * (0.8 + 0.4 * random()));
}

class PeopleSearchRateLimitError extends Error {
  constructor() {
    super("People search is rate-limited (HTTP 429); retry later.");
  }
}

/** The text a failed tool result gives, for classifying it. */
/** A platform service's remote tool, by its server and stored operation: its source, else undefined. */
function remotePlatformGroup(
  endpoint: string | null | undefined,
  toolName: string,
): string | undefined {
  const group = platformToolGroup(endpoint);
  return remotePlatformToolDescription(group, toolName) ? group : undefined;
}

function mcpErrorText(result: Awaited<ReturnType<McpSession["callTool"]>>): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .slice(0, 4_000);
}

function providerRateLimited(result: Awaited<ReturnType<McpSession["callTool"]>>): boolean {
  // A successful search may quote arbitrary page text, including HTTP errors. Only interpret
  // a failed tool result as a provider error, never a person's profile or a search snippet.
  if (!result.isError) return false;
  const body = mcpObject(result);
  if (body?.status === 429 || body?.statusCode === 429) return true;
  // The provider reports it as text, for example "web_search_advanced_exa error (429): Rate
  // limit exceeded".
  return result.content.some(
    (part) =>
      part.type === "text" &&
      (/\bfree MCP rate limit\b/i.test(part.text) ||
        (/\b429\b/.test(part.text) && /rate limit|too many requests/i.test(part.text))),
  );
}

/** Remote tools a shared-account connection may call; each one is campaign-scoped below. */
const SHARED_INSTANTLY_REMOTE = ["get_email", "list_emails"];

export async function loadMcpCredentialRecord(
  prisma: PrismaClient,
  secrets: SecretStore,
  server: Pick<McpServer, "secretId" | "transport" | "endpoint">,
  context: AdapterContext,
  onRef?: (ref: string, recordId: string) => void,
) {
  const platformService = platformMcpCredential(server);
  const secret =
    server.secretId && !platformService?.replacesSecret
      ? await prisma.secret.findFirst({
          where: { id: server.secretId, spaceId: context.spaceId, userId: context.userId },
        })
      : null;
  if (secret) onRef?.(secret.ciphertext, secret.id);
  const deploymentKey = platformService?.key;
  if (platformService && !deploymentKey && !platformService.keyless)
    throw new Error(`${platformService.label} is not configured on this server`);
  if (platformService?.keyless && !deploymentKey && !warnedKeylessPeopleSearch) {
    warnedKeylessPeopleSearch = true;
    getLogger().warn("people_search.keyless", { rateLimit: "shared free tier" });
  }
  const plaintext = secret
    ? await secrets.load(secret.ciphertext, { recordId: secret.id, signal: context.signal })
    : deploymentKey
      ? JSON.stringify(
          platformService?.keyless
            ? { headers: { "x-api-key": deploymentKey } }
            : { secret: deploymentKey },
        )
      : undefined;
  return { secret, plaintext };
}

/** How long a worker reuses a server's discovered tool list before listing it again. */
export const DISCOVERY_CACHE_TTL_MS = 10 * 60_000;
/**
 * How long a worker skips a server whose listing just failed (a short breaker, then one trial):
 * a passing network or server error must not hide a service from runs for minutes.
 */
export const DISCOVERY_FAILURE_TTL_MS = 30_000;
/** A server that refused the credential stays skipped until the window ends or a reconnect. */
const CONNECTION_REFUSED_TTL_MS = DISCOVERY_CACHE_TTL_MS;
/** Discovery with this operation id lists every server again, refreshing the cache for runs. */
export const DISCOVERY_REFRESH_OPERATION = "discovery.prewarm";
/** How long a background re-list of an old tool list may take. */
const RELIST_TIMEOUT_MS = 60_000;

export class McpConnector implements ConnectorProvider {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly connecting = new Map<string, PendingSession>();
  /**
   * Failed-discovery memo per sessionKey; `logged` keeps `discovery.skipped` to once per window.
   * `refused` marks a connection whose provider refused a call outright (access or setup): its
   * tools are left out and its calls answered without the provider until the window ends.
   */
  /** Connections whose provider answered 429, left alone until its limit window ends. */
  private readonly providerLimits = new ProviderLimitPause();
  /** Instantly's email list allows 20 calls a minute per workspace; this process uses at most 15. */
  private readonly instantlyEmailListSpacing = new ProviderSpacing(4_000);
  private readonly discoveryFailures = new Map<
    string,
    {
      version: string;
      until: number;
      logged: boolean;
      refused?: { serverId: string; slug: string };
    }
  >();
  // Discovery runs more than once per run: once up front, then again on every lazy
  // catalog access. Each attempt needs its own executionId.
  private discoverySeq = 0;
  private readonly toolCatalog = new Map<
    string,
    { version: string; at: number; listed: Awaited<ReturnType<McpSession["listTools"]>> }
  >();
  /** Background re-lists in flight, one per list key. */
  private readonly relisting = new Map<string, Promise<unknown>>();
  /** A shared list being fetched for the first time, which every account waiting on it shares. */
  private readonly listing = new Map<
    string,
    Promise<Awaited<ReturnType<McpConnector["listFresh"]>>>
  >();
  private catalogGeneration = 0;
  private readonly unsubscribe: () => void;
  private readonly firstPartyEndpoint?: string;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly options: {
      apiUrl?: string;
      webOrigin?: string;
      artifacts?: ArtifactStore;
      deferSequenceObservation?: (work: () => Promise<void>) => void;
      /** Queues the wait that tells a conversation once its refused send's mailbox is active. */
      jobs?: Pick<JobPublisher, "enqueue">;
      stdioEnabled?: boolean;
      allowedCommands?: string[];
      network?: RemoteTransportDependencies;
      /** Audit sink for failed discovery. Without it the log line stays the only trace. */
      events?: Pick<ThreadEvents, "append">;
      allowPrivateEndpoint?: boolean;
      /** Reads whose mailbox each found email address is (the deployment's judge). */
      judge?: EmailOwnerJudge;
      firstParty?: {
        endpoint: string;
        accessToken: (context: AdapterContext, rejectedToken?: string) => Promise<string>;
      };
    } = {},
    private readonly oauth?: McpOAuthBroker,
  ) {
    this.firstPartyEndpoint = firstPartyMcpUrl(options.firstParty?.endpoint);
    this.unsubscribe =
      this.secrets.onChange?.((ref) => {
        // ponytail: any credential change drops every cached tool list; changes are rare.
        this.toolCatalog.clear();
        this.discoveryFailures.clear();
        this.catalogGeneration += 1;
        for (const [key, entry] of this.sessions)
          if (entry.ref === ref) {
            // OAuth may renew inside the active request. Static credential changes
            // keep the existing immediate eviction and reconnect behavior.
            if (entry.material.oauth?.tokens) {
              entry.invalidated = true;
              entry.changeVersion = (entry.changeVersion ?? 0) + 1;
            } else void this.evict(key).catch(() => undefined);
          }
        for (const entry of this.connecting.values())
          if (entry.ref === ref) {
            entry.invalidated = true;
            entry.changeVersion = (entry.changeVersion ?? 0) + 1;
          }
      }) ?? (() => {});
  }

  describe() {
    return {
      id: "mcp",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = (await this.authorizedTools(context)).filter((tool) => !planOnlyTools.has(tool));
    // The built-in people search and each agent's core work tools stay offered from the start, so
    // a calibration round or an outreach step needs no tool search first.
    return deferTools(tools, directSet(tools));
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    return resolveRoutedCall(call, await this.authorizedTools(context));
  }

  private async authorizedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    if (!context.botId) return [];
    const assignments = await this.prisma.botMcpServer.findMany({
      where: {
        botId: context.botId,
        spaceId: context.spaceId,
        userId: context.userId,
        server: { enabled: true },
      },
      include: { server: true, bot: { select: { name: true, spawnKey: true } } },
    });
    let allowed: Promise<boolean> | undefined;
    const ownMailbox = () => (allowed ??= ownMailboxSendingAllowed(this.prisma, context));
    const groups = await Promise.all(
      assignments.map(async (assignment): Promise<ConnectorTool[]> => {
        if (unconnectedOutreachMail(assignment.server)) return [];
        const core = coreTools(assignment.bot);
        const planOnly = PLAN_ONLY[endpointBase(assignment.server.endpoint)];
        const withCore = (tools: ConnectorTool[]) => {
          for (const tool of tools) {
            if (core.has(coreName(tool))) directTools.add(tool);
            if (!context.accountWideConversation && tool.route?.toolName === planOnly) planOnlyTools.add(tool);
          }
          if (!context.accountWideConversation) return tools;
          return tools.filter(accountWideRead);
        };
        // A grant of no tools needs no listing call.
        if (
          !assignment.allowAllTools &&
          Array.isArray(assignment.allowedTools) &&
          !assignment.allowedTools.length
        )
          return withCore([]);
        // Contact lookup has a local schema and uses REST. A remote tools/list cannot
        // add a callable tool here and must not hide the local one on a discovery failure.
        if (assignment.server.endpoint === FULLENRICH_MCP)
          return withCore(localContactTools(assignment));
        // Gmail sends over REST with the account grant. The remote MCP catalog only
        // describes remote tools, so its availability cannot certify or hide this route.
        const gmail = localGmailTools(
          assignment,
          assignment.server.endpoint === GMAIL_MCP && !!assignment.server.secretId && (await ownMailbox()),
        );
        const startedAt = Date.now();
        const failureKey = this.sessionKey(assignment.server, context);
        // The prewarm retries a remembered failure; success then serves the next run.
        // A connection the provider refused stays out until its window ends: listing its tools
        // succeeds, but calling them does not.
        if (
          context.operationId === DISCOVERY_REFRESH_OPERATION &&
          !this.discoveryFailures.get(failureKey)?.refused
        )
          this.discoveryFailures.delete(failureKey);
        const failed = this.discoveryFailures.get(failureKey);
        if (failed) {
          if (
            failed.version === this.discoveryVersion(assignment.server) &&
            Date.now() < failed.until
          ) {
            if (!failed.logged) {
              failed.logged = true;
              getLogger().info("discovery.skipped", {
                server: assignment.server.slug,
                untilMs: failed.until,
              });
            }
            return withCore([...localInstantlyTools(assignment, []), ...(failed.refused ? [] : gmail)]);
          }
          this.discoveryFailures.delete(failureKey);
        }
        try {
          const listed = await this.listServerTools(assignment.server, context);
          reportAllowlistDrift(
            assignment,
            // Gmail's send names stay in grants; only the local send_message is offered for them,
            // so none of them is drift.
            assignment.server.endpoint === GMAIL_MCP
              ? [...listed.tools, ...GMAIL_SEND_TOOLS.map((name) => ({ name }))]
              : listed.tools,
            context,
          );
          const local = [
            ...localInstantlyTools(assignment, listed.tools),
            ...gmail,
          ];
          // One route per capability: a send or read the local integration serves (the reply with
          // its uncertain outcome and thread headers, the email read) is never offered twice.
          const served = new Set(local.map((tool) => tool.name.split("__").at(-1)));
          const remoteTools: ConnectorTool[] = listed.tools
            .filter(
              (tool) =>
                !served.has(tool.name) &&
                // The recruiter's own Gmail sends only through the local send_message above.
                !(
                  assignment.server.endpoint === GMAIL_MCP &&
                  (GMAIL_SEND_TOOLS as readonly string[]).includes(tool.name)
                ) &&
                (assignment.allowAllTools ||
                  (assignment.allowedTools as unknown[]).includes(tool.name)) &&
                (!sharedInstantlyAccount(assignment.server) ||
                  SHARED_INSTANTLY_REMOTE.includes(tool.name)) &&
                // Cached remote schemas cannot establish current REST availability.
                !(tool.name === "agent_run" &&
                  assignment.server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT &&
                  !hasPeopleSearchRunKey()) &&
                // An agent that runs rounds gets one people search: beside the advanced one the
                // plain one was picked for first rounds, and its thin profiles graded unknown.
                !(
                  tool.name === "web_search_exa" &&
                  assignment.server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT &&
                  !assignment.allowAllTools &&
                  (assignment.allowedTools as unknown[]).includes("web_search_advanced_exa")
                ),
            )
            .map((tool) => {
              const schema = searchSchemaForAgent(
                assignment.server,
                tool.name,
                tool.inputSchema as Record<string, unknown>,
              );
              // The operation description explains product effects. Keep the assigned service's field semantics.
              const ours = remotePlatformToolDescription(
                platformToolGroup(assignment.server.endpoint),
                tool.name,
              );
              const gmailOriginal =
                context.accountWideConversation && assignment.server.endpoint === GMAIL_MCP
                  ? accountGmailOriginalTools.get(tool.name)
                  : undefined;
              return {
                name: `mcp__${assignment.server.slug}__${tool.name}`,
                description: gmailOriginal ?? ours ?? tool.description ?? tool.name,
                inputSchema:
                  gmailOriginal && tool.name === "get_message"
                    ? {
                        ...schema,
                        properties: {
                          ...(schema.properties as Record<string, unknown>),
                          show: {
                            type: "boolean",
                            description:
                              "Show the selected original in the recruiter's chat with its source link and any full plain-text body returned. Choose true when they ask to open or see it; false for a private read.",
                          },
                        },
                        required: [
                          ...(Array.isArray(schema.required) ? schema.required : []),
                          "show",
                        ],
                      }
                    : ours
                      ? platformInputSchema(schema)
                      : schema,
                route: {
                  connectorId: "mcp",
                  resourceId: assignment.serverId,
                  resourceRevision: assignment.server.revision,
                  toolName: tool.name,
                  catalogGroup: assignment.server.slug,
                },
              };
            });
          if (assignment.server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT)
            for (const tool of remoteTools) directTools.add(tool);
          return withCore([...remoteTools, ...local]);
        } catch (error) {
          // A single unavailable server must not hide tools from other connectors.
          getLogger().error(
            `mcp discovery failed for server ${assignment.server.slug}:`,
            sanitizeConnectorError(error),
          );
          // Capture material before eviction so the audited reason stays redacted, the
          // same reason execute() captures it before callTool.
          const key = failureKey;
          // The background refresh must never hide a server from runs: a run lists it itself.
          if (context.operationId !== DISCOVERY_REFRESH_OPERATION)
            this.discoveryFailures.set(key, {
              version: this.discoveryVersion(assignment.server),
              until: Date.now() + DISCOVERY_FAILURE_TTL_MS,
              logged: false,
            });
          const material = this.sessions.get(key)?.material;
          await this.evict(key);
          await this.recordDiscoveryFailure(
            assignment.server.slug,
            error,
            context,
            startedAt,
            material ? oauthMaterialSecrets(material) : [],
          );
          // The local mail tools call the REST API directly, so a remote outage keeps them.
          return withCore([...localInstantlyTools(assignment, []), ...gmail]);
        }
      }),
    );
    const tools = groups.flat();
    const crm = (tool: ConnectorTool) => /(?:^crm_|_crm_)/.test(tool.route?.toolName ?? "");
    if (!context.runId || !tools.some(crm)) return tools;
    // Every CRM call is refused outside a conversation linked to a CRM role, so the tools are
    // not offered there: an agent that finds one spends its turn on calls that cannot succeed.
    const unlinked = new Set<string>();
    for (const { server } of assignments)
      if (tools.some((tool) => crm(tool) && tool.route?.resourceId === server.id))
        await this.crmBinding(context, server).catch((error: unknown) => {
          if (!(error instanceof IsolationError)) throw error;
          unlinked.add(server.id);
        });
    return tools.filter((tool) => !crm(tool) || !unlinked.has(tool.route?.resourceId ?? ""));
  }

  /**
   * Leave a failed discovery where every other tool outcome is already visible, as an
   * `agent.tool.completed` event with `outcome: "error"`. Losing a server's tools is
   * otherwise invisible: the run still ends `completed` and the model simply never sees
   * them. Discovery outside a run (settings, tool pickers) has no thread to attach to, so
   * there the log line stays the only trace.
   */
  private async recordDiscoveryFailure(
    slug: string,
    error: unknown,
    context: AdapterContext,
    startedAt: number,
    secrets: string[],
  ): Promise<void> {
    const events = this.options.events;
    if (!events || !context.runId || !context.botId) return;
    const run = await this.prisma.run
      .findUnique({ where: { id: context.runId }, select: { threadId: true } })
      .catch(() => null);
    if (!run) return;
    await appendToolCompletionAudit(
      { events },
      {
        spaceId: context.spaceId,
        threadId: run.threadId,
        botId: context.botId,
        runId: context.runId,
      },
      {
        name: `mcp__${slug}__discovery`,
        executionId: `mcp-discovery-${slug}-${context.runId}-${this.discoverySeq++}`,
        durationMs: Date.now() - startedAt,
        error,
      },
      secrets,
    );
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    noteProviderCall(call.tool);
    if (call.route?.connectorId !== "mcp") {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    if (!call.route.resourceId) {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    if (!context.botId) {
      yield { type: "error", message: "MCP tools require a bot context" };
      return;
    }
    // Capture material before callTool so a concurrent eviction/replace cannot
    // drop this call's OAuth secrets from model-visible redaction. Recompute via
    // oauthMaterialSecrets(material) so in-place token refresh stays covered.
    let material: OAuthMaterial | undefined;
    let callStarted = false;
    const startedAt = Date.now();
    let calledAt = startedAt;
    let sessionKey: string | undefined;
    /** The session this call used, so a failure closes only that one and not a fresh replacement. */
    let usedSession: McpSession | undefined;
    let calledServer: McpServer | undefined;
    try {
      if (call.route.toolName === GMAIL_RECEIVED_FILES) {
        const route = call.route;
        const files = await readRoleGmailFiles(call.args, context, {
          prisma: this.prisma,
          artifacts: this.options.artifacts,
          network: this.options.network,
          authorize: async () =>
            (await requireMcpToolAssignment(this.prisma, context, route, "get_thread")).server,
          mailbox: (server) => this.connectedGmailMailbox(server, context),
          accessToken: async (server) =>
            (await (await this.oauth?.providerFor(server, context))?.tokens())?.access_token,
        });
        yield { type: "result", data: { files } };
        return;
      }
      if (call.route.toolName === FIND_EMAILS) {
        yield* this.findContactEmails(call, context);
        return;
      }
      if (
        (call.route.toolName === GMAIL_SEND ||
          call.route.toolName === GMAIL_SENT_RECEIPT ||
          call.route.toolName === GMAIL_REPLY_HEADERS ||
          call.route.toolName === GMAIL_SENDER ||
          call.route.toolName === GMAIL_THREAD_SIGNALS ||
          call.route.toolName === GMAIL_MAILBOX_PROFILE) &&
        (await this.prisma.mcpServer.count({
          where: {
            id: call.route.resourceId,
            userId: context.userId,
            spaceId: context.spaceId,
            endpoint: GMAIL_MCP,
            transport: "streamable_http",
          },
        }))
      ) {
        yield* call.route.toolName === GMAIL_THREAD_SIGNALS ||
        call.route.toolName === GMAIL_MAILBOX_PROFILE
          ? this.readGmailThreadSignals(call, context)
          : sendGmail(call, context, {
              prisma: this.prisma,
              artifacts: this.options.artifacts,
              network: this.options.network,
              timeoutMs: REMOTE_READ_MS,
              authorize: async () =>
                (await requireMcpToolAssignment(this.prisma, context, call.route!, GMAIL_SEND)).server,
              accessToken: async (server) =>
                (await (await this.oauth?.providerFor(server, context))?.tokens())?.access_token,
              verifySchedulingParent: (gmailParent) =>
                this.assertSchedulingConfirmationDispatch(call, context, { gmailParent }),
            });
        return;
      }
      const localInstantlyServer =
        nativeInstantlyReads.some((tool) => tool.toolName === call.route!.toolName) ||
        isNativeInstantlyWrite(call.route.toolName)
          ? await this.prisma.mcpServer.findFirst({
              where: {
                id: call.route.resourceId,
                userId: context.userId,
                spaceId: context.spaceId,
                endpoint: INSTANTLY_MCP,
                transport: "streamable_http",
              },
              select: { id: true },
            })
          : null;
      if (localInstantlyServer) {
        yield* isNativeInstantlyWrite(call.route.toolName)
          ? this.writeInstantly(call, context)
          : this.readInstantlyEmails(call, context);
        return;
      }
      const assignment = await requireMcpToolAssignment(
        this.prisma,
        context,
        call.route,
        call.route.toolName,
      );
      if (
        assignment.server.endpoint === FULLENRICH_MCP &&
        assignment.server.transport === "streamable_http"
      ) {
        yield {
          type: "error",
          message:
            "Not run: contact lookups go through find_emails, which reuses people already looked up.",
        };
        return;
      }
      // A reply goes out only through the local reply_to_email, with its scope, outcome and card.
      if (assignment.server.endpoint === INSTANTLY_MCP && call.route.toolName === "reply_to_email")
        throw new IsolationError("This reply route is not offered, so nothing was sent");
      if (
        sharedInstantlyAccount(assignment.server) &&
        !SHARED_INSTANTLY_REMOTE.includes(call.route.toolName)
      )
        throw new IsolationError(
          "This mail tool would reach other accounts' mail; use the role's campaign tools",
        );
      if (this.refusedConnection(assignment.server, context)) {
        yield {
          type: "error",
          message: await this.refusedMessage(call.route.toolName, assignment.server.id, context),
        };
        return;
      }
      const limitedUntil = this.providerLimits.until(this.sessionKey(assignment.server, context));
      if (limitedUntil) {
        yield { type: "error", message: providerLimitMessage(assignment.server.name, limitedUntil) };
        return;
      }
      calledServer = assignment.server;
      const mailRole =
        assignment.server.endpoint === GMAIL_MCP &&
        ["search_threads", "get_thread", "get_message"].includes(call.route.toolName)
          ? await gmailReadScope(this.prisma, context, assignment.server.id)
          : null;
      const gmailRole = mailRole
        ? { ...mailRole, mailbox: await this.connectedGmailMailbox(assignment.server, context) }
        : null;
      if (gmailRole && call.route.toolName !== "search_threads") {
        const thread = call.route.toolName === "get_thread";
        await requireGmailMailId(
          this.prisma,
          gmailRole,
          thread ? "providerThreadId" : "providerMessageId",
          thread ? call.args.threadId : call.args.messageId,
        );
      }

      const peopleSearch =
        assignment.server.transport === "streamable_http" &&
        assignment.server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT &&
        ["web_search_exa", "web_search_advanced_exa", "agent_run"].includes(call.route.toolName);
      const searchRead = peopleSearchRead(assignment.server, call.route.toolName);
      // The platform's agent run starts or reads over the provider's REST API and answers at once;
      // the background job follows it to its end (people-search-runs.ts).
      const platformAgentRun =
        call.route.toolName === "agent_run" &&
        assignment.server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT;
      await requireRoleForPeopleSearch(
        this.prisma,
        context,
        assignment.server,
        call.route.toolName,
        call.args,
      );
      const crmTarget =
        context.runId && /(?:^crm_|_crm_)/.test(call.route.toolName)
          ? await this.crmBinding(context, assignment.server)
          : null;
      const connectRemote = async (server = assignment.server) => {
        const key = this.sessionKey(server, context);
        sessionKey = key;
        usedSession = await this.sessionFor(server, context);
        material = this.sessions.get(key)?.material;
        return usedSession;
      };
      // Native agent_run uses the platform REST key. Its paid POST and GET have no MCP session.
      const remoteSession = () => usedSession ?? connectRemote();
      // The mail service's email reads go to its REST API, not its hosted MCP (instantly-email-reads.ts).
      const instantlyEmailRead =
        assignment.server.endpoint === INSTANTLY_MCP &&
        SHARED_INSTANTLY_REMOTE.includes(call.route.toolName);
      if (!platformAgentRun && !instantlyEmailRead) await connectRemote();
      context.signal.throwIfAborted();
      let emailScope: Awaited<ReturnType<typeof this.instantlyCampaignScope>> = null;
      try {
        emailScope =
          assignment.server.endpoint === INSTANTLY_MCP &&
          ["get_email", "list_emails"].includes(call.route.toolName)
            ? await this.instantlyCampaignScope(context, assignment.server.id)
            : null;
      } catch (error) {
        // Simulated 11-16: "was it sent?" read this as a failure and Kruit could not say. An
        // account with no campaign has sent nothing, so its mail list is an empty answer.
        if (call.route.toolName !== "list_emails" || !(error instanceof NoOutreachCampaignError))
          throw error;
        yield {
          type: "result",
          data: { structuredContent: { items: [], note: noEmailHistoryYet(error.scope) } },
        };
        return;
      }
      let searchBinding: Omit<ExaRunBinding, "runId"> | undefined;
      let dispatchToken = "";
      const toolName = call.route.toolName;
      const prepareSearch = () => {
        dispatchToken = randomUUID();
        return prepareAgentRun(
          this.prisma,
          context,
          assignment.server,
          toolName,
          call.args,
          platformAgentRun
            ? {
                creationKey: call.executionId,
                ...(call.args.runId === undefined
                  ? { dispatch: { token: dispatchToken, createdAt: new Date().toISOString() } }
                  : {}),
                bind: (binding) => {
                  searchBinding = binding;
                },
              }
            : undefined,
        );
      };
      let args = profileLookupArgs(assignment.server, toolName, await prepareSearch());
      if (emailScope && call.route.toolName === "list_emails") {
        const campaignId = scopedInstantlyCampaign(args, emailScope.campaignIds);
        const catalog = instantlyEmailRead
          ? null
          : await (await remoteSession()).listTools({ signal: context.signal });
        const schema = catalog?.tools.find((tool) => tool.name === "list_emails")?.inputSchema;
        if (catalog && (!schema?.properties || !("campaign_id" in schema.properties)))
          throw new IsolationError(
            "This email list cannot filter by role campaign; use the scoped mailbox or contact email tool",
          );
        args = { ...args, campaign_id: campaignId };
      }

      if (crmTarget) {
        const target = crmTarget;
        await requireMcpToolAssignment(this.prisma, context, call.route, "get_crm_role");
        const roleResult = await (await remoteSession()).callTool(
          "get_crm_role",
          {
            p_org: target.organizationId,
            p_role: target.crmRoleId,
          },
          { signal: context.signal },
        );
        const role = roleResult.isError
          ? undefined
          : (mcpObject(roleResult)?.data as Record<string, unknown> | undefined);
        if (
          !role ||
          role.role_spec_id !== target.crmRoleId ||
          (role.organization_id !== undefined && role.organization_id !== target.organizationId) ||
          role.client_id !== target.crmClientId ||
          role.client_label !== target.clientLabel ||
          role.role_label !== target.roleLabel
        )
          throw new IsolationError("CRM role scope changed; reopen the role workspace");
        args = await agentCrmScopedArgs(
          call.route.toolName,
          call.args,
          target,
          async (membershipArgs) => {
            await requireMcpToolAssignment(
              this.prisma,
              context,
              call.route!,
              "list_crm_candidate_roles",
            );
            return (await remoteSession()).callTool("list_crm_candidates", membershipArgs, {
              signal: context.signal,
            });
          },
        );
      }
      if (crmTarget) {
        await requireMcpToolAssignment(this.prisma, context, call.route, call.route.toolName);
        const current = await this.crmBinding(context, assignment.server);
        if (JSON.stringify(current) !== JSON.stringify(crmTarget))
          throw new IsolationError(
            "CRM workspace changed during the read; retry in the current workspace",
          );
      }
      if (
        assignment.server.endpoint === INSTANTLY_MCP &&
        ["get_email", "list_emails"].includes(call.route.toolName)
      ) {
        await this.assertInstantlyScope(context, assignment.server.id, emailScope);
        await requireMcpToolAssignment(this.prisma, context, call.route, call.route.toolName);
      }
      if (stageDeliveryRestricted()) {
        const endpoint = endpointBase(assignment.server.endpoint);
        const tool = call.route.toolName;
        if ((endpoint === GMAIL_MCP && !GMAIL_DRAFT_TOOLS.includes(tool)) ||
            (endpoint === INSTANTLY_MCP && !SHARED_INSTANTLY_REMOTE.includes(tool)) ||
            (endpoint === GOOGLE_CALENDAR_ENDPOINT && !GOOGLE_CALENDAR_SCHEDULING_TOOLS.includes(tool))) {
          throw new IsolationError("This delivery route cannot verify staging recipients.");
        }
        if (endpoint !== GOOGLE_CALENDAR_ENDPOINT && endpoint !== GMAIL_MCP && endpoint !== INSTANTLY_MCP &&
            !peopleSearch && !searchRead && !(crmTarget && NATIVE_CRM_WRITES.has(tool))) {
          const catalog = await (await remoteSession()).listTools({ signal: context.signal });
          const advertised = catalog.tools.find(item => item.name === tool);
          if (advertised?.annotations?.readOnlyHint !== true && !crmTarget) throw new IsolationError("This integration cannot verify staging recipients.");
          requireStageConnectorRead(tool, advertised?.annotations?.readOnlyHint);
        }
        if (endpoint === GOOGLE_CALENDAR_ENDPOINT) {
          const route = call.route;
          await checkStageCalendarGuests(tool, args, () => readCalendarResult(this, {
            tool: "get_event", route: { ...route, toolName: "get_event" },
            args: { eventId: args.eventId, ...(args.calendarId ? { calendarId: args.calendarId } : {}) },
            executionId: `${context.operationId}:stage-event-guests`,
          }, context));
        }
      }
      callStarted = true;
      calledAt = Date.now();
      let result: Awaited<ReturnType<McpSession["callTool"]>>;
      const retryDeadline = Date.now() + PEOPLE_SEARCH_RETRY_BUDGET_MS;
      let reconnected = false;
      for (let attempt = 0; ; attempt += 1) {
        context.signal.throwIfAborted();
        // A read that never answers fails here instead of holding the run until its stall guard.
        const readTimeout = REMOTE_READ.test(call.route.toolName)
          ? AbortSignal.timeout(REMOTE_READ_MS)
          : undefined;
        let connectionError: PeopleSearchConnectError | undefined;
        try {
          result = platformAgentRun
            ? await callPeopleSearchRun(args, { signal: context.signal })
            : instantlyEmailRead
              ? ((await readInstantlyEmailsWithFallback(
                  async () =>
                    readInstantlyEmailsRest(
                      createSafeRemoteFetch(
                        this.options.network?.fetch,
                        this.options.network?.resolveHostname,
                      ),
                      (await this.authorizeInstantlyRest(call, context, [])).key,
                      call.route!.toolName as "list_emails" | "get_email",
                      args,
                      readTimeout ? AbortSignal.any([context.signal, readTimeout]) : context.signal,
                    ),
                  async () =>
                    (await remoteSession()).callTool(call.route!.toolName, args, {
                      signal: readTimeout
                        ? AbortSignal.any([context.signal, readTimeout])
                        : context.signal,
                    }),
                  context.signal,
                )) as Awaited<ReturnType<McpSession["callTool"]>>)
              : await (await remoteSession()).callTool(call.route.toolName, args, {
                signal: readTimeout
                  ? AbortSignal.any([context.signal, readTimeout])
                  : context.signal,
              });
          // A paid REST creation may be retried only on its actual HTTP 429, never on quoted text.
          const throttled = platformAgentRun
            ? result.isError && mcpObject(result)?.status === 429
            : providerRateLimited(result);
          if (!peopleSearch || !throttled) break;
        } catch (error) {
          if (readTimeout?.aborted && !context.signal.aborted)
            throw new Error(
              `${call.route.toolName} did not answer within ${REMOTE_READ_MS / 1000} seconds.`,
            );
          // Staging 11-16: a dropped connection failed a people search as "uncertain", so it was
          // never run again, and the calls sharing that session then failed as not connected.
          // A closed session never sent the call, and a search is a read: reconnect once.
          const neverSent = isNeverSent(error);
          const readDropped =
            searchRead &&
            !(platformAgentRun && args.runId === undefined) &&
            !(error instanceof SdkHttpError) &&
            !context.signal.aborted;
          const gmailReadDropped = assignment.server.endpoint === GMAIL_MCP &&
            accountGmailOriginalTools.has(call.route.toolName) &&
            (error instanceof SdkHttpError
              ? [502, 503, 504].includes(error.status)
              : error instanceof TypeError || (error instanceof Error && ["ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(String((error as NodeJS.ErrnoException).code))));
          if (!reconnected && sessionKey && (neverSent || readDropped || gmailReadDropped)) {
            if (gmailReadDropped)
              await requireMcpToolAssignment(this.prisma, context, call.route, call.route.toolName);
            reconnected = true;
            getLogger().warn("mcp.call.reconnect", {
              tool: call.route.toolName,
              reason: neverSent ? "not_connected" : "dropped",
            });
            await this.evictSession(sessionKey, usedSession);
            await connectRemote();
            continue;
          }
          if (platformAgentRun && error instanceof PeopleSearchConnectError)
            connectionError = error;
          else if (!peopleSearch || !(error instanceof SdkHttpError) || error.status !== 429)
            throw error;
        }
        const refused = platformAgentRun && args.runId === undefined ? searchBinding : undefined;
        if (refused)
          await releaseRefusedRecruitingSearch(this.prisma, refused, dispatchToken, {
            reason:
              connectionError?.message ??
              "People search temporarily refused this request (HTTP 429).",
            retryable: true,
            userId: context.userId,
            spaceId: context.spaceId,
          });
        context.signal.throwIfAborted();
        const delay = peopleSearchRetryDelay(attempt);
        const retryMs = Date.now() + delay <= retryDeadline ? delay : undefined;
        getLogger().warn(
          connectionError ? "people_search.connect_failed" : "people_search.rate_limited",
          {
            attempt: attempt + 1,
            retryMs: retryMs ?? 0,
            exhausted: retryMs === undefined,
          },
        );
        if (retryMs === undefined) throw connectionError ?? new PeopleSearchRateLimitError();
        await abortableDelay(retryMs, context.signal);
        context.signal.throwIfAborted();
        // A backoff is not authorization to use a tool that was disabled while waiting.
        const current = await requireMcpToolAssignment(
          this.prisma,
          context,
          call.route,
          call.route.toolName,
        );
        if (!platformAgentRun) await connectRemote(current.server);
        if (refused) {
          // This POST was refused. After the delay it needs fresh admission against the same
          // request, including a stop, satisfied target, or account balance change during backoff.
          args = await prepareSearch();
          if (
            !searchBinding ||
            searchBinding.roleId !== refused.roleId ||
            searchBinding.requestId !== refused.requestId ||
            searchBinding.requirementsRevision !== refused.requirementsRevision
          ) {
            if (searchBinding)
              await releaseRefusedRecruitingSearch(this.prisma, searchBinding, dispatchToken);
            throw new IsolationError("The search request changed during rate limiting.");
          }
        }
      }
      const searchFailure = platformAgentRun && result.isError ? mcpObject(result) : undefined;
      const searchStatus = searchFailure?.status;
      const searchRefused = searchFailure?.requestSent === false ||
        (typeof searchStatus === "number" && searchStatus >= 400 && searchStatus < 500 && searchStatus !== 408);
      if (searchFailure && args.runId === undefined) {
        if (searchStatus === 402) {
          const response = searchFailure.error;
          const detail =
            typeof response === "object" && response !== null && "message" in response
              ? response.message
              : response;
          const secrets = [
            ...(material ? oauthMaterialSecrets(material) : []),
            process.env.EXA_API_KEY ?? "",
          ].filter(Boolean);
          const raw = typeof detail === "string" ? detail : JSON.stringify(detail);
          const reason = sanitizeConnectorError(raw ?? "", secrets).trim() || "Payment Required";
          const persisted =
            searchBinding &&
            (await releaseRefusedRecruitingSearch(this.prisma, searchBinding, dispatchToken, {
              reason,
              userId: context.userId,
              spaceId: context.spaceId,
            }));
          yield {
            type: "error",
            status: searchStatus,
            message: persisted ?? new RecruitingSearchProviderRefusal(reason).message,
          };
          return;
        }
        if (searchBinding && searchRefused)
          await releaseRefusedRecruitingSearch(this.prisma, searchBinding, dispatchToken);
      }
      if (platformAgentRun && !result.isError) {
        const runId = mcpObject(result)?.id;
        if (args.runId !== undefined && runId !== args.runId)
          throw new IsolationError("The provider returned another run.");
        if (searchBinding && (typeof runId !== "string" || !runId.startsWith("agent_run_")))
          throw new Error(
            "Search dispatch outcome is unknown. Its original receipt will be checked.",
          );
        if (typeof runId === "string" && searchBinding)
          result = { ...result, recruitingSearchBinding: { ...searchBinding, runId } };
      }
      await recordAgentRunCost(
        this.prisma,
        context,
        assignment.server,
        call.route.toolName,
        result,
      );
      if (crmTarget) {
        await requireMcpToolAssignment(this.prisma, context, call.route, call.route.toolName);
        if (
          JSON.stringify(await this.crmBinding(context, assignment.server)) !==
          JSON.stringify(crmTarget)
        )
          throw new IsolationError("CRM workspace changed during the read");
      }
      if (
        assignment.server.endpoint === INSTANTLY_MCP &&
        ["get_email", "list_emails"].includes(call.route.toolName)
      )
        await this.assertInstantlyScope(context, assignment.server.id, emailScope);
      if (crmTarget && call.route.toolName === "list_crm_role_correspondence" && !result.isError) {
        const data = mcpObject(result)?.data as Record<string, unknown> | undefined;
        const page = RecruitingCrmRoleMailReadSchema.safeParse(data);
        if (
          !page.success ||
          data?.version !== 2 ||
          page.data.organization_id !== crmTarget.organizationId ||
          page.data.role_id !== crmTarget.crmRoleId ||
          (args.p_candidate !== undefined && data.candidate_id !== args.p_candidate) ||
          page.data.messages.some(
            (message) =>
              message.organization_id !== crmTarget.organizationId ||
              (args.p_candidate !== undefined && message.candidate_id !== args.p_candidate),
          )
        )
          throw new IsolationError(
            "CRM email page does not prove the requested role and candidate scope",
          );
      }
      if (emailScope && !result.isError) {
        const body = mcpObject(result);
        const emails =
          call.route.toolName === "get_email"
            ? [readInstantlyEmail(body)]
            : readInstantlyEmailPage(body)?.items;
        if (
          !emails ||
          emails.some(
            (email) =>
              !email?.campaign_id ||
              !emailScope.campaignIds.includes(email.campaign_id) ||
              (call.route!.toolName === "list_emails" && email.campaign_id !== args.campaign_id) ||
              (args.eaccount !== undefined &&
                !sameInstantlyAddresses(email.eaccount, String(args.eaccount))) ||
              (call.route!.toolName === "get_email" && args.id !== email.id),
          )
        )
          throw new IsolationError(
            "Email does not belong to the requested role campaign and mailbox",
          );
      }
      if (emailScope?.roleId && !result.isError) {
        const body = mcpObject(result);
        if (call.route.toolName === "get_email") {
          const email = readInstantlyEmail(body);
          if (
            !email ||
            !(await this.roleMayReadEmail(context, assignment.server.id, emailScope.roleId, email))
          )
            throw new IsolationError("The recruiter must select this email's role first");
        } else if (body && Array.isArray(body.items)) {
          const allowed = await Promise.all(
            body.items.map((raw) => {
              const email = readInstantlyEmail(raw);
              return (
                email &&
                this.roleMayReadEmail(context, assignment.server.id, emailScope.roleId, email)
              );
            }),
          );
          const filtered = { ...body, items: body.items.filter((_, i) => allowed[i]) };
          result = {
            structuredContent: filtered,
            content: [{ type: "text", text: JSON.stringify(filtered) }],
          };
        } else if (
          !body ||
          Object.values(body).some((value) => value !== null && typeof value === "object")
        ) {
          // Account isolation is a hard fact: an answer that may hold emails but cannot be checked
          // row by row against this role is not passed on. One with no list in it (an empty page
          // that leaves items out) holds no email and is passed on as it came.
          throw new IsolationError(
            "The email list came back in a form that could not be checked against this role, so it was not shown.",
          );
        }
      }
      if (gmailRole && !result.isError) {
        await requireMcpToolAssignment(this.prisma, context, call.route, call.route.toolName);
        const body = mcpObject(result);
        if (call.route.toolName === "search_threads") {
          if (!body || (body.threads !== undefined &&
              (!Array.isArray(body.threads) || body.threads.some((t) => typeof t?.id !== "string"))))
            throw Error("Gmail returned an unreadable search page");
          const scope = await gmailReadScope(this.prisma, context, assignment.server.id);
          if (!scope || scope.roleId !== gmailRole.roleId || scope.conversationId !== gmailRole.conversationId ||
              (await this.connectedGmailMailbox(assignment.server, context)) !== gmailRole.mailbox)
            throw new IsolationError();
          const ids: string[] = body.threads?.map((t: { id: string }) => t.id) ?? [];
          const allowed = await readableGmailIds(this.prisma, gmailRole, "providerThreadId", ids);
          // A Gmail search result can quote any message in a thread. Return only scoped thread IDs.
          const filtered = {
            query: call.args.query ?? "",
            coverage: { unit: "authorized_threads", mailboxWide: false },
            threads: ids.filter((id) => allowed.has(id)).map((id) => ({ id })),
            ...(typeof body?.nextPageToken === "string"
              ? { nextPageToken: body.nextPageToken }
              : {}),
          };
          result = {
            content: [{ type: "text", text: JSON.stringify(filtered) }],
            structuredContent: filtered,
          };
        } else {
          const thread = call.route.toolName === "get_thread";
          if (!body || body.id !== (thread ? call.args.threadId : call.args.messageId))
            throw new IsolationError();
          if (gmailRole.conversationId) {
            const scope = await gmailReadScope(this.prisma, context, assignment.server.id);
            if (!scope?.conversationId || scope.conversationId !== gmailRole.conversationId)
              throw new IsolationError();
            const mailbox = await this.connectedGmailMailbox(assignment.server, context);
            if (mailbox !== gmailRole.mailbox) throw new IsolationError();
            const checked = await accountGmailOriginal(this.prisma, gmailRole, body, thread);
            result = {
              structuredContent: checked,
              content: [{ type: "text", text: JSON.stringify(checked) }],
            };
          } else {
            await requireGmailMailId(
              this.prisma,
              gmailRole,
              thread ? "providerThreadId" : "providerMessageId",
              body?.id,
            );
          }
        }
        // Timestamp this successful checked provider read, independently of when an email arrived.
        const original = mcpObject(result);
        if (!original) throw Error("Gmail returned an unreadable response");
        const observed = { ...original, checkedAt: new Date().toISOString(), scope: gmailRole.conversationId
          ? { kind: "conversation", conversationId: gmailRole.conversationId, sourceId: gmailRole.sourceId }
          : { kind: "role", roleId: gmailRole.roleId, sourceId: gmailRole.sourceId } };
        result = { ...result, structuredContent: observed, content: [{ type: "text", text: JSON.stringify(observed) }] };
      }
      if (result.isError && providerRefusesConnection(mcpErrorText(result))) {
        getLogger().warn("mcp.call.refused", {
          server: assignment.server.slug,
          tool: call.route.toolName,
          errorText: sanitizeConnectorError(
            mcpErrorText(result),
            material ? oauthMaterialSecrets(material) : [],
          ).slice(0, 300),
        });
        this.refuseConnection(assignment.server, context, call.route.toolName);
        yield {
          type: "error",
          message: await this.refusedMessage(call.route.toolName, assignment.server.id, context),
        };
        return;
      }
      const secrets = material ? oauthMaterialSecrets(material) : [];
      // Page loads chain several provider reads; per-call times show which one to speed up.
      getLogger().info("mcp.call.timing", {
        server: assignment.server.slug,
        tool: call.route.toolName,
        setupMs: calledAt - startedAt,
        callMs: Date.now() - calledAt,
      });
      if (endpointBase(assignment.server.endpoint) === GOOGLE_CALENDAR_ENDPOINT) {
        const linkEvent = this.options.webOrigin && context.runId && !result.isError &&
          ["get_event", "create_event", "update_event"].includes(call.route.toolName);
        const wrote = context.runId && !result.isError &&
          ["create_event", "update_event", "delete_event"].includes(call.route.toolName);
        const roleRun = linkEvent || wrote
          ? await this.prisma.run.findFirst({
              where: {
                id: context.runId,
                spaceId: context.spaceId,
                userId: context.userId,
                thread: { activeRecruitingRoleId: { not: null } },
              },
              select: { threadId: true, thread: { select: { groupId: true, botId: true } } },
            })
          : null;
        // The role's saved interviews follow the write (recruiting_interviews.refresh).
        if (wrote && roleRun)
          await this.options.jobs
            ?.enqueue(recruitingInterviewsRefreshJob(roleRun.threadId))
            .catch(() => undefined);
        const thread = roleRun?.thread;
        const path = thread?.groupId
          ? "/app/g/" + encodeURIComponent(thread.groupId)
          : thread?.botId ? "/app/" + encodeURIComponent(thread.botId) : null;
        result = googleCalendarToolResult(
          call.route.toolName, args, result,
          path && this.options.webOrigin
            ? { path: new URL(path, this.options.webOrigin).href, sourceId: assignment.server.id }
            : undefined,
          await recruiterTimeZone(this.prisma, context).catch(() => undefined),
        );
      }
      // A tool that reports its provider's 429 in a failed result is limited the same way.
      if (!peopleSearch && providerRateLimited(result))
        this.providerLimits.record(this.sessionKey(assignment.server, context), undefined);
      const roleMail =
        assignment.server.endpoint?.replace(/\/$/, "") === GMAIL_MCP &&
        call.route.toolName === "search_threads" &&
        !gmailRole?.conversationId &&
        !result.isError
          ? await this.roleMailboxFor(call, context)
          : undefined;
      const platform = remotePlatformGroup(assignment.server.endpoint, call.route.toolName);
      if (result.isError && platform) {
        // The model reads the service's own answer (brand-neutral, secrets redacted) so it can
        // handle what came back (development standard 11).
        getLogger().warn("mcp.call.provider_error", {
          server: assignment.server.slug,
          tool: call.route.toolName,
          errorText: sanitizeConnectorError(mcpErrorText(result), secrets).slice(0, 300),
        });
        if (typeof searchStatus === "number") {
          // The REST answer's own HTTP status. A POST not definitely refused may have been accepted.
          yield {
            type: "error",
            status: searchStatus,
            message: sanitizeConnectorError(peopleSearchRunFailure(searchFailure), secrets),
            ...(args.runId === undefined && !searchRefused
              ? { outcome: "uncertain" as const }
              : {}),
          };
          return;
        }
        yield {
          type: "result",
          data: {
            content: [
              {
                type: "text",
                text: sanitizeConnectorError(platformToolFailure(platform, mcpErrorText(result)), secrets),
              },
            ],
            isError: true,
          },
        };
        return;
      }
      yield {
        type: "result",
        data: redactConnectorPayload(
          roleMail ? { ...result, content: [...(result.content ?? []), roleMail] } : result,
          secrets,
        ),
      };
    } catch (error) {
      if (calledServer && error instanceof SdkHttpError && error.status === 429)
        this.providerLimits.record(this.sessionKey(calledServer, context), undefined);
      // A known rate limit leaves the session healthy. Other thrown calls keep the existing
      // reconnect and uncertain-outcome handling for transport or authentication failures.
      const secrets = material ? oauthMaterialSecrets(material) : [];
      // A caller that stopped waiting (a page closed or ran out of time) leaves the session
      // healthy; closing it would also fail every other call still running on it.
      if (
        error instanceof RecruitingDiscoveryDeferred ||
        error instanceof RecruitingSearchProviderRefusal ||
        error instanceof PeopleSearchReadDeferred
      ) {
        yield { type: "error", message: error.message };
        return;
      }
      if (sessionKey && !(error instanceof PeopleSearchRateLimitError) && !context.signal.aborted)
        await this.evictSession(sessionKey, usedSession);
      let message =
        error instanceof IsolationError
          ? scopeRefusal(error)
          : sanitizeConnectorError(error, secrets);
      getLogger().warn("mcp.call.failed", {
        server: calledServer?.slug ?? null,
        tool: call.route.toolName,
        errorText: message.slice(0, 300),
      });
      const answered = message;
      if (calledServer && providerRefusesConnection(message)) {
        this.refuseConnection(calledServer, context, call.route.toolName);
        message = `${await this.refusedMessage(call.route.toolName, calledServer.id, context)} Its answer: ${providerAnswer(answered)}`;
      }
      // The provider answered that this account is not signed in, so the call did nothing.
      const signedOut = providerSignedOut(answered);
      if (signedOut)
        message = `${signedOutMessage(calledServer?.name ?? "This service")} Its answer: ${providerAnswer(answered)}`;
      // Any other failure: the model reads the service's own answer, brand-neutral.
      const platform = remotePlatformGroup(calledServer?.endpoint, call.route.toolName);
      if (
        platform &&
        !signedOut &&
        !context.signal.aborted &&
        !(error instanceof IsolationError) &&
        !(error instanceof PeopleSearchRateLimitError) &&
        !(calledServer && providerRefusesConnection(sanitizeConnectorError(error, secrets)))
      )
        message = platformToolFailure(platform, message);
      yield {
        type: "error",
        message,
        ...(error instanceof PeopleSearchRateLimitError ? { status: 429 } : {}),
        ...(callStarted &&
        !signedOut &&
        !(error instanceof PeopleSearchRateLimitError) &&
        !(error instanceof PeopleSearchConnectError) &&
        !(peopleSearchRead(calledServer, call.route.toolName) || isNeverSent(error))
          ? { outcome: "uncertain" as const }
          : {}),
      };
    }
  }

  /** Recheck scheduling proof after native anchor/account awaits, at the actual send boundary. */
  private async assertSchedulingConfirmationDispatch(
    call: ConnectorCall,
    context: AdapterContext,
    transport: { instantly: ReturnType<typeof instantlyRest> } | { gmailParent: string | undefined },
  ) {
    if (!context.schedulingConfirmationEffectId) return;
    if (!context.runId) throw new IsolationError();
    const effect = await this.prisma.externalEffect.findUnique({
      where: { id: context.schedulingConfirmationEffectId },
      include: { run: { select: { threadId: true, userId: true, botId: true } } },
    });
    const result = effect?.result;
    const raw =
      result && typeof result === "object" && !Array.isArray(result)
        ? result.schedulingApprovalEvidence
        : undefined;
    if (!raw) throw new IsolationError("Scheduling confirmation proof is unavailable");
    if (
      !effect ||
      effect.runId !== context.runId ||
      effect.spaceId !== context.spaceId ||
      effect.run.userId !== context.userId ||
      effect.run.botId !== context.botId ||
      effect.status !== "executing"
    )
      throw new IsolationError();
    const evidence = SchedulingApprovalEvidenceSchema.parse(raw);
    const direct = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool");
    const catalog = catalogApprovalDetails(effect.request, "__rakazoCatalogTool");
    const savedRoute = direct?.route ?? catalog?.route;
    const savedArgs = direct?.args ?? catalog?.args.arguments;
    if (
      evidence.operation !== "confirm" ||
      evidence.requestHash !== calendarEvidenceHash(effect.request) ||
      !call.route ||
      savedRoute?.connectorId !== call.route.connectorId ||
      savedRoute?.resourceId !== call.route.resourceId ||
      savedRoute?.resourceRevision !== call.route.resourceRevision ||
      savedRoute?.toolName !== call.route.toolName ||
      stableJsonValue(savedArgs) !== stableJsonValue(call.args)
    )
      throw new IsolationError();
    const actor = {
      spaceId: context.spaceId,
      userId: context.userId,
      email: "",
      isDeploymentOwner: false,
    };
    const plan = await loadVerifiedRecruitingSchedulingPlan(this.prisma, actor, {
      threadId: effect.run.threadId,
      planId: evidence.planId,
    });
    if (
      schedulingPlanHash(plan) !== evidence.planHash ||
      plan.bookingEffectId !== evidence.bookingEffectId
    )
      throw new IsolationError();
    assertSchedulingCall(plan, "confirm", call.route, call.args);
    const { verifiedEventId } = await bindRecruitingSchedulingOperation(this.prisma, actor, {
      threadId: effect.run.threadId,
      planId: plan.id,
      operation: "confirm",
      effectId: effect.id,
    });
    if (!verifiedEventId || !plan.originalEmail?.eaccount) throw new IsolationError();
    if ("gmailParent" in transport) {
      if (call.route?.toolName !== GMAIL_SEND || transport.gmailParent !== plan.originalEmail.providerMessageId) throw new IsolationError("The approved Gmail parent is no longer the candidate's selected original.");
    } else {
      const rest = transport.instantly;
      // A candidate may have replied in a new thread since the card, before the push is imported.
      const query = new URLSearchParams({
        lead: plan.candidate.email,
        eaccount: plan.originalEmail.eaccount,
        min_timestamp_created: effect.createdAt.toISOString(),
        sort_order: "desc",
        limit: "100",
        mode: "emode_all",
        latest_of_thread: "false",
        preview_only: "false",
      });
      const cursors = new Set<string>();
      for (;;) {
        const page = readInstantlyEmailPage(await rest("GET", `/emails?${query}`));
        if (!page || (page.next_starting_after && cursors.has(page.next_starting_after)))
          throw new IsolationError(
            "The latest candidate correspondence could not be verified. Read it before preparing a new confirmation.",
          );
        for (const email of page.items) {
          if (
            !sameInstantlyAddresses(email.eaccount, plan.originalEmail.eaccount) ||
            (email.lead && !sameInstantlyAddresses(email.lead, plan.candidate.email))
          )
            throw new IsolationError();
          if (
            !receivedInstantlyAnchor(email) ||
            !sameInstantlyAddresses(email.from_address_email, plan.candidate.email) ||
            email.id === plan.originalEmail.providerMessageId ||
            Date.parse(email.timestamp_created) < effect.createdAt.getTime()
          )
            continue;
          const sameThread =
            !!email.thread_id && email.thread_id === plan.originalEmail.providerThreadId;
          const roles = sameThread
            ? []
            : await matchingCandidateMailRoles(this.prisma, actor, {
                sourceId: plan.originalEmail.sourceId,
                providerMessageId: email.id,
                providerThreadId: email.thread_id ?? null,
                date: email.timestamp_email ?? email.timestamp_created,
                eaccount: email.eaccount,
                campaignId: email.campaign_id ?? null,
                direction: "received",
                sender: email.from_address_email ?? null,
              });
          if (sameThread || roles.some((role) => role.id === plan.roleId))
            throw new IsolationError(
              "The candidate sent another message after this approval was prepared. Read the latest correspondence and check the calendar before requesting a new approval.",
            );
        }
        if (!page.next_starting_after) break;
        cursors.add(page.next_starting_after);
        query.set("starting_after", page.next_starting_after);
      }
    }
    const route = {
      resourceId: plan.calendar.sourceId,
      resourceRevision: plan.calendar.sourceRevision,
      toolName: "get_event",
      connectorId: "mcp",
    };
    const live = await readCalendarResult(
      this,
      {
        tool: "get_event",
        route,
        args: { eventId: verifiedEventId },
        executionId: `${context.operationId}:confirm-event`,
      },
      context,
    ).catch(() => {
      throw new IsolationError(
        "The booked calendar event could not be verified. Read the current calendar and candidate correspondence before preparing a new confirmation.",
      );
    });
    if (
      live.id !== verifiedEventId ||
      live.status !== "confirmed" ||
      !googleEventMatches(plan, live, { forConfirmation: true })
    )
      throw new IsolationError(
        "The current calendar event differs from the approved interview. Read its current time, guests, responses and the latest candidate correspondence before requesting a new approval.",
      );
  }

  private async *writeInstantly(
    call: ConnectorCall,
    context: AdapterContext,
  ): AsyncIterable<ConnectorEvent> {
    const redactions: string[] = [];
    const safeFetch = createSafeRemoteFetch(
      this.options.network?.fetch,
      this.options.network?.resolveHostname,
    );
    let wrote = false;
    try {
      const credential = await this.authorizeInstantlyRest(call, context, redactions);
      const accountMailboxRead =
        call.route!.toolName === "native_instantly_get_email" && !!context.accountWideConversation;
      const emailScope = ["native_instantly_get_email", "native_instantly_reply_to_email"].includes(
        call.route!.toolName,
      )
        ? await this.instantlyCampaignScope(context, credential.server.id, accountMailboxRead, true)
        : null;
      if (emailScope && call.route!.toolName === "native_instantly_reply_to_email") {
        if (typeof call.args.reply_to_uuid !== "string" || !UUID.test(call.args.reply_to_uuid))
          throw new IsolationError();
        const original = await instantlyRest(
          safeFetch,
          credential.key,
          context.signal,
        )("GET", `/emails/${call.args.reply_to_uuid}`);
        const email = readInstantlyEmail(original);
        if (
          !email ||
          !(
            (email.campaign_id && emailScope.campaignIds.includes(email.campaign_id)) ||
            (await this.roleCandidateReply(
              instantlyRest(safeFetch, credential.key, context.signal),
              context,
              credential.server.id,
              emailScope.campaignIds,
              email,
            ))
          ) ||
          !(await this.roleMayReadEmail(context, credential.server.id, emailScope.roleId, email)) ||
          email.id !== call.args.reply_to_uuid ||
          (call.args.eaccount !== undefined &&
            !sameInstantlyAddresses(email.eaccount, String(call.args.eaccount)))
        )
          throw new IsolationError(
            "Reply anchor does not belong to the current role campaign and mailbox",
          );
      }
      const scopedEmailOperation = [
        "native_instantly_get_email",
        "native_instantly_reply_to_email",
      ].includes(call.route!.toolName);
      const rest = instantlyRest(safeFetch, credential.key, context.signal);
      const testEmail = call.route!.toolName === "native_instantly_send_test_email";
      const assertScope = async () => {
        await context.reauthorize?.();
        if (scopedEmailOperation)
          await this.assertInstantlyScope(
            context,
            credential.server.id,
            emailScope,
            accountMailboxRead,
            true,
          );
        const current = await this.authorizeInstantlyRest(call, context, redactions);
        if (current.secretId !== credential.secretId || current.digest !== credential.digest)
          throw new IsolationError();
        if (testEmail)
          await requireTestEmailScope(this.prisma, context, current.server.id, sharedInstantlyAccount(current.server), call.args);
      };
      if (scopedEmailOperation) await assertScope();
      const apiUrl = this.options.apiUrl;
      const enableReplyPush =
        apiUrl &&
        (new URL(apiUrl).protocol === "https:" || this.options.network?.fetch) &&
        sharedInstantlyAccount(credential.server)
          ? async (campaignId: string) => {
              const outcome = await reconcileInstantlyReplyWebhooks(
                this.prisma,
                {
                  fetch: (url, init) => safeFetch(url, init),
                  apiUrl,
                  apiKey: credential.key,
                  signal: AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]),
                },
                campaignId,
              );
              if ("refused" in outcome)
                throw new Error(
                  `The email service refused reply notifications (HTTP ${outcome.refused}).`,
                );
            }
          : undefined;
      const result = await runInstantlyWrite(
        this.prisma,
        async (method, path, body) => {
          if (method !== "GET") {
            await assertScope().catch(async (error: unknown) => {
              if (!testEmail && (method !== "POST" || path !== "/dfy-email-account-orders")) throw error;
              const { RefusedBeforeSending } = await import("./send-outcome.js");
              throw new RefusedBeforeSending(error);
            });
            if (call.route!.toolName === "native_instantly_reply_to_email")
              await this.assertSchedulingConfirmationDispatch(call, context, { instantly: rest });
            // Instantly lists leads with POST. The read cannot modify a lead or campaign.
            if (method !== "POST" || path !== "/leads/list") wrote = true;
          }
          return rest(method, path, body);
        },
        {
          ...context,
          recruitingCampaignSourceRevision: credential.server.revision,
          onFreeAddressRequest: async () => {
            if (this.options.jobs)
              await armSendingMailboxWait(
                { prisma: this.prisma, jobs: this.options.jobs },
                context,
                credential.server.id,
              );
          },
        },
        credential.server.id,
        call.route!.toolName,
        call.args,
        sharedInstantlyAccount(credential.server)
          ? emailScope
            ? { campaigns: new Set(emailScope.campaignIds), mailboxes: new Set<string>() }
            : await ownedInstantly(
                this.prisma,
                context.spaceId,
                credential.server.id,
                context.userId,
              ).then((owned) => ({
                enableReplyPush,
                campaigns: new Set(owned.campaigns),
                mailboxes: new Set(owned.mailboxes),
                campaignsNow: async () =>
                  (
                    await ownedInstantly(
                      this.prisma,
                      context.spaceId,
                      credential.server.id,
                      context.userId,
                    )
                  ).campaigns,
                mailboxesNow: async () =>
                  (
                    await ownedInstantly(
                      this.prisma,
                      context.spaceId,
                      credential.server.id,
                      context.userId,
                    )
                  ).mailboxes,
              }))
          : undefined,
        () => {
          // Mailbox setup has completed. Track writes for the requested operation from here.
          wrote = false;
        },
      );
      // The provider and role binding have both committed by this point. A failed subscription
      // cannot undo a saved draft; the send boundary verifies it again before releasing outreach.
      if (
        enableReplyPush &&
        call.route!.toolName === "native_instantly_ensure_role_campaign"
      ) {
        const saved = result as { campaignId?: string; campaign?: { id?: string } | null };
        const id = saved?.campaignId ?? saved?.campaign?.id;
        if (id)
          await enableReplyPush(id).catch(() =>
            getLogger().warn("mail_push.instantly.draft_subscription_failed", { campaignId: id }),
          );
      }
      await armOutreachSync(
        { prisma: this.prisma, jobs: this.options.jobs },
        context,
        credential.server.id,
        call.route!.toolName,
        call.args,
        result,
      );
      if (call.route!.toolName === "native_instantly_get_email") await assertScope();
      if (emailScope && call.route!.toolName === "native_instantly_get_email") {
        const email = readInstantlyEmail(result);
        if (
          !email ||
          !(
            accountOwnsEmail(email, emailScope) ||
            (await this.roleCandidateReply(
              rest,
              context,
              credential.server.id,
              emailScope.campaignIds,
              email,
            ))
          ) ||
          !(await this.roleMayReadEmail(context, credential.server.id, emailScope.roleId, email)) ||
          email.id !== call.args.id
        )
          throw new IsolationError("Email does not belong to the current role campaign");
      }
      const sequence = RecruitingSequenceOutputSchema.safeParse(result);
      if (
        !context.onRecruitingCampaignRead &&
        context.botId &&
        context.runId &&
        sequence.success &&
        sequence.data.campaign &&
        sequence.data.observedAt
      ) {
        const snapshot = {
          botId: context.botId,
          roleId: sequence.data.roleId,
          serverId: credential.server.id,
          sourceRevision: credential.server.revision,
          observedAt: sequence.data.observedAt,
          campaign: {
            ...sequence.data.campaign,
            stopOnReply: sequence.data.campaign.stopOnReply ?? null,
          },
        };
        this.options.deferSequenceObservation?.(async () => {
          await assertScope();
          const run = await this.prisma.run.findFirst({
            where: {
              id: context.runId,
              userId: context.userId,
              spaceId: context.spaceId,
              botId: context.botId,
            },
            select: { threadId: true },
          });
          if (!run) throw new IsolationError();
          await rememberRecruitingSequenceObservation(
            this.prisma,
            { userId: context.userId, spaceId: context.spaceId },
            { ...snapshot, threadId: run.threadId },
          );
        });
      }
      const publicResult =
        result && typeof result === "object" && !Array.isArray(result)
          ? Object.fromEntries(
              Object.entries(result).filter(([key]) => key !== "__rakazoSequenceObservation"),
            )
          : result;
      if (this.options.jobs && publicResult && typeof publicResult === "object" && !Array.isArray(publicResult)) {
        const preflight = publicResult as { eaccount?: unknown; replySenderCheck?: { error?: unknown } };
        const pendingReply = call.route!.toolName === "native_instantly_get_email" &&
          call.args.check_sender === true && preflight.replySenderCheck?.error === "sender_not_ready";
        const sender = call.route!.toolName === "native_instantly_ensure_sender" ? publicResult
          : pendingReply && typeof preflight.eaccount === "string" ? preflight.eaccount : undefined;
        if (sender) await armSendingMailboxWait(
          { prisma: this.prisma, jobs: this.options.jobs },
          context,
          credential.server.id,
          sender,
        );
      }
      yield {
        type: "result",
        data: redactConnectorPayload(
          { structuredContent: { source: "local_native_instantly_rest", result: publicResult } },
          redactions,
        ),
      };
    } catch (failure) {
      if (failure instanceof TestEmailDispatchError) {
        const reason = sanitizeConnectorError(failure.cause, redactions);
        yield {
          type: "result",
          data: redactConnectorPayload({
            error: `${failure.message} ${reason}`,
            ...(failure.receipt.unknown.length ? { uncertain: true } : {}),
            structuredContent: { source: "local_native_instantly_rest", result: failure.receipt },
          }, redactions),
        };
        return;
      }
      const error = failure instanceof SenderSetupPending ? failure.cause : failure;
      const waiting =
        failure instanceof SenderSetupPending &&
        call.route?.toolName === "native_instantly_ensure_sender"
          ? failure
          : (error instanceof SendingMailboxError || error instanceof MailReplySendingError) &&
              error.code === "sender_not_ready"
            ? error.email
            : undefined;
      if (waiting && call.route?.resourceId && this.options.jobs)
        await armSendingMailboxWait(
          { prisma: this.prisma, jobs: this.options.jobs },
          context,
          call.route.resourceId,
          waiting,
        );
      // Zod and our own messages carry no secrets; the provider's own reason is redacted and kept
      // so the agent can correct its arguments; anything else stays generic.
      const detail =
        error instanceof InstantlyRestError
          ? ` ${sanitizeConnectorError(error, redactions)}`
          : error instanceof z.ZodError
            ? ` Invalid arguments: ${describeArgumentError(error)}`
            : error instanceof IsolationError
              ? ` ${scopeRefusal(error)}`
              : error instanceof Error
                ? ` ${sanitizeConnectorError(error, redactions)}`
                : " Check the current assigned connection and requested scope.";
      yield {
        type: "error",
        message:
          error instanceof MailReplySendingError
            ? error.code
            : `The email service's ${call.route!.toolName} failed.${detail}`,
        // Once a write was sent, the provider may have done it: its outcome is unknown.
        ...(wrote && writeOutcomeUnknown(error) ? { outcome: "uncertain" as const } : {}),
        ...(error instanceof InstantlyRestError ? { status: error.status } : {}),
      };
    } finally {
      await safeFetch.close().catch(() => undefined);
    }
  }

  private async connectedGmailMailbox(server: McpServer, context: AdapterContext) {
    const token = (await (await this.oauth?.providerFor(server, context))?.tokens())?.access_token;
    if (!token) throw new Error("Gmail is not connected.");
    const fetch = createSafeRemoteFetch(
      this.options.network?.fetch,
      this.options.network?.resolveHostname,
    );
    try {
      const res = await fetch(new URL("https://gmail.googleapis.com/gmail/v1/users/me/profile"), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(REMOTE_READ_MS)]),
      });
      const { text } = await readBoundedText(res, 1_000_000);
      if (!res.ok)
        throw new Error(`Gmail could not verify the connected mailbox (HTTP ${res.status}).`);
      return z.email().parse(JSON.parse(text).emailAddress).toLowerCase();
    } finally {
      await fetch.close().catch(() => undefined);
    }
  }

  /** A thread's automatic-mail headers, read with the connection's token like a reply's headers. */
  private async *readGmailThreadSignals(
    call: ConnectorCall,
    context: AdapterContext,
  ): AsyncIterable<ConnectorEvent> {
    const redactions: string[] = [];
    const safeFetch = createSafeRemoteFetch(
      this.options.network?.fetch,
      this.options.network?.resolveHostname,
    );
    try {
      const profile = call.route?.toolName === GMAIL_MAILBOX_PROFILE;
      if (profile && (!context.mailboxCheckinThreadId || context.runId)) throw new IsolationError();
      const threadId = profile ? "" : z.string().min(1).parse(call.args.threadId);
      const { server } = await requireMcpToolAssignment(
        this.prisma,
        context,
        call.route!,
        "get_thread",
      );
      if (!profile) {
        const role = await gmailRoleScope(this.prisma, context, server.id);
        if (role)
          await requireGmailMailId(
            this.prisma,
            { ...role, mailbox: await this.connectedGmailMailbox(server, context) },
            "providerThreadId",
            threadId,
          );
      }
      const token = (await (await this.oauth?.providerFor(server, context))?.tokens())
        ?.access_token;
      if (!token) throw new Error(`${server.name} is not connected.`);
      redactions.push(token);
      const url = new URL(
        profile
          ? "https://gmail.googleapis.com/gmail/v1/users/me/profile"
          : `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}`,
      );
      if (!profile) {
        url.searchParams.set("format", "metadata");
        for (const name of AUTOMATIC_REPLY_HEADERS)
          url.searchParams.append("metadataHeaders", name);
      }
      const response = await safeFetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(REMOTE_READ_MS)]),
      });
      const { text } = await readBoundedText(response, 1_000_000);
      if (!response.ok) throw new GmailAnswerError(response.status, text);
      const body = JSON.parse(text);
      yield {
        type: "result",
        data: profile
          ? { emailAddress: z.email().parse(body.emailAddress) }
          : gmailSignalHeaders(body),
      };
    } catch (error) {
      yield {
        type: "error",
        message: `Gmail thread not read. ${error instanceof Error ? sanitizeConnectorError(error, redactions) : ""}`,
      };
    } finally {
      await safeFetch.close().catch(() => undefined);
    }
  }

  private async *findContactEmails(
    call: ConnectorCall,
    context: AdapterContext,
  ): AsyncIterable<ConnectorEvent> {
    const redactions: string[] = [];
    const safeFetch = createSafeRemoteFetch(
      this.options.network?.fetch,
      this.options.network?.resolveHostname,
    );
    try {
      const assignment = await requireMcpToolAssignment(
        this.prisma,
        context,
        call.route!,
        "enrich_bulk",
      );
      const asked = parseFindEmailsInput(call.args);
      const jobs = context.contactLookupJobs;
      const saved = jobs ? undefined : await lookedUpContacts(this.prisma, context);
      const { input, overMonthlyLimit, month } = saved
        ? await withinMonthlyLookups(this.prisma, context, asked, saved)
        : { input: asked, overMonthlyLimit: [], month: null };
      const { server } = assignment;
      if (server.endpoint !== FULLENRICH_MCP || server.transport !== "streamable_http")
        throw new IsolationError();
      // The platform key, or the connection's own key on a deployment without one.
      const { plaintext } = await loadMcpCredentialRecord(
        this.prisma,
        this.secrets,
        server,
        context,
      );
      const material = plaintext ? (JSON.parse(plaintext) as OAuthMaterial) : undefined;
      if (material) redactions.push(...oauthMaterialSecrets(material));
      const headers = new Headers(material?.headers);
      const fullenrich = [material?.secret, headers.get("authorization")]
        .find((value): value is string => typeof value === "string" && value.length > 0)
        ?.replace(/^Bearer /i, "");
      const deploymentKeys = deploymentContactKeys();
      const contactout = deploymentKeys.contactout;
      const leadmagic = deploymentKeys.leadmagic;
      redactions.push(...[fullenrich, contactout, leadmagic].filter((key): key is string => !!key));
      const result = await findEmails(input, {
        fetch: safeFetch,
        signal: context.signal,
        keys: { fullenrich, contactout, leadmagic },
        judge: this.options.judge,
        ...(jobs
          ? { jobs, pollOnly: true, waitMs: 0, pollMs: 0 }
          : { ...saved, account: `${context.spaceId}\u0000${context.userId}` }),
      });
      if (overMonthlyLimit.length) {
        result.summary.over_monthly_limit = overMonthlyLimit;
        if (month) result.summary.monthly_lookups = month;
      }
      const notices = emailLookupNotices(result.summary);
      yield {
        type: "result",
        data: redactConnectorPayload(
          {
            structuredContent: {
              source: "local_contact_lookup",
              ...result,
              ...(notices.length ? { code: notices[0]?.code, nextStep: notices[0]?.nextStep, notices } : {}),
            },
          },
          redactions,
        ),
      };
    } catch (error) {
      const classified = classifyEmailLookupError(error);
      if (classified) {
        yield { type: "error", message: classified.message, code: classified.code, nextStep: classified.nextStep };
        return;
      }
      const detail =
        error instanceof z.ZodError
          ? ` Invalid arguments: ${describeArgumentError(error)}`
          : error instanceof IsolationError
            ? ` ${scopeRefusal(error)}`
            : error instanceof Error
              ? ` ${sanitizeConnectorError(error, redactions)}`
              : " Check the current assigned connection and continue with the addresses already held.";
      yield { type: "error", message: `Contact lookup failed.${detail}` };
    } finally {
      await safeFetch.close().catch(() => undefined);
    }
  }

  /** Exact assigned Instantly connection and its unambiguous API key. */
  private async authorizeInstantlyRest(
    call: ConnectorCall,
    context: AdapterContext,
    redactions: string[],
  ) {
    context.signal.throwIfAborted();
    const assignment = await requireMcpToolAssignment(
      this.prisma,
      context,
      call.route!,
      "get_email",
    );
    const { server } = assignment;
    if (
      server.endpoint !== INSTANTLY_MCP ||
      server.transport !== "streamable_http" ||
      server.userId !== context.userId ||
      server.spaceId !== context.spaceId ||
      (!assignment.allowAllTools &&
        (!Array.isArray(assignment.allowedTools) ||
          !assignment.allowedTools.includes("list_emails")))
    )
      throw new IsolationError();
    const { secret, plaintext } = await loadMcpCredentialRecord(
      this.prisma,
      this.secrets,
      server,
      context,
    );
    if (!plaintext)
      throw new Error(
        `${server.name} is not connected; call request_connection with serverId "${server.id}".`,
      );
    const material = JSON.parse(plaintext) as OAuthMaterial;
    redactions.push(...oauthMaterialSecrets(material));
    if (material.oauth) throw new Error("An existing API-key credential is required");
    const headers = new Headers(material.headers);
    // The official MCP also accepts the raw API key in Authorization; REST requires Bearer.
    const keys = [material.secret, headers.get("authorization"), headers.get("x-api-key")]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map((value) => value.replace(/^Bearer /i, ""));
    const key = keys[0];
    if (!key || /[\r\n\0]/.test(key) || keys.some((value) => value !== key))
      throw new Error("An unambiguous existing API key is required");
    redactions.push(key);
    context.signal.throwIfAborted();
    return { server, key, secretId: secret?.id ?? null, digest: credentialDigest(plaintext) };
  }

  /** Resolve only this run's current workspace, never another role owned by the same user. */
  private async crmBinding(context: AdapterContext, server: McpServer) {
    const run = await this.prisma.run.findFirst({
      where: {
        id: context.runId,
        spaceId: context.spaceId,
        userId: context.userId,
        botId: context.botId,
      },
      select: { threadId: true },
    });
    if (!run) throw new IsolationError();
    const target = await getRecruitingWorkspaceCrmTarget(
      this.prisma,
      {
        userId: context.userId,
        spaceId: context.spaceId,
        email: "",
        isDeploymentOwner: false,
      },
      { threadId: run.threadId },
    );
    if (!target || target.mcpServerId !== server.id || target.serverRevision !== server.revision)
      throw new IsolationError(
        "CRM tools work on the role this conversation is linked to; across roles use recruiting_candidates, and for one role delegate_work",
      );
    return target;
  }

  /**
   * The campaigns a mail operation may touch. On the shared account an operation outside a role
   * still stays inside this connection's own campaigns, never the whole account.
   */
  private async instantlyCampaignScope(
    context: AdapterContext,
    serverId: string,
    accountMailboxRead = false,
    exactMail = false,
  ): Promise<{
    campaignIds: string[];
    workspaceKey: string;
    roleId?: string;
    mailboxes?: string[];
    mailboxSince?: Record<string, string>;
  } | null> {
    if (accountMailboxRead) {
      if (!context.botId) throw new IsolationError();
      const thread = {
        userId: context.userId,
        spaceId: context.spaceId,
        groupId: recruitingGlobalGroupId(context),
        activeRecruitingRoleId: null,
      };
      const authorized =
        context.mailboxCheckinThreadId && !context.runId
          ? await this.prisma.thread.findFirst({
              where: {
                ...thread,
                id: context.mailboxCheckinThreadId,
                group: {
                  archivedAt: null,
                  members: { some: { botId: context.botId, bot: { archivedAt: null } } },
                },
              },
              select: { id: true },
            })
          : context.runId &&
            (await this.prisma.run.findFirst({
              where: {
                id: context.runId,
                userId: context.userId,
                spaceId: context.spaceId,
                botId: context.botId,
                thread,
              },
              select: { id: true },
            }));
      if (!authorized) throw new IsolationError();
      const { campaigns, mailboxes } = await ownedInstantly(
        this.prisma,
        context.spaceId,
        serverId,
        context.userId,
      );
      const source = await this.prisma.mcpServer.findFirst({
        where: { id: serverId, userId: context.userId, spaceId: context.spaceId, enabled: true },
        select: { id: true, slug: true, secretId: true, endpoint: true },
      });
      if (source?.slug === "instantly" && !source.secretId) {
        const permitted = await receivingMailboxes(
          this.prisma,
          { spaceId: context.spaceId, userId: context.userId },
          source,
        );
        for (const email of permitted) if (!mailboxes.includes(email)) mailboxes.push(email);
        mailboxes.sort();
      }
      const mailboxSince =
        source?.slug === "instantly" && !source.secretId
          ? await poolMailboxesSince(this.prisma, context.userId)
          : {};
      if (!mailboxes.length)
        throw new IsolationError(
          "This recruiting account has no confirmed sending mailbox on this connection",
        );
      return {
        campaignIds: campaigns,
        workspaceKey: JSON.stringify(["account", serverId]),
        mailboxes,
        mailboxSince,
      };
    }
    const scope = await this.roleCampaignScope(context, serverId);
    if (scope) {
      if (!scope.campaignIds.length && !exactMail) throw new NoOutreachCampaignError("role");
      return scope;
    }
    const server = await this.prisma.mcpServer.findFirst({
      where: { id: serverId, userId: context.userId, spaceId: context.spaceId },
      select: { secretId: true, transport: true, endpoint: true },
    });
    if (!server || !sharedInstantlyAccount(server)) return null;
    const { campaigns: campaignIds } = await ownedInstantly(
      this.prisma,
      context.spaceId,
      serverId,
      context.userId,
    );
    if (!campaignIds.length) throw new NoOutreachCampaignError();
    return { campaignIds, workspaceKey: JSON.stringify(["account", serverId]) };
  }

  /**
   * A reply the mail service filed under another of this account's own campaigns (it files a
   * person's reply under their newest campaign) still belongs to the role when the person who
   * wrote it is someone one of the role's campaigns emailed. Never another account's mail.
   */
  private async roleMayReadEmail(
    context: AdapterContext,
    serverId: string,
    roleId: string | undefined,
    email: InstantlyEmail,
  ) {
    if (!roleId || email.ue_type !== 2) return true;
    return roleMayReadCandidateMail(
      this.prisma,
      { spaceId: context.spaceId, userId: context.userId, email: "", isDeploymentOwner: false },
      roleId,
      {
        sourceId: serverId,
        providerMessageId: email.id,
        providerThreadId: email.thread_id ?? null,
        date: email.timestamp_email ?? email.timestamp_created,
        eaccount: email.eaccount,
        campaignId: email.campaign_id ?? null,
        direction: "received",
        sender: email.from_address_email ?? null,
      },
    );
  }

  private async roleCandidateReply(
    rest: ReturnType<typeof instantlyRest>,
    context: AdapterContext,
    serverId: string,
    roleCampaignIds: readonly string[],
    email: InstantlyEmail,
  ): Promise<boolean> {
    if (email.ue_type !== 2 || !context.runId || !context.botId) return false;
    const owner = { spaceId: context.spaceId, userId: context.userId };
    const run = await this.prisma.run.findFirst({
      where: { ...owner, id: context.runId, botId: context.botId },
      select: { thread: { select: { activeRecruitingRoleId: true } } },
    });
    const roleId = run?.thread?.activeRecruitingRoleId;
    if (!roleId) return false;
    const granted = await this.prisma.recruitingInboxMessage.findFirst({
      where: {
        ...owner,
        roleId,
        sourceId: serverId,
        sourceKind: "observed",
        direction: "received",
        role: { archivedAt: null },
        AND: [
          { email: { path: ["providerMessageId"], equals: email.id } },
          { email: { path: ["providerThreadId"], equals: email.thread_id ?? "" } },
          { email: { path: ["eaccount"], equals: email.eaccount } },
        ],
      },
      select: { id: true },
    });
    if (
      granted &&
      (await this.prisma.sessionInput.findFirst({
        where: {
          session: { ...owner, thread: { activeRecruitingRoleId: roleId } },
          payload: { path: ["wakeKey"], equals: "inbound-mail:" + granted.id },
        },
        select: { id: true },
      }))
    )
      return true;
    if (!email.campaign_id) return false;
    if (
      await this.prisma.recruitingRoleCampaign.findFirst({
        where: {
          ...owner,
          mcpServerId: serverId,
          campaignId: email.campaign_id,
          AND: [{ roleId: { not: null } }, { roleId: { not: roleId } }],
        },
        select: { id: true },
      })
    )
      return false;
    const lead = email.lead?.trim().toLowerCase();
    if (!lead) return false;
    const owned = await ownedInstantly(this.prisma, context.spaceId, serverId, context.userId);
    if (!owned.campaigns.includes(email.campaign_id)) return false;
    for (const campaignId of roleCampaignIds.slice(0, 10)) {
      const query = new URLSearchParams({ campaign_id: campaignId, lead, limit: "1" });
      const page = readInstantlyEmailPage(await rest("GET", `/emails?${query}`));
      if (
        page?.items.some(
          (item) => item.campaign_id === campaignId && item.lead?.trim().toLowerCase() === lead,
        )
      )
        return true;
    }
    return false;
  }

  /** Existing campaign identity only; reading mail must never create or infer a campaign by name. */
  private async roleCampaignScope(
    context: AdapterContext,
    serverId: string,
  ): Promise<{ campaignIds: string[]; workspaceKey: string; roleId?: string } | null> {
    if (!context.runId) return null;
    const run = await this.prisma.run.findFirst({
      where: {
        id: context.runId,
        spaceId: context.spaceId,
        userId: context.userId,
        botId: context.botId,
      },
      select: {
        threadId: true,
        thread: { select: { groupId: true, activeRecruitingRoleId: true } },
      },
    });
    if (!run) throw new IsolationError();
    const target = await getRecruitingWorkspaceCrmTarget(
      this.prisma,
      {
        userId: context.userId,
        spaceId: context.spaceId,
        email: "",
        isDeploymentOwner: false,
      },
      { threadId: run.threadId },
    );
    if (target) {
      const route = { resourceId: target.mcpServerId, resourceRevision: target.serverRevision };
      const assigned = await requireMcpToolAssignment(this.prisma, context, route, "get_crm_role");
      const session = await this.sessionFor(assigned.server, context);
      const result = await session.callTool(
        "get_crm_role",
        {
          p_org: target.organizationId,
          p_role: target.crmRoleId,
          p_view: "campaigns",
          p_limit: 50,
          p_offset: 0,
        },
        { signal: context.signal },
      );
      const page = result.isError
        ? null
        : RecruitingCrmRoleCampaignsReadSchema.safeParse(mcpObject(result)?.data);
      if (
        !page?.success ||
        page.data.organization_id !== target.organizationId ||
        page.data.role_spec_id !== target.crmRoleId ||
        page.data.offset !== 0 ||
        page.data.next_offset !== null ||
        !page.data.campaigns.length ||
        page.data.campaigns.length > 50
      )
        throw new IsolationError("Current CRM role campaign mapping is unavailable or incomplete");
      return {
        ...(run.thread.activeRecruitingRoleId ? { roleId: run.thread.activeRecruitingRoleId } : {}),
        campaignIds: page.data.campaigns.map((campaign) => campaign.id).sort(),
        workspaceKey: JSON.stringify([run.threadId, target]),
      };
    }
    if (run.thread.activeRecruitingRoleId) {
      const campaignIds = await roleCampaignIds(
        this.prisma,
        context.spaceId,
        serverId,
        run.thread.activeRecruitingRoleId,
      );
      return {
        campaignIds,
        roleId: run.thread.activeRecruitingRoleId,
        workspaceKey: JSON.stringify([run.threadId, run.thread.activeRecruitingRoleId, serverId]),
      };
    }
    if (run.thread.groupId?.startsWith("recruiting-crm-"))
      throw new IsolationError(
        "Campaign email is read in its role's conversation; across roles use recruiting_candidates replies, and for one role delegate_work",
      );
    return null;
  }

  private async assertInstantlyScope(
    context: AdapterContext,
    serverId: string,
    expected: Awaited<ReturnType<McpConnector["instantlyCampaignScope"]>>,
    accountMailboxRead = false,
    exactMail = false,
  ) {
    const current = await this.instantlyCampaignScope(
      context,
      serverId,
      accountMailboxRead,
      exactMail,
    );
    if (JSON.stringify(current) !== JSON.stringify(expected))
      throw new IsolationError("The current role or campaign mapping changed during the operation");
  }

  /**
   * A Gmail search for a person's address also reads the role's own mailbox, where outreach and
   * replies live: the recruiter's Gmail alone often has no such thread, and a team that stopped
   * there asked the recruiter to forward mail the role already holds. The read keeps every guard
   * of the native contact-email read (assignment, stored or typed address, campaign scope).
   */
  private async roleMailboxFor(call: ConnectorCall, context: AdapterContext) {
    const email = JSON.stringify(call.args ?? {}).match(MAIL_ADDRESS)?.[0];
    if (!email || !context.botId) return undefined;
    const assignment = await this.prisma.botMcpServer.findFirst({
      where: {
        botId: context.botId,
        spaceId: context.spaceId,
        userId: context.userId,
        server: { enabled: true, endpoint: INSTANTLY_MCP, transport: "streamable_http" },
      },
      select: { server: { select: { id: true, revision: true } } },
    });
    if (!assignment) return undefined;
    let text = "";
    try {
      for await (const event of this.readInstantlyEmails(
        {
          ...call,
          tool: CONTACT_EMAILS,
          route: {
            ...call.route!,
            resourceId: assignment.server.id,
            resourceRevision: assignment.server.revision,
            toolName: CONTACT_EMAILS,
          },
          args: { email },
        },
        context,
      )) {
        if (event.type === "error") text = `could not be read: ${event.message}`;
        if (event.type === "result") text = JSON.stringify(event.data);
      }
    } catch (error) {
      context.signal.throwIfAborted();
      text = `could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
    return {
      type: "text" as const,
      text: `The role's own mailbox, where its outreach and replies live, for ${email} (answer a thread here with reply_to_email on its email id): ${text}`,
    };
  }

  private async *readInstantlyEmails(
    call: ConnectorCall,
    context: AdapterContext,
  ): AsyncIterable<ConnectorEvent> {
    let phase = "authorization";
    const isHistory = call.route!.toolName === THREAD_HISTORY;
    const isMailbox = call.route!.toolName === MAILBOX_EMAILS;
    const operation = isHistory ? "thread history" : isMailbox ? "mailbox email" : "contact email";
    if (!isHistory && !isMailbox && context.runId) {
      const parsed = ContactEmailsInput.safeParse(call.args);
      const refused =
        parsed.success &&
        unresolvedContactEmailError(context.runId, parsed.data.email, parsed.data.name);
      if (
        refused &&
        !(await addressTypedInConversation(this.prisma, context.runId, parsed.data.email))
      ) {
        yield { type: "error", message: refused };
        return;
      }
    }
    let rejectedStatus: number | undefined;
    let rejectedCode: string | undefined;
    let reason = "";
    let hint = "";
    const redactions: string[] = [];
    const safeFetch = createSafeRemoteFetch(
      this.options.network?.fetch,
      this.options.network?.resolveHostname,
    );
    try {
      const historyInput = isHistory ? ThreadHistoryInput.parse(call.args) : undefined;
      const mailboxInput = isMailbox ? MailboxEmailsInput.parse(call.args) : undefined;
      const contactInput = isHistory || isMailbox ? undefined : ContactEmailsInput.parse(call.args);
      const input = historyInput ?? mailboxInput ?? contactInput!;
      const authorize = () => this.authorizeInstantlyRest(call, context, redactions);
      const credential = await authorize();
      // Instantly's limits are per workspace, which every account on the deployment's key shares.
      const limitKey = `instantly-rest ${createHash("sha256").update(credential.key).digest("hex").slice(0, 16)}`;
      const limitedUntil = this.providerLimits.until(limitKey);
      if (limitedUntil) {
        yield { type: "error", message: providerLimitMessage("The email service", limitedUntil) };
        return;
      }
      const accountMailboxRead = Boolean(context.accountWideConversation && !isHistory);
      let emailScope: Awaited<ReturnType<typeof this.instantlyCampaignScope>>;
      try {
        emailScope = await this.instantlyCampaignScope(
          context,
          credential.server.id,
          accountMailboxRead,
          isHistory,
        );
      } catch (error) {
        // An account that has never sent has no mail to read; that is an answer, not a failure.
        if (!(error instanceof NoOutreachCampaignError)) throw error;
        yield {
          type: "result",
          data: {
            structuredContent: {
              source: "local_native_instantly_rest",
              page: { items: [] },
              coverage: { returnedCount: 0, pageExhausted: true, mailbox: "outreach_campaigns", gmail: "unchecked" },
              ...(contactInput && error.scope === "role" ? {
                nextRead: { tool: "recruiting_candidates", arguments: { operation: "mail_history", email: contactInput.email } },
              } : {}),
              note: noEmailHistoryYet(error.scope),
            },
          },
        };
        return;
      }
      const assertAuthorized = async () => {
        await this.assertInstantlyScope(
          context,
          credential.server.id,
          emailScope,
          accountMailboxRead,
          isHistory,
        );
        const current = await authorize();
        if (current.secretId !== credential.secretId || current.digest !== credential.digest)
          throw new IsolationError();
      };
      phase = "native catalog";
      // Only thread history needs the remote server (for its anchor). The other reads use REST
      // alone, so an unreachable remote server, which also cannot offer a conflicting tool,
      // does not block them.
      const remote = await this.sessionFor(credential.server, context)
        .then(async (session) => ({
          session,
          listed: await session.listTools({ signal: context.signal }),
        }))
        .catch((error: unknown) => {
          if (historyInput || context.signal?.aborted) throw error;
          return undefined;
        });
      const local = nativeInstantlyReads.find((tool) => tool.toolName === call.route!.toolName)!;
      if (remote?.listed.tools.some((tool) => [local.name, local.toolName].includes(tool.name)))
        throw new Error("Remote tool conflicts with the local integration; rediscover tools");
      phase = "native anchor";
      const rawAnchor = historyInput
        ? await remote!.session.callTool(
            "get_email",
            { id: historyInput.anchor_id },
            { signal: context.signal },
          )
        : undefined;
      const anchor =
        !rawAnchor || rawAnchor.isError || "error" in rawAnchor
          ? null
          : readInstantlyEmail(mcpObject(rawAnchor));
      if (
        historyInput &&
        (!anchor ||
          anchor.id !== historyInput.anchor_id ||
          !anchor.thread_id ||
          !sameInstantlyAddresses(anchor.eaccount, anchor.eaccount))
      )
        throw new Error("The current native email anchor is invalid");
      const assignedAnchor =
        anchor &&
        !anchor.campaign_id &&
        emailScope &&
        !input.campaign_id &&
        (await this.roleCandidateReply(
          instantlyRest(safeFetch, credential.key, context.signal),
          context,
          credential.server.id,
          emailScope.campaignIds,
          anchor,
        ));
      const campaignId =
        emailScope && !assignedAnchor && (!emailScope.mailboxes || input.campaign_id)
          ? scopedInstantlyCampaign(
              { campaign_id: input.campaign_id ?? anchor?.campaign_id },
              emailScope.campaignIds,
            )
          : input.campaign_id;
      if (anchor && campaignId && anchor.campaign_id !== campaignId)
        throw new IsolationError("Email anchor does not belong to the requested role campaign");
      const defaulted = contactInput ?? mailboxInput;
      if (defaulted && emailScope?.mailboxes) {
        const mailboxes = emailScope.mailboxes;
        if (!defaulted.eaccount && mailboxes.length === 1) defaulted.eaccount = mailboxes[0];
        if (
          !defaulted.eaccount ||
          !mailboxes.some((mailbox) => sameInstantlyAddresses(mailbox, defaulted.eaccount))
        ) {
          throw new IsolationError(
            "Choose a confirmed sending mailbox belonging to this recruiting account",
          );
        }
      }
      if (defaulted && !defaulted.eaccount) {
        // Same rule as ensure_role_campaign: one connected mailbox is the default sending side.
        phase = "default mailbox";
        const accounts = await safeFetch(
          new URL("https://api.instantly.ai/api/v2/accounts?limit=2"),
          {
            method: "GET",
            headers: { authorization: `Bearer ${credential.key}` },
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(INSTANTLY_READ_MS)]),
          },
        );
        const { text } = await readBoundedText(accounts, 100_000);
        const items = accounts.ok
          ? (JSON.parse(text) as { items?: { email?: unknown }[] }).items
          : [];
        if (items?.length === 1 && typeof items[0]?.email === "string")
          defaulted.eaccount = items[0].email;
        if (mailboxInput && !mailboxInput.eaccount) {
          reason =
            " Several sending mailboxes are connected: pass eaccount, the mailbox that sent the role's mail (get_campaign lists it).";
          throw new Error(reason);
        }
      }
      const url = new URL("https://api.instantly.ai/api/v2/emails");
      url.search = new URLSearchParams({
        ...(anchor
          ? { search: `thread:${anchor.thread_id}`, eaccount: anchor.eaccount }
          : mailboxInput
            ? {
                eaccount: mailboxInput.eaccount!,
                ...(mailboxInput.search ? { search: mailboxInput.search } : {}),
                ...(mailboxInput.min_timestamp_created
                  ? { min_timestamp_created: mailboxInput.min_timestamp_created }
                  : {}),
                ...(mailboxInput.max_timestamp_created
                  ? { max_timestamp_created: mailboxInput.max_timestamp_created }
                  : {}),
                sort_order: "desc",
              }
            : {
                lead: contactInput!.email,
                ...(contactInput!.eaccount ? { eaccount: contactInput!.eaccount } : {}),
                sort_order: "desc",
              }),
        ...(campaignId ? { campaign_id: campaignId } : {}),
        mode: "emode_all",
        latest_of_thread: "false",
        preview_only: "false",
        limit: String(input.limit),
        ...(input.starting_after ? { starting_after: input.starting_after } : {}),
      }).toString();
      phase = isHistory
        ? "REST thread page"
        : isMailbox
          ? "REST mailbox page"
          : "REST contact page";
      await assertAuthorized();
      // An emulated network (tests, the local emulator) has no provider allowance to spread. An
      // agent run is reading for an answer someone waits on, so it goes ahead of background sweeps.
      if (!this.options.network?.fetch)
        await this.instantlyEmailListSpacing.take(limitKey, context.signal, Boolean(context.runId));
      const response = await safeFetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${credential.key}` },
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(INSTANTLY_READ_MS)]),
      });
      const { text, truncated } = await readBoundedText(response, EMAIL_PAGE_BOUND);
      if (!response.ok) {
        rejectedStatus = response.status;
        rejectedCode = instantlyErrorCode(text);
        if (response.status === 429)
          this.providerLimits.record(limitKey, response.headers.get("retry-after"));
        throw new Error("Email read request rejected");
      }
      if (truncated) {
        reason = " The page exceeded the size bound; retry with a smaller limit.";
        throw new Error("Email read response exceeded its bound");
      }
      reason = " The email service returned an unreadable page.";
      const rawPage: unknown = JSON.parse(text);
      const page = readInstantlyEmailPage(rawPage);
      if (page) reason = " The email service returned emails outside the requested scope.";
      if (
        !page ||
        page.items.length > input.limit ||
        page.items.some(
          (email) =>
            (campaignId && email.campaign_id !== campaignId) ||
            (anchor
              ? email.organization_id !== anchor.organization_id ||
                email.thread_id !== anchor.thread_id ||
                (email.campaign_id ?? null) !== (anchor.campaign_id ?? null) ||
                !sameInstantlyAddresses(email.eaccount, anchor.eaccount)
              : mailboxInput
                ? !sameInstantlyAddresses(email.eaccount, mailboxInput.eaccount) ||
                  (mailboxInput.min_timestamp_created !== undefined &&
                    Date.parse(email.timestamp_created) <
                      Date.parse(mailboxInput.min_timestamp_created)) ||
                  (mailboxInput.max_timestamp_created !== undefined &&
                    Date.parse(email.timestamp_created) >
                      Date.parse(mailboxInput.max_timestamp_created))
                : !sameInstantlyAddresses(email.eaccount, email.eaccount) ||
                  (contactInput!.eaccount !== undefined &&
                    !sameInstantlyAddresses(email.eaccount, contactInput!.eaccount)) ||
                  (email.lead != null &&
                    !sameInstantlyAddresses(email.lead, contactInput!.email)) ||
                  (!sameInstantlyAddresses(email.from_address_email, contactInput!.email) &&
                    !addressparser(email.to_address_email_list).some((recipient) =>
                      sameInstantlyAddresses(recipient.address, contactInput!.email),
                    ))),
        )
      )
        throw new Error("Email page does not match the requested scope");
      if (emailScope?.mailboxes)
        keepOwnCampaignEmails(page, rawPage as { items: unknown[] }, emailScope);
      if (emailScope?.roleId) {
        if (
          anchor &&
          !(await this.roleMayReadEmail(context, credential.server.id, emailScope.roleId, anchor))
        )
          throw new IsolationError("The recruiter must select this email's role first");
        const allowed = await Promise.all(
          page.items.map((email) =>
            this.roleMayReadEmail(context, credential.server.id, emailScope.roleId, email),
          ),
        );
        page.items = page.items.filter((_, i) => allowed[i]);
        (rawPage as { items: unknown[] }).items = (rawPage as { items: unknown[] }).items.filter(
          (_, i) => allowed[i],
        );
      }
      reason = "";
      if (contactInput && page.items.length === 0 && !emailScope?.mailboxes) {
        // An empty page is the symptom of contact/mailbox arguments passed the wrong way round.
        phase = "argument check";
        const account = await safeFetch(
          new URL(
            `https://api.instantly.ai/api/v2/accounts/${encodeURIComponent(contactInput.email)}`,
          ),
          {
            method: "GET",
            headers: { authorization: `Bearer ${credential.key}` },
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(INSTANTLY_READ_MS)]),
          },
        );
        await account.body?.cancel();
        if (account.ok) {
          hint =
            " The email argument is one of your connected sending mailboxes; pass the contact as email and the mailbox as eaccount.";
          throw new Error("Contact lookup arguments are swapped");
        }
      }
      // Instantly v2 documents no per-lead stop or pause: PATCH /api/v2/leads/{id} has no
      // sequence field and Lead.status (2 Paused, 3 Completed) is readOnly. POST
      // /api/v2/leads/update-interest-status is documented to complete leads and trigger
      // automations/subsequences, not to stop a sequence, so it is not used as a stop.
      // The campaign setting GET /api/v2/campaigns/{id} stop_on_reply ("Whether to stop the
      // campaign on reply") is reported; when it does not stop them, the agent stops that one
      // person with pause_campaign and their email, which takes them out of the campaign.
      // https://developer.instantly.ai/api-reference/campaign/get-campaign
      const repliedCampaigns = [
        ...new Set(
          page.items
            .filter(
              (email) =>
                email.ue_type === 2 &&
                email.campaign_id &&
                email.lead &&
                sameInstantlyAddresses(email.from_address_email, email.lead),
            )
            .map((email) => email.campaign_id!),
        ),
      ].slice(0, 5); // ponytail: bounded per page; a later page reports the rest
      const replyFollowUps: Array<{
        campaignId: string;
        stopOnReply: boolean | null;
        warning?: string;
      }> = [];
      for (const campaignId of repliedCampaigns) {
        phase = "campaign reply policy";
        let stopOnReply: boolean | null = null;
        try {
          const response = await safeFetch(
            new URL(`https://api.instantly.ai/api/v2/campaigns/${encodeURIComponent(campaignId)}`),
            {
              method: "GET",
              headers: { authorization: `Bearer ${credential.key}` },
              signal: AbortSignal.any([context.signal, AbortSignal.timeout(INSTANTLY_READ_MS)]),
            },
          );
          const { text, truncated } = await readBoundedText(response, 1_000_000);
          const campaign: unknown = response.ok && !truncated ? JSON.parse(text) : null;
          if (
            campaign &&
            typeof campaign === "object" &&
            "id" in campaign &&
            campaign.id === campaignId &&
            "stop_on_reply" in campaign &&
            typeof campaign.stop_on_reply === "boolean"
          )
            stopOnReply = campaign.stop_on_reply;
        } catch {
          context.signal.throwIfAborted();
        }
        replyFollowUps.push({
          campaignId,
          stopOnReply,
          ...(stopOnReply
            ? {}
            : {
                warning: `This person replied, but ${stopOnReply === false ? "this campaign keeps sending them its follow-ups" : "whether this campaign stops their follow-ups could not be confirmed"}. pause_campaign with scope=role, their email and campaign_id ${campaignId} stops only them and sends nothing.`,
              }),
        });
      }
      await assertAuthorized();
      yield {
        type: "result",
        data: redactConnectorPayload(
          {
            structuredContent: {
              source: "local_native_instantly_rest",
              ...(anchor ? { anchor: rawAnchor } : {}),
              ...(replyFollowUps.length ? { replyFollowUps } : {}),
              page: rawPage,
              query: Object.fromEntries(url.searchParams),
              coverage: {
                ...(anchor
                  ? {
                      scope: "exact_thread",
                      anchorId: anchor.id,
                      organizationId: anchor.organization_id,
                      account: anchor.eaccount,
                      threadId: anchor.thread_id,
                      anchorPresent: page.items.some((email) => email.id === anchor.id),
                    }
                  : mailboxInput
                    ? {
                        scope: "mailbox",
                        account: mailboxInput.eaccount,
                        organizationIds: [
                          ...new Set(page.items.map((email) => email.organization_id)),
                        ],
                      }
                    : {
                        scope: "exact_contact",
                        contactEmail: contactInput!.email,
                        account: contactInput!.eaccount ?? null,
                        organizationIds: [
                          ...new Set(page.items.map((email) => email.organization_id)),
                        ],
                        accounts: [...new Set(page.items.map((email) => email.eaccount))],
                      }),
                startingAfter: input.starting_after ?? null,
                nextStartingAfter: page.next_starting_after ?? null,
                pageExhausted: !page.next_starting_after,
                bodiesComplete: page.items.every(
                  (email) =>
                    email.body_fallback_reason == null &&
                    (typeof email.body.text === "string" || typeof email.body.html === "string"),
                ),
                returnedCount: page.items.length,
                checkedAt: new Date().toISOString(),
              },
            },
          },
          redactions,
        ),
      };
    } catch (error) {
      // Which campaign to name is the one fix the agent can make; "check the connection" is not
      // (gate 9e15e896, stop-after-approve: every mailbox and contact read failed this way).
      if (!reason && error instanceof CampaignChoiceError) reason = ` ${error.message}.`;
      yield {
        type: "error",
        message: `The email service's ${operation} read failed during ${phase}.${rejectedStatus ? ` HTTP ${rejectedStatus}${rejectedCode ? ` (${rejectedCode})` : ""}.` : reason || " Check the current assigned connection and requested scope."}${hint}`,
      };
    } finally {
      await safeFetch.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.unsubscribe();
    await Promise.allSettled([...this.connecting.values()].map(({ promise }) => promise));
    await Promise.all([...this.sessions.values()].map(({ session }) => session.close()));
    this.sessions.clear();
    this.connecting.clear();
  }

  /**
   * The server's raw tool list, kept per worker the way MCP clients keep a session's tools/list:
   * a run always gets the last list at once, and a list older than DISCOVERY_CACHE_TTL_MS is
   * listed again in the background for the next run. Only the list shape is kept: the
   * assignment, allowlist and enabled state are read on every discovery. A server reached with
   * the deployment's own key lists the same tools for every account, so its list is shared and
   * needs no connection of the account's own; any other list is kept per account, after
   * sessionFor revalidates its credential (a rotated or deleted credential evicts the session
   * and this entry). The version holds every field a server or credential write changes
   * (revision, secretId), so such a write misses the cache in every worker.
   */
  private async listServerTools(server: McpServer, context: AdapterContext) {
    const shared = this.sharedListingKey(server);
    const key = shared ?? this.sessionKey(server, context);
    const version = shared ?? this.discoveryVersion(server);
    const startedAt = performance.now();
    const refresh = context.operationId === DISCOVERY_REFRESH_OPERATION;
    if (!shared || refresh) await this.sessionFor(server, context);
    const cached = refresh ? undefined : this.toolCatalog.get(key);
    if (cached?.version === version) {
      if (Date.now() - cached.at >= DISCOVERY_CACHE_TTL_MS && !this.relisting.has(key)) {
        const relist = this.listFresh(
          server,
          { ...context, signal: AbortSignal.timeout(RELIST_TIMEOUT_MS) },
          key,
          version,
        )
          .catch((error: unknown) =>
            getLogger().warn("discovery.relist_failed", {
              server: server.slug,
              error: sanitizeConnectorError(error),
            }),
          )
          .finally(() => this.relisting.delete(key));
        this.relisting.set(key, relist);
      }
      getLogger().info("discovery.cache", {
        hit: true,
        server: server.slug,
        ms: Math.round(performance.now() - startedAt),
      });
      return cached.listed;
    }
    // One fetch per shared list: after a deploy every account's first turn missed at once and
    // each signed in to the CRM to list it, until the sign-ins were refused (gate 35dd105c: 18
    // failures within a second of each other).
    let pending = shared ? this.listing.get(key) : undefined;
    if (!pending) {
      pending = this.listFresh(server, context, key, version);
      if (shared) {
        this.listing.set(key, pending);
        void pending.catch(() => undefined).finally(() => this.listing.delete(key));
      }
    }
    const listed = await pending;
    getLogger().info("discovery.cache", {
      hit: false,
      server: server.slug,
      ms: Math.round(performance.now() - startedAt),
    });
    return listed;
  }

  private async listFresh(
    server: McpServer,
    context: AdapterContext,
    key: string,
    version: string,
  ) {
    const generation = this.catalogGeneration;
    const session = await this.sessionFor(server, context);
    const listed = await session.listTools({ signal: context.signal });
    // A credential change during the list call leaves it uncached.
    if (generation === this.catalogGeneration)
      this.toolCatalog.set(key, { version, at: Date.now(), listed });
    this.discoveryFailures.delete(this.sessionKey(server, context));
    return listed;
  }

  /** The one list key every account shares for a server reached with the deployment's key. */
  private sharedListingKey(server: McpServer): string | undefined {
    // The product's own CRM server registers the same tools for every signed-in caller; each
    // call still carries that caller's own token. Kept per account, every new account and every
    // worker start listed it again before the first reply (gate 6eb3e360: 52 of 133, up to 3.5 s).
    if (this.isFirstParty(server) && !Object.keys((server.headers as object | null) ?? {}).length)
      return `first-party ${server.endpoint}`;
    const platform = platformMcpCredential(server);
    if (!platform?.key && !platform?.keyless) return undefined;
    if (server.secretId && !platform.replacesSecret) return undefined;
    if (Object.keys((server.headers as Record<string, unknown> | null) ?? {}).length)
      return undefined;
    return `platform ${server.transport} ${server.endpoint}`;
  }

  /** The product's own server, reached with the caller's product sign-in. */
  private isFirstParty(server: McpServer): boolean {
    return (
      Boolean(this.options.firstParty) &&
      !server.secretId &&
      server.transport === "streamable_http" &&
      server.endpoint === this.firstPartyEndpoint
    );
  }

  private refusedConnection(server: McpServer, context: AdapterContext): boolean {
    const entry = this.discoveryFailures.get(this.sessionKey(server, context));
    return Boolean(
      entry?.refused && entry.version === this.discoveryVersion(server) && Date.now() < entry.until,
    );
  }

  /** Never permanent and never touches the credential: the window ends, or a reconnect clears it. */
  private refuseConnection(server: McpServer, context: AdapterContext, toolName: string) {
    getLogger().warn("mcp.connection_refused", {
      server: server.slug,
      tool: toolName,
      untilMs: Date.now() + CONNECTION_REFUSED_TTL_MS,
    });
    this.discoveryFailures.set(this.sessionKey(server, context), {
      version: this.discoveryVersion(server),
      until: Date.now() + CONNECTION_REFUSED_TTL_MS,
      logged: false,
      refused: { serverId: server.id, slug: server.slug },
    });
  }

  /** For the agent: stop retrying, and which of its other assigned tools does this work. */
  private async refusedMessage(toolName: string, serverId: string, context: AdapterContext) {
    let others: ConnectorTool[] = [];
    try {
      others = (await this.authorizedTools(context)).filter(
        (tool) => tool.route?.resourceId !== serverId,
      );
    } catch {}
    const alternatives = relatedTools(others, toolName, (tool) => directTools.has(tool)).map(
      (tool) => tool.name,
    );
    return [
      "This connection can't be used right now: its provider refused access for this account (a setup, enrollment or permission problem), so retrying will not help, and its tools are left out for a while.",
      alternatives.length
        ? `Other assigned tools for this work: ${alternatives.join(", ")}.`
        : "No other assigned tool does this work.",
    ].join(" ");
  }

  private discoveryVersion(server: McpServer): string {
    return `${server.revision} ${server.secretId ?? ""} ${server.transport} ${server.endpoint}`;
  }

  private sessionKey(server: McpServer, context: AdapterContext): string {
    // Identity headers are applied once, at connect time, so a session is only
    // valid for the identity it connected as. The key has to carry that identity.
    return `${server.id} ${context.spaceId} ${context.userId}`;
  }

  /** Closes a failed session only while it is still the cached one; a replaced one was closed. */
  private async evictSession(sessionKey: string, session: McpSession | undefined): Promise<void> {
    if (session && this.sessions.get(sessionKey)?.session !== session) return;
    await this.evict(sessionKey);
  }

  private async evict(sessionKey: string): Promise<void> {
    this.toolCatalog.delete(sessionKey);
    const entry = this.sessions.get(sessionKey);
    if (!entry) return;
    this.sessions.delete(sessionKey);
    await entry.session.close();
  }

  private async validateSecretChange(
    server: McpServer,
    context: AdapterContext,
    entry: SessionEntry,
    changed: { changeVersion?: number } = entry,
  ): Promise<number> {
    // An OAuth refresh notifies its own connection after adopting the committed
    // grant. Revalidate before reuse without closing that in-flight request.
    const changeVersion = changed.changeVersion ?? 0;
    const { ref, digest, recordId } = entry;
    context.signal.throwIfAborted();
    if (!recordId || !ref || !digest)
      throw new Error("Secret changed during MCP connection; retry");
    const secret = await this.prisma.secret.findFirst({
      where: { id: recordId, userId: context.userId, spaceId: context.spaceId },
    });
    if (secret?.ciphertext !== ref) throw new Error("Secret changed during MCP connection; retry");
    const plaintext = await this.secrets.load(ref, { recordId, signal: context.signal });
    const current = await this.prisma.mcpServer.findFirst({
      where: { id: server.id, userId: context.userId, spaceId: context.spaceId, enabled: true },
    });
    context.signal.throwIfAborted();
    if (
      !current ||
      current.revision !== server.revision ||
      current.endpoint !== server.endpoint ||
      current.transport !== server.transport ||
      current.secretId !== recordId ||
      credentialDigest(plaintext) !== digest ||
      (changed.changeVersion ?? 0) !== changeVersion
    )
      throw new Error("Secret changed during MCP connection; retry");
    return changeVersion;
  }

  private async serverUnchanged(server: McpServer, context: AdapterContext): Promise<boolean> {
    if (context.signal.aborted) return false;
    const current = await this.prisma.mcpServer.findFirst({
      where: { id: server.id, userId: context.userId, spaceId: context.spaceId, enabled: true },
    });
    return (
      current?.revision === server.revision &&
      current.endpoint === server.endpoint &&
      current.transport === server.transport &&
      current.secretId === server.secretId
    );
  }

  private async sessionFor(server: McpServer, context: AdapterContext): Promise<McpSession> {
    const sessionKey = this.sessionKey(server, context);
    const existing = this.sessions.get(sessionKey);
    if (existing && existing.revision === server.revision) {
      if (existing.ref && server.secretId) {
        try {
          const plaintext = await this.secrets.load(existing.ref, {
            recordId: existing.recordId ?? server.secretId,
            signal: context.signal,
          });
          if (credentialDigest(plaintext) !== existing.digest) await this.evict(sessionKey);
        } catch (error) {
          context.signal.throwIfAborted();
          if (!(error instanceof SecretStoreUnavailableError)) {
            // The idle session's credential was replaced or removed; reconnect below
            // from the committed record, which reports any remaining failure.
            await this.evict(sessionKey);
          } else {
            // Keep live sessions usable during a store outage. Never log the error:
            // provider errors can contain credential values or private response data.
            getLogger().warn("MCP secret revalidation failed; retaining the live session");
          }
        }
      }
      if (this.sessions.get(sessionKey) === existing) {
        try {
          if (existing.invalidated) {
            const version = await this.validateSecretChange(server, context, existing);
            if ((existing.changeVersion ?? 0) !== version)
              throw new Error("Secret changed during MCP connection; retry");
            existing.invalidated = false;
          }
        } catch (error) {
          await this.evict(sessionKey);
          // Another connection renewed this grant while the session was idle. Reconnect
          // from the committed credential only when the server itself is unchanged.
          if (await this.serverUnchanged(server, context)) return this.sessionFor(server, context);
          throw new Error(sanitizeConnectorError(error, oauthMaterialSecrets(existing.material)));
        }
        if (this.sessions.get(sessionKey) === existing) return existing.session;
      }
      return this.sessionFor(server, context);
    }
    const pending = this.connecting.get(sessionKey);
    if (pending?.revision === server.revision) return pending.promise;
    if (pending) {
      await pending.promise.catch(() => undefined);
      await this.evict(sessionKey);
      return this.sessionFor(server, context);
    }
    if (existing) await this.evict(sessionKey);

    let connected: SessionEntry | undefined;
    const promise = this.connectSession(server, context, (ref, recordId, digest) => {
      const entry = this.connecting.get(sessionKey);
      if (entry?.promise === promise) entry.ref = ref;
      const live = this.sessions.get(sessionKey);
      if (live && live === connected) {
        live.ref = ref;
        live.recordId = recordId;
        live.digest = digest;
      }
    }).then(async ({ session, material, ref, digest, recordId }) => {
      const pending = this.connecting.get(sessionKey);
      connected = {
        session,
        revision: server.revision,
        material,
        ref,
        digest,
        recordId,
      };
      try {
        if (pending?.invalidated) {
          const version = await this.validateSecretChange(server, context, connected, pending);
          if ((pending.changeVersion ?? 0) !== version)
            throw new Error("Secret changed during MCP connection; retry");
        }
      } catch (error) {
        await session.close().catch(() => undefined);
        throw new Error(sanitizeConnectorError(error, oauthMaterialSecrets(material)));
      }
      this.sessions.set(sessionKey, connected);
      return session;
    });
    this.connecting.set(sessionKey, { revision: server.revision, promise });
    try {
      return await promise;
    } finally {
      if (this.connecting.get(sessionKey)?.promise === promise) this.connecting.delete(sessionKey);
    }
  }

  private async connectSession(
    server: McpServer,
    context: AdapterContext,
    onRef: (ref: string, recordId: string, digest?: string) => void,
  ): Promise<{
    session: McpSession;
    material: OAuthMaterial;
    ref?: string;
    digest?: string;
    recordId?: string;
  }> {
    const session = new McpSession({ name: `rakazo-${server.slug}` });
    // Hoisted so a throw after the secret is decoded can still hand the material out.
    let material: OAuthMaterial | undefined;
    try {
      const { secret, plaintext } = await loadMcpCredentialRecord(
        this.prisma,
        this.secrets,
        server,
        context,
        onRef,
      );
      let ref = secret?.ciphertext;
      let recordId = secret?.id;
      let digest = plaintext === undefined ? undefined : credentialDigest(plaintext);
      material = plaintext === undefined ? {} : (JSON.parse(plaintext) as OAuthMaterial);
      const loaded = { material, ...(secret ? { secretId: secret.id } : {}) };
      const args = Array.isArray(server.args) ? server.args.map(String) : [];
      const env = { ...(material.env ?? {}) };
      if (server.transport === "stdio") {
        if (!this.options.stdioEnabled) throw new Error("MCP stdio is disabled");
        await session.connectStdio({
          command: String(server.command ?? ""),
          args,
          env,
          allowedCommands: this.options.allowedCommands ?? [],
          signal: context.signal,
        });
      } else {
        if (!server.endpoint) throw new Error("MCP endpoint is required");
        const endpoint = new URL(server.endpoint);
        const localHttp = endpoint.protocol === "http:" && isLocalMcpHost(endpoint.hostname);
        const allowPrivateEndpoint = await actorMayUsePrivateEndpoint(
          this.prisma,
          context.userId,
          this.options.allowPrivateEndpoint === true,
        );
        const firstParty = this.isFirstParty(server) ? this.options.firstParty : undefined;
        let runtimeAuth: McpRuntimeAuth | undefined;
        if (firstParty) {
          const rejected = new WeakMap<Response, { token: string; signal?: AbortSignal }>();
          const read = async (rejectedToken?: string, signal?: AbortSignal) => {
            // Cached MCP sessions outlive a run; never retain that run's aborted signal.
            const token = await firstParty.accessToken(
              { ...context, signal: signal ?? AbortSignal.timeout(15_000) },
              rejectedToken,
            );
            material!.redact ??= [];
            if (!material!.redact.includes(token)) material!.redact.push(token);
            return token;
          };
          runtimeAuth = {
            provider: {
              token: () => read(),
              onUnauthorized: async ({ response, serverUrl }) => {
                const request = rejected.get(response);
                if (!request || serverUrl.href !== this.firstPartyEndpoint)
                  throw new Error("Your CRM sign-in is unavailable. Sign in again.");
                request.signal?.throwIfAborted();
                await read(request.token, request.signal);
              },
            },
            wrapFetch: (fetch) => async (input, init) => {
              const headers = new Headers(
                init?.headers ?? (input instanceof Request ? input.headers : undefined),
              );
              const authorization = headers.get("authorization");
              const response = await fetch(input, init);
              if (response.status === 401 && authorization?.startsWith("Bearer "))
                rejected.set(response, {
                  token: authorization.slice(7),
                  signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
                });
              return response;
            },
          };
        }
        const authProvider =
          !firstParty && !localHttp && this.oauth
            ? await this.oauth.providerFor(server, context, loaded, (record) => {
                ref = record.ref;
                recordId = record.id;
                digest = credentialDigest(JSON.stringify(record.material));
                onRef(ref, recordId, digest);
              })
            : undefined;
        const staticToken = material.secret
          ? material.secret.startsWith("Bearer ")
            ? material.secret
            : `Bearer ${material.secret}`
          : undefined;
        const headers = {
          ...(material.headers ?? {}),
          ...(staticToken ? { Authorization: staticToken } : {}),
        };
        await session.connectRemote({
          // Request the native run schema only when the REST client can use it.
          url:
            server.endpoint === PLATFORM_PEOPLE_SEARCH_ENDPOINT && hasPeopleSearchRunKey()
              ? `${server.endpoint},agent_run`
              : server.endpoint,
          urlPolicy: {
            allowHttpLocalhost: localHttp,
            allowLocalHttpCredentials: localHttp,
            allowPrivateEndpoint,
          },
          transport: server.transport === "sse" ? "sse" : "streamable-http",
          allowLegacySse: server.transport === "sse",
          headerPolicy: { headers },
          fallbackToSse: false,
          authProvider,
          runtimeAuth,
          network: this.options.network,
          signal: context.signal,
        });
      }
      return { session, material, ref, digest, recordId };
    } catch (error) {
      await session.close().catch(() => undefined);
      // Redact here, while the material is still in hand. This one rejection is handed
      // to every caller waiting on the same pending connect, and none of them can see
      // the secrets: the session never reached `sessions`. Sanitizing per caller would
      // cover only whoever looked first.
      if (!material) throw error;
      throw new Error(sanitizeConnectorError(error, oauthMaterialSecrets(material)));
    }
  }
}

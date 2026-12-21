import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Router } from "@orpc/server";
import { implement, ORPCError } from "@orpc/server";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  ConnectorCatalogItem,
  JobPublisher,
  MemoryStore,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
  UsageOperationKind,
} from "@rakazo/adapter-kit";
import {
  ByteLimitError,
  computerControlExpireJobKey,
  discoveryWarmJob,
  pollCloseJob,
  routineJobKey,
  SecretStoreUnavailableError,
} from "@rakazo/adapter-kit";
import type {
  CloudAgentConnection,
  CodexLiveCatalog,
  CompanySiteResolver,
  ComposioProvider,
  ComputerExecutionLease,
  ConnectorRegistry,
  DurablePiOAuthLogins,
  FaviconResolver,
  IntegrationProviderSettings,
  JudgeSettings,
  PiOAuthConnected,
  PiOAuthLogins,
  RemoteConnectorDependencies,
  TicketChangeNotifier,
} from "@rakazo/adapters";
import {
  acquireComputerExecutionLease,
  announceInterviewOutcome,
  applyCodexLiveCatalog,
  applyTeachingDesktopInput,
  archiveBot,
  armStaleRoleCampaigns,
  assertSafeRemoteUrl,
  bindImportedCampaigns,
  blockNewConnections,
  buildMcpCredentialBlob,
  buildModelConnectPlaintext,
  CHATGPT_OAUTH_PROVIDER,
  CodexCatalogCache,
  ComputerBusyError,
  cancelComputerRunWork,
  checkpointAndStopComputerWorkspace,
  chooseLongSearch,
  claimComputerWorkspaceMaintenance,
  clearInactiveUserComputerControl,
  codexLiveCatalogsForSpace,
  codexLiveListsModel,
  computerSupportsTerminal,
  computerSupportsUpdate,
  computerUpdateIsCurrent,
  computerUpdateView,
  createCompanySiteResolver,
  createFaviconResolver,
  createPrismaOrganizationLogoStore,
  createRoutine,
  createVoiceProvider,
  defaultCatalogModelId,
  deletePushToken,
  destroyBot,
  displayBotWorkspacePath,
  draftFeedbackId,
  EGRESS_ALL_SITES,
  egressHost,
  enqueueTakeoverContinuation,
  ensureComputerWorkspaceLayout,
  estimateCatalogTokenCostUsd,
  executeCandidateContact,
  executeCandidateEmailLookup,
  executeRecruitingSequence,
  expireComputerControl,
  fillRecruitingRoleProfiles,
  getGlobalRecruitingInbox,
  getGlobalRecruitingInboxSummary,
  hasActiveComputerControl,
  hasPlatformMcpCredential,
  hostCredentialSource,
  isCatalogModelChoice,
  isComputerScreenUnavailable,
  isDeploymentModelChoice,
  isSandboxGoneError,
  isScratchpadStatus,
  kickModelCredentialRefresh,
  listAvailablePiCatalog,
  listPiCatalog,
  listRecruitingAccountContacts,
  listScratchpadItems,
  McpOAuthBroker,
  mapScratchpadItem,
  modelCredentialAuthKindsForSpace,
  modelCredentialDto,
  PushSessionEndedError,
  parseModelSecret,
  persistPreparedSecret,
  pickReusableConnection,
  planLiveConnectionSync,
  prepareApiInstall,
  prepareGraphqlInstall,
  prepareManagedConnectorForTransaction,
  prepareStoredModelAuth,
  probeCatalogProviderModels,
  probeOpenAiCompatibleModels,
  provisionComputer,
  queueComputerUpdate,
  RoutineUpdateError,
  readRecruitingAccountView,
  recruitingRoundCsv,
  releaseComputerExecutionLease,
  removeRoutine,
  replaceComputer,
  requirementsEdit,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  revokeScreenControl,
  roleInterviews,
  runRoutineNow,
  sanitizeComposioError,
  savePushToken,
  scheduleComputerControlExpiry,
  scheduleComputerSleep,
  screenLeaseIdForRun,
  scriptedCatalogEntry,
  selectDefaultCredentialId,
  serializeModelSecret,
  stopBackgroundTask,
  stopRuns,
  takeoverLeaseMs,
  toComputerRef,
  touchRunningComputer,
  UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
  updateRoutine,
  validateConnectedModelChoice,
  validateModelAuthAvailability,
  validateStoredModelAuth,
  verifyMcpInstall,
  WorkspacePathError,
  wakeRoleOnPageEdit,
  workEstimateForRecruiter,
} from "@rakazo/adapters";
import type { CrmMembershipReads, CrmRoleListReads } from "@rakazo/adapters/recruiting-reads";
import type { Auth, FirstPartySessionConfig, OidcConfig } from "@rakazo/auth";
import {
  createOwnerVouchedAccount,
  firstPartySessionEmail,
  getOidcAccountStatus,
  OwnerAccountError,
  waitlistApprovedEmail,
} from "@rakazo/auth";
import type {
  ActionApprovalRule,
  Actor,
  Bot,
  ComputerReleaseReason,
  ComputerStatus,
  ExportManifest,
  Group,
  McpServer,
  Me,
  ProductEvent,
  RecruitingCrmRoleReference,
  SidebarBotState,
  SpaceNavigation,
} from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  appContract,
  ComputerCommandSchema,
  foldComputerCommands,
  IntegrationProviderIdSchema,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  SIDEBAR_PREVIEW_MAX_LENGTH,
  usableModelId,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  AttachmentValidationError,
  CALL_CLIENT_NONCE_PREFIX,
  clampCatalogThinkingLevel,
  containsSecret,
  promptTextForAttachments,
  resolveGroupTargetBotIds,
  streamRecruitingOverview,
} from "@rakazo/core";
import type { BoardEvents, PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { approveSignupWaitlist, BotSectionNameConflictError, ComputerLimitError, createExternalConversationRepos, createThreadMessageInTransaction, defaultModelCredentialCandidates, deleteUnreferencedCredentialSecret, findDefaultModelCredential, findDefaultVoiceCredential, findModelCredential, IsolationError, listAdminOrganizations, listAdminPoolPeople, listRoutinesDto, listSignupWaitlist, mapRoutine, newestModelCredentialOrder, newestVoiceCredentialOrder, Prisma, parseComputerMode, restoreBotUnderComputerQuota, selectSpaceModelPreference, selectSpaceVoicePreference, summarizeMessageFeedback, withDatabaseActor } from "@rakazo/db"
import { accountPlan, accountPlansOverview, createRepos, MAILBOXES_PER_PACK } from "@rakazo/domain/accounts"
import { adminLabelOverview, adminLabelSet, authorizeRecruitingCrmRoleReference, authorizeRecruitingFeedbackMessage, clearRecruitingFailedSend, editRecruitingRoleFacts, ensureKruitWatch, ensurePlatformServices, ensureRecruitingWorkspace, freezeAdminLabelSet, getRecruitingGroupLinks, getRecruitingWorkspaceRoleId, openNewRecruitingRole, openVerifiedRecruitingCrmWorkspace, RECRUITING_PRESET_SOURCE, readRecruitingAnalytics, readRecruitingAnalyticsPeople, readRecruitingRoleIdealProfiles, readRecruitingRoleOutreach, readRecruitingToday, recruitingCrmConversationId, recruitingOverviewRoster, recruitingPresetId, saveAdminLabel, upgradeRecruitingWorkspace } from "@rakazo/domain/roles"
import { appendEventInTransaction, CannotDeleteDefaultSpaceError, CannotDeleteLastSpaceError, CannotDeleteSpaceAsNonOwnerError, CannotRenameSpaceAsNonOwnerError, changeCanvas, claimConversationNotification, claimEmptySpaceDeletionForMember, createGroupRepos, createSpaceForMember, deleteEmptySpaceForMember, hasConversationNotificationReservation, InvalidSpaceNameError, lockOwnedGroup, queueUserMessageFlag, recordDesktopActivity, releaseSpaceDeletionClaim, renameSpaceForMember, renewSpaceDeletionClaim, SPACE_DELETION_CLAIM_TIMEOUT_MS, SpaceDeletionInProgressError, SpaceLimitError, SpaceNotEmptyError, SpaceNotFoundError, submitConversationInput, submitConversationWakeOnce, touchGroupUpdatedAt, votePoll } from "@rakazo/domain/conversations"
import { CandidateMailReviewPending, listRecruitingInbox, markRecruitingInbox, markRecruitingThreadHandled } from "@rakazo/domain/mail"
import { editRecruitingClientCompany, readRecruitingClientCompany, readSyncedCrmRoles } from "@rakazo/domain/crm"
import { listApprovalRules, listStandingChoices, removeApprovalRule, removeStandingChoice } from "@rakazo/domain/approvals"
import { readRecruitingInterviewOutcomes, readSavedInterviews, recordRecruitingInterviewOutcome } from "@rakazo/domain/interviews"
import { readRecruitingSearchQuality } from "@rakazo/domain/search"
import { readSavedRoleInterest, readSentPeople } from "@rakazo/domain/outreach"
import { recruitingContactFacets, updateRecruitingContactTags } from "@rakazo/domain/candidates"
import { seesOperatorSpend, summarizeInternalUsageCosts, summarizeUsageCosts, summarizeWorkMetrics } from "@rakazo/domain/billing";
import { getLogger } from "@rakazo/logging";
import { createOwnProfile, type RouterDeps } from "./router-deps.js";
import type { createPoolQuery } from "./admin-pool-query.js";
import { createAgentSkillsService } from "./agent-skills.js";
import { aiConsentStatus, allowAiConsent } from "./ai-consent.js";
import {
  ArtifactListCursorError,
  buildUserMessageBlocks,
  createOwnedArtifact,
  deleteArtifactFamily,
  getOwnedArtifact,
  getSpaceArtifact,
  getSpaceArtifactById,
  listArtifactFolders,
  listArtifactVersions,
  listOwnedArtifacts,
  listSpaceArtifacts,
  resolveGroupSendAttachments,
  resolveSendAttachments,
} from "./artifacts.js";
import type { BillingService } from "./billing.js";
import { botProfileLabelsChanged, commitBotUpdate } from "./bot-update.js";
import { logClientError } from "./client-errors.js";
import { answerClosedAsks } from "./closed-ask-answers.js";
import {
  executionBlocksUserTakeover,
  resolveBusyBotName,
  toComputerStatus,
} from "./computer-status.js";
import { prepareConversation } from "./conversation-prepare.js";
import { removeIdleTestAccounts } from "./deployment-test-accounts.js";
import {
  assertRecruiterBotUpdate,
  assertUserConnection,
  requireDeploymentOwner,
} from "./developer-access.js";
import { searchIntegrationCatalog } from "./integration-catalog.js";
import { paginateListOutput } from "./list-pagination.js";
import type { MailboxBillingService } from "./mailbox-billing.js";
import {
  dismissMcpServerApprovals,
  resolveMcpApprovalCards,
  revertConnectedMcpApprovals,
} from "./mcp-approval.js";
import { buildMcpUpdateMaterial } from "./mcp-material.js";
import {
  groupMemoryDocumentWhere,
  memoryDocumentScope,
  memoryDocumentWhere,
  memoryHistory,
  requireMemoryBot,
  requireMemoryGroup,
  savePreferencesFile,
  updateMemoryDocument,
  wakeRoleOnMemoryEdit,
} from "./memory-revisions.js";
import {
  chooseFocus,
  dismissFocus,
  markAppConnected,
  promptFocus,
  startOnboarding,
} from "./onboarding.js";
import { prewarmTeamComputer } from "./prewarm.js";
import {
  accountCorrespondenceReads,
  approveRecruitingCalibrationRound,
  archiveRecruitingRole,
  authorizeResumeReview,
  bindRecruitingRole,
  createRecruitingCandidateNote,
  createRecruitingReminder,
  createRecruitingRole,
  deleteRecruitingCandidateNote,
  deleteRecruitingReminder,
  editRecruitingCriteria,
  editRecruitingRequirements,
  editRecruitingRoleIdeals,
  getRecruitingCorrespondence,
  getRecruitingCrmData,
  getRecruitingRoleCampaign,
  getRecruitingRoleCandidates,
  getRecruitingWorkspace,
  listRecruitingCandidateFocus,
  listRecruitingCandidateNotes,
  listRecruitingCandidateSources,
  listRecruitingCandidates,
  listRecruitingContactTouches,
  listRecruitingFeedback,
  listRecruitingProfileActivity,
  listRecruitingReminders,
  listRecruitingResearch,
  logRecruitingContactTouch,
  notifyRecruitingChange,
  readCandidateMailMaterials,
  readRecruitingCalibrationRound,
  readRecruitingSource,
  readRoleResumeHolders,
  recordRecruitingProfileView,
  authenticated as recruitingAuthenticated,
  recruitingClientHandoff,
  recruitingContactSummary,
  restorePreviousRecruitingCriteria,
  reviseRecruitingRole,
  setRecruitingCandidateFocus,
  setRecruitingCandidateShortlist,
  updateRecruitingCandidateNote,
  updateRecruitingReminder,
} from "./recruiting.js";
import { syncRecruitingCrm } from "./recruiting-crm-sync.js";
import { readRecruitingView } from "./recruiting-read-view.js";
import {
  getRecruitingSchedulingPlans,
  saveRecruitingSchedulingPlan,
} from "./recruiting-scheduling.js";
import { listRoutineRuns } from "./routine-runs.js";
import { readRunTrace } from "./run-trace.js";
import { listSpaceRuns } from "./runs.js";
import { addScreenProxyCapability } from "./screen-proxy.js";
import { queryRecruitingSearchTargets, querySpaceSearch } from "./search.js";
import { withSerializableRetry } from "./serializable-retry.js";
import type { UpdaterProxyConfig } from "./server-update.js";
import {
  applyServerUpdate,
  checkServerUpdate,
  readServerUpdateStatus,
  UpdaterProxyError,
} from "./server-update.js";
import { createSharedRoutines } from "./shared-routines.js";
import { assertTeachingSendAllowed, createTaughtSkillsService } from "./taught-skills.js";
import {
  isBackgroundRun,
  isPeerRun,
  loadAllMessages,
  loadMessagePage,
  projectRecruitingApprovalEvent,
  projectRecruitingApprovalFiles,
  shouldForwardBackgroundThreadEvent,
  shouldForwardPeerThreadEvent,
} from "./thread-message-pages.js";
import { withReplySources } from "./thread-reply-sources.js";
import {
  canReadReplyPrediction,
  isRecruitingThreadTarget,
  listThreadBackgroundTasks,
  reactToThreadMessage,
  resolveGroupTargets,
  resolveThreadTarget,
  sendThreadMessage,
  setThreadUnreadState,
  stopThreadRuns,
  threadHead,
  threadSnapshot,
  updateQueuedThreadMessage,
} from "./thread-target.js";
import { accounts_botsRoutes } from "./routes/accounts/bots.js";
import { accounts_deploymentRoutes } from "./routes/accounts/deployment.js";
import { accounts_spacesRoutes } from "./routes/accounts/spaces.js";
import { approvalsRoutes } from "./routes/approvals.js";
import { authRoutes } from "./routes/auth.js";
import { billingRoutes } from "./routes/billing.js";
import { computerRoutes } from "./routes/computer.js";
import { conversations_groupsRoutes } from "./routes/conversations/groups.js";
import { conversations_messagingRoutes } from "./routes/conversations/messaging.js";
import { conversations_searchRoutes } from "./routes/conversations/search.js";
import { conversations_threadsRoutes } from "./routes/conversations/threads.js";
import { filesRoutes } from "./routes/files.js";
import { integrations_connectionsRoutes } from "./routes/integrations/connections.js";
import { integrations_mcpRoutes } from "./routes/integrations/mcp.js";
import { integrations_setupRoutes } from "./routes/integrations/setup.js";
import { jobsRoutes } from "./routes/jobs.js";
import { recruitingRoutes } from "./routes/recruiting.js";
import { settings_capabilitiesRoutes } from "./routes/settings/capabilities.js";
import { settings_modelsRoutes } from "./routes/settings/models.js";
import { settingsRoutes } from "./routes/settings.js";
import { voiceRoutes } from "./routes/voice.js";
import {
  disconnectVoiceCredential,
  listVoiceCatalog,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  persistVoiceCredential,
  prepareVoice,
  toVoiceCredential,
  toVoiceStatus,
  updateVoiceSpeechModel,
  voiceContext,
} from "./voice.js";

const MAX_COMPUTER_TEXT_FILE_BYTES = 2 * 1024 * 1024;
/** Each command writes a running and a done event, so this keeps about 100 commands. */
const COMPUTER_COMMAND_HISTORY_EVENTS = 200;
const THREAD_MESSAGE_PAGE_SIZE = 100;
/** Silence longer than this on a thread stream is indistinguishable from a dead socket. */
export { createOwnProfile, type RouterDeps } from "./router-deps.js";

export const HEARTBEAT_MS = 20_000;
/** A role's roster row is read again at most this often while its changes stream in. */
export const ROSTER_REREAD_MS = 1_000;
/** A thread stream re-checks its session at least this often while it delivers. */
export const SESSION_RECHECK_MS = 10_000;
const EXPORT_MESSAGE_PAGE_SIZE = 500;

async function reconcilePendingConnections(
  prisma: PrismaClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  connectedProviders: string[],
): Promise<void> {
  const connectedProviderKeys = new Set(
    connectedProviders.map((provider) => provider.trim().toLowerCase()),
  );
  const rows = (
    await prisma.connection.findMany({
      where: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        connectorId,
        status: { in: ["pending", "connected"] },
      },
      select: { id: true, provider: true, displayName: true, status: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
  ).filter((row: { provider: string }) =>
    connectedProviderKeys.has(row.provider.trim().toLowerCase()),
  );
  const sync = planLiveConnectionSync(rows, connectedProviders);
  const updates = [
    ...(sync.connectIds.length > 0
      ? [
          prisma.connection.updateMany({
            where: {
              id: { in: sync.connectIds },
              spaceId: owner.spaceId,
              userId: owner.userId,
              status: "pending",
            },
            data: { status: "connected" },
          }),
        ]
      : []),
    ...(sync.revokeIds.length > 0
      ? [
          prisma.connection.updateMany({
            where: {
              id: { in: sync.revokeIds },
              spaceId: owner.spaceId,
              userId: owner.userId,
              status: "pending",
            },
            data: { status: "revoked" },
          }),
        ]
      : []),
  ];
  if (updates.length > 0) await prisma.$transaction(updates);
}

/** Serialize begin/revoke for one user+provider so slug-wide remote deletes cannot race a new connect. */

function isAmbiguousRemoteRevokeFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|network|ECONNRESET|ECONNREFUSED|fetch failed/i.test(message);
}

/** True when a connector failed before issuing any remote DELETE. */
function isRemoteRevokePreDeleteFailure(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "remoteRevokePreDelete" in error &&
      (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete === true,
  );
}

function shouldRestoreLocalAfterRemoteRevokeFailure(error: unknown): boolean {
  // Pre-delete list/network failures never reached DELETE — always keep retry state.
  // Post-delete timeouts stay ambiguous and leave the row revoked.
  return isRemoteRevokePreDeleteFailure(error) || !isAmbiguousRemoteRevokeFailure(error);
}

/**
 * Concrete account ids still referenced by active local rows. When any row still
 * only has the provider slug (or no ref), orphan cleanup must not run — a sibling
 * may have created its remote account before persisting the concrete id.
 */
function concreteKeepAccountIds(
  refs: Array<string | null | undefined>,
  provider: string,
): { keepIds: string[]; canRevokeUnreferenced: boolean } {
  const keepIds: string[] = [];
  let canRevokeUnreferenced = true;
  for (const ref of refs) {
    const value = ref?.trim();
    if (!value || value === provider) {
      canRevokeUnreferenced = false;
      continue;
    }
    keepIds.push(value);
  }
  return { keepIds, canRevokeUnreferenced };
}

async function lockProviderConnectionScope(
  tx: Prisma.TransactionClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  provider: string,
): Promise<void> {
  // Avoid NUL separators in the lock key; text params may truncate at a zero byte and break begin.
  const scope = `space:${owner.spaceId}|user:${owner.userId}|connector:${connectorId}|provider:${provider}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('connection-provider'), hashtext(${scope}))`;
}

function computerContext(actor: Actor, botId: string, operationId: string): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

function mcpServerDto(
  row: {
    id: string;
    spaceId: string;
    slug: string;
    name: string;
    description: string;
    transport: string;
    endpoint: string | null;
    command: string | null;
    args: unknown;
    env: unknown;
    headers: unknown;
    secretId: string | null;
    enabled: boolean;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
  },
  oauthStatus: McpServer["oauthStatus"] = "none",
): McpServer {
  const args = Array.isArray(row.args)
    ? row.args.filter((item): item is string => typeof item === "string")
    : [];
  const envKeys =
    row.env && typeof row.env === "object" && !Array.isArray(row.env) ? Object.keys(row.env) : [];
  const headerKeys =
    row.headers && typeof row.headers === "object" && !Array.isArray(row.headers)
      ? Object.keys(row.headers)
      : [];
  return {
    id: row.id,
    spaceId: row.spaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: row.transport as McpServer["transport"],
    endpoint: row.endpoint,
    command: row.command,
    args,
    envKeys,
    headerKeys,
    hasSecret: row.secretId !== null,
    platformCredentialConfigured: hasPlatformMcpCredential(row),
    oauthStatus,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function connectionContext(
  actor: Pick<Actor, "spaceId" | "userId">,
  operationId: string,
  signal?: AbortSignal,
): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: signal ?? new AbortController().signal,
  };
}

/** Loopback / LAN / Docker-network endpoints: the deployment owner, or everyone under the flag. */
function mayUsePrivateEndpoint(actor: Actor, deps: Pick<RouterDeps, "env">): boolean {
  return actor.isDeploymentOwner || deps.env.mcpAllowPrivateEndpoint === true;
}

async function assertMcpRemoteEndpoint(
  endpoint: string | null | undefined,
  actor: Actor,
  deps: Pick<RouterDeps, "remoteConnectors" | "env">,
): Promise<void> {
  if (!endpoint) return;
  try {
    await assertSafeRemoteUrl(endpoint, deps.remoteConnectors?.resolveHostname, {
      allowPrivateEndpoint: mayUsePrivateEndpoint(actor, deps),
    });
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", {
      message: error instanceof Error ? error.message : "MCP endpoint is invalid",
    });
  }
}

function mcpAssignmentDto(row: {
  id: string;
  botId: string;
  serverId: string;
  allowAllTools: boolean;
  allowedTools: unknown;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    botId: row.botId,
    serverId: row.serverId,
    allowAllTools: row.allowAllTools,
    allowedTools: Array.isArray(row.allowedTools)
      ? row.allowedTools.filter((item): item is string => typeof item === "string")
      : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Authentication owns OIDC accounts, memberships and verified emails. Only expose status. */
export function createProductIdentityStatus(
  prisma: PrismaClient,
  env: Pick<RouterDeps["env"], "oidc" | "firstPartySession">,
) {
  return async (actor: Actor): Promise<"connected" | "reconnect"> => {
    if (!env.oidc) return "reconnect";
    const linked = await getOidcAccountStatus(prisma, env.oidc, actor);
    if (linked === "connected" || !env.firstPartySession) return linked;
    // The backend signs a verified product email in to the CRM; nothing to connect.
    return (await firstPartySessionEmail(prisma, actor)) ? "connected" : "reconnect";
  };
}

/** Bound for one provider sandbox destroy during Space deletion. Providers may
 * ignore the request abort signal, so without a deadline a hung destroy would
 * keep the deletion claim renewed forever and block stale-claim recovery. */
const SPACE_TEARDOWN_TIMEOUT_MS = 120_000;

/** The card is closed by a marker; the run that follows finishes whatever the call left open. */
/** Deterministic nonce for a call's marker message. The unique (threadId, clientNonce)
 * index makes it the hang-up idempotency key, and the "call:" prefix lets clients derive
 * the marker's callId. User turns carry a uuid suffix, so they never collide. */
export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

const HANG_UP_PROMPT =
  "The voice call just ended because the user hung up. First call end_call with a short title for the call (leave farewell empty). Then, if anything the user asked for during the call is still unfinished, complete it now as a normal chat reply with full formatting. If nothing is pending, reply with one short sentence.";

function spaceTeardownTimeoutMs(): number {
  const override = Number(process.env.SPACE_TEARDOWN_TIMEOUT_MS ?? "");
  return Number.isFinite(override) && override > 0 ? override : SPACE_TEARDOWN_TIMEOUT_MS;
}

/** Surface a Space deletion race as a retryable conflict instead of a generic failure. */
function mapSpaceLifecycleError(error: unknown): unknown {
  if (error instanceof SpaceDeletionInProgressError) {
    return new ORPCError("CONFLICT", { message: error.message });
  }
  if (error instanceof ComputerLimitError) {
    return new ORPCError("BAD_REQUEST", { message: error.message });
  }
  return error;
}

const BOT_INTRO_PROMPT =
  "You were just created. In one reply, say what you understood your role to be from your title, description and instructions, and ask for anything you need to get started.";

/**
 * A freshly created bot otherwise sits silent until someone hands it real work,
 * so a misunderstood role goes unnoticed until it costs a run. Queue one
 * invisible-prompt turn (like a routine or skill test run) so its first
 * message states how it read its own instructions. The executor gives the
 * "created" trigger no tools (see executor.ts), so this turn can only speak.
 */
export async function enqueueBotIntroRun(deps: RouterDeps, actor: Actor, bot: Bot): Promise<void> {
  const threadId = bot.threadId;
  if (!threadId) return;
  // Scripted is the deterministic test/eval runtime, not a real deployment: an
  // extra automatic run there competes with whatever response a test or eval
  // harness queued next, for a bot it doesn't otherwise get to opt out of.
  if (deps.env.agentRuntime === "scripted") return;
  if ((await modelSetup(deps, actor)).needsModel) return;
  const submitted = await deps.prisma.$transaction((tx) =>
    submitConversationWakeOnce(
      tx,
      { spaceId: actor.spaceId, userId: actor.userId, threadId, botId: bot.id },
      {
        kind: "message",
        trigger: "created",
        payload: { text: BOT_INTRO_PROMPT, internal: true, wakeKey: `bot-intro:${bot.id}` },
      },
    ),
  );
  if (submitted) await deps.events.wakeSessions([submitted.sessionId]);
}


// Typed by the contract it implements: the inferred router type grew past what the compiler
// will serialize (TS7056).
export type RouterContext = {
  actor: Actor | null;
  /** The signed-in session, so a push token ends with the session that registered it. */
  sessionId?: string;
  signal?: AbortSignal;
  /** Re-runs the request's auth so a long-lived stream notices sign-out and revocation. */
  stillAuthorized?: () => Promise<boolean>;
};

function createRouteHost(deps: RouterDeps): any {
  const os = implement(appContract).$context<RouterContext>();
  const ownProfile = deps.ownProfile ?? createOwnProfile(deps.prisma);
  const repos = createRepos(deps.prisma);
  const onboardingDeps = { prisma: deps.prisma, events: deps.events, connectors: deps.connectors };
  const mcpOAuth = deps.mcpOAuth ?? new McpOAuthBroker(deps.prisma, deps.secrets);
  const usesProductIdentity = (row: {
    transport: string;
    endpoint: string | null;
    secretId: string | null;
  }) =>
    Boolean(
      deps.env.firstPartyMcpUrl &&
        row.transport === "streamable_http" &&
        row.endpoint === deps.env.firstPartyMcpUrl &&
        !row.secretId,
    );
  const { productIdentityStatus } = deps;
  async function mcpServerForActor(row: Parameters<typeof mcpServerDto>[0], actor: Actor) {
    return mcpServerDto(
      row,
      usesProductIdentity(row)
        ? await productIdentityStatus(actor)
        : await mcpOAuth.statusFor(row, actor),
    );
  }
  const codexCatalog = deps.codexCatalog ?? new CodexCatalogCache();
  const persistOAuth = (actor: Actor, login: PiOAuthConnected) =>
    persistModelCredential(
      deps,
      actor,
      {
        provider: login.provider,
        plaintext: serializeModelSecret({ kind: "oauth", credential: login.credential }),
        label:
          login.label ??
          listPiCatalog().find((entry) => entry.provider === login.provider)?.providerName,
        modelId: login.modelId,
        thinkingLevel: login.thinkingLevel,
        signal: login.signal,
      },
      codexCatalog,
    );

  const deploymentModel = deps.env.deploymentModelConfigured
    ? { provider: deps.env.defaultProvider }
    : null;
  const favicons = deps.favicons ?? createFaviconResolver();
  const companySites =
    deps.companySites ??
    createCompanySiteResolver({
      store: createPrismaOrganizationLogoStore(deps.prisma),
    });
  const refreshExpiredCredential =
    deps.refreshExpiredModelCredential ??
    ((scope: { userId: string; spaceId: string }, secretId: string, provider: string) =>
      kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider));
  /** A routine may only name a connected model and settings that connection can run. */
  async function assertRoutineModel(
    actor: Actor,
    model: {
      modelProvider?: string | null;
      modelId?: string | null;
      thinkingLevel?: string | null;
    },
  ) {
    const { modelProvider: provider, modelId, thinkingLevel } = model;
    if (!provider || !modelId) return;
    const message = await validateConnectedModelChoice(
      deps.prisma,
      actor,
      provider,
      modelId,
      deploymentModel,
    );
    if (message) throw new ORPCError("BAD_REQUEST", { message });
    if (isCatalogModelChoice(provider, modelId)) {
      const credential = await findModelCredential(deps.prisma, actor, provider, modelId);
      if (!credential && !isDeploymentModelChoice(provider, modelId, deploymentModel)) {
        throw new ORPCError("BAD_REQUEST", { message: "Connect that model provider first" });
      }
      const authError = credential
        ? await validateStoredModelAuth(
            deps.prisma,
            deps.secrets,
            actor.userId,
            credential.secretId,
            provider,
            modelId,
            codexCatalog,
            {
              onExpiredToken: () => refreshExpiredCredential(actor, credential.secretId, provider),
            },
          )
        : undefined;
      if (authError) throw new ORPCError("BAD_REQUEST", { message: authError });
    }
    if (thinkingLevel) {
      const allowed = await allowedThinkingLevels(deps, actor, provider, modelId);
      if (allowed && !allowed.includes(thinkingLevel)) {
        throw new ORPCError("BAD_REQUEST", {
          message: `Thinking level must be one of: ${allowed.join(", ")}`,
        });
      }
    }
  }
  const groupRepos = createGroupRepos(deps.prisma);
  /** Reads the exact CRM role through the caller's authorized connector, then opens its native role workspace. */
  async function openCrmRoleWorkspace(
    context: { actor: Actor; signal?: AbortSignal; stillAuthorized?: () => Promise<boolean> },
    reference: RecruitingCrmRoleReference,
    route: { groupId: string } | { botId: string },
    botIds: string[],
  ) {
    const target = await resolveThreadTarget(deps.prisma, context.actor, route);
    const role = await getRecruitingCrmData(
      {
        prisma: deps.prisma,
        connectors: deps.connectors,
        firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
        signal: context.signal,
        stillAuthorized: context.stillAuthorized,
        reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, route),
      },
      context.actor,
      target,
      { operation: "role", reference },
    );
    return openVerifiedRecruitingCrmWorkspace(deps.prisma, context.actor, {
      target: {
        mcpServerId: reference.sourceId,
        serverRevision: reference.serverRevision,
        organizationId: reference.organizationId,
        crmRoleId: role.role_spec_id,
        crmClientId: role.client_id,
        clientLabel: role.client_label,
        roleLabel: role.role_label,
      },
      verifiedBotId: target.kind === "bot" ? target.botId : target.memberBotIds[0]!,
      botIds,
      roleText: [
        role.role_label,
        role.client_label,
        role.summary,
        role.description,
        role.jd_text,
        role.jd_url,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  }
  /**
   * CRM conversations opened before role workspaces existed have the CRM locator but no native
   * role, so the agent cannot tell which role "who replied" refers to. Attach it when the
   * conversation is opened or sent to.
   */
  async function attachMissingCrmRole(
    context: { actor: Actor; signal?: AbortSignal; stillAuthorized?: () => Promise<boolean> },
    target: { groupId: string; threadId: string; memberBotIds: string[] },
  ) {
    if (!target.groupId.startsWith("recruiting-crm-")) return;
    if (
      await getRecruitingWorkspaceRoleId(deps.prisma, context.actor, { threadId: target.threadId })
    )
      return;
    const reference = (
      await getRecruitingGroupLinks(deps.prisma, context.actor, [target.groupId])
    ).get(target.groupId)?.crmRoleReference;
    if (!reference) return;
    try {
      await openCrmRoleWorkspace(
        context,
        reference,
        { groupId: target.groupId },
        target.memberBotIds,
      );
    } catch (error) {
      // The message still goes out; the conversation simply stays without a linked role.
      getLogger().warn("crm role attach failed", {
        groupId: target.groupId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  /** One admission path for a composer message and for an answer that starts work again. */
  async function sendAsActor(
    actor: Actor,
    input: Parameters<typeof sendThreadMessage>[3] & Parameters<typeof resolveThreadTarget>[2],
  ) {
    const startedAt = performance.now();
    // The admission reads are independent and all complete before any write.
    // Outcomes are reported in the original order (model gate, ownership, teaching) so an
    // unowned bot still answers with the isolation error rather than its teaching state.
    const settled = <T>(promise: Promise<T>) =>
      promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    const [needsModel, resolvedTarget, teaching] = await Promise.all([
      sendNeedsModel(deps, actor),
      settled(resolveThreadTarget(deps.prisma, actor, input)),
      input.botId
        ? settled(assertTeachingSendAllowed(deps.prisma, actor.spaceId, input.botId))
        : { value: undefined },
    ]);
    if (
      needsModel &&
      !(
        deps.env.recruitingModelConfigured &&
        "value" in resolvedTarget &&
        (await isRecruitingThreadTarget(deps.prisma, actor, resolvedTarget.value))
      )
    ) {
      throw new ORPCError("BAD_REQUEST", { message: "Connect a model to start a run." });
    }
    if ("error" in resolvedTarget) throw resolvedTarget.error;
    if ("error" in teaching) throw teaching.error;
    const target = resolvedTarget.value;
    if (target.kind === "group") await attachMissingCrmRole({ actor }, target);
    const authorizedAt = performance.now();
    const result = await sendThreadMessage(
      deps,
      actor,
      target,
      input,
      target.kind === "bot"
        ? (runId) => releaseComputerControl(deps, actor, target.botId, "done", runId)
        : undefined,
    );
    const finishedAt = performance.now();
    getLogger().info("thread.send.timing", {
      threadId: target.threadId,
      kind: target.kind,
      authorizeMs: Math.round(authorizedAt - startedAt),
      sendMs: Math.round(finishedAt - authorizedAt),
      totalMs: Math.round(finishedAt - startedAt),
    });
    return result;
  }
  const taughtSkills = createTaughtSkillsService({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: deps.dataDir,
  });
  const agentSkills = createAgentSkillsService(deps.prisma);

  const authed = os.use(async ({ context, next, path }, input) => {
    if (!context.actor) throw new ORPCError("UNAUTHORIZED");
    return withDatabaseActor(context.actor, async () => {
      const result = await next({ context: { ...context, actor: context.actor! } });
      return { ...result, output: paginateListOutput(path, input, result.output) };
    });
  });

  const ownerOnly = authed.use(({ context, next }) => {
    requireDeploymentOwner(context.actor);
    return next();
  });

  const host = {
    COMPUTER_COMMAND_HISTORY_EVENTS,
    EXPORT_MESSAGE_PAGE_SIZE,
    HANG_UP_PROMPT,
    MAX_COMPUTER_TEXT_FILE_BYTES,
    THREAD_MESSAGE_PAGE_SIZE,
    HEARTBEAT_MS,
    ROSTER_REREAD_MS,
    SESSION_RECHECK_MS,
    agentSkills,
    assertMcpRemoteEndpoint,
    assertRoutineModel,
    attachMissingCrmRole,
    authed,
    bindWaitingTakeoverToControl,
    callMarkerClientNonce,
    clearGoneSandbox,
    codexCatalog,
    companySites,
    computerContext,
    computerScreenContext,
    computerStatus,
    concreteKeepAccountIds,
    connectionContext,
    deploymentDto,
    deploymentModel,
    deps,
    duplicateBotName,
    enqueueBotIntroRun,
    expireStaleComputerControl,
    exportFile,
    favicons,
    groupRepos,
    isUniqueViolation,
    keepComputerAwake,
    lockProviderConnectionScope,
    mapSpaceLifecycleError,
    mapUpdaterError,
    mayUsePrivateEndpoint,
    mcpAssignmentDto,
    mcpOAuth,
    mcpServerDto,
    mcpServerForActor,
    meDto,
    messagingIdentityDto,
    onboardingDeps,
    openCrmRoleWorkspace,
    os,
    ownProfile,
    ownerOnly,
    persistModelCredential,
    persistOAuth,
    prepareAllowedThinkingLevels,
    productIdentityStatus,
    reconcilePendingConnections,
    refreshExpiredCredential,
    releaseComputerControl,
    repos,
    requireBilling,
    requireMailboxBilling,
    runComputerReplace,
    sendAsActor,
    shouldRestoreLocalAfterRemoteRevokeFailure,
    sidebarBotState,
    sidebarGroupState,
    spaceNavigationDto,
    spaceTeardownTimeoutMs,
    taughtSkills,
    throwIfAborted,
    updaterConfig,
    usesProductIdentity,
    withViewOnly,
  };
  return host;
}

// Typed by the contract it implements: the inferred router type grew past what the compiler
// will serialize (TS7056).
export function createRouter(deps: RouterDeps): Router<typeof appContract, RouterContext> {
  const host = createRouteHost(deps);
  return host.os.router({
    ...accounts_botsRoutes(host),
    ...accounts_deploymentRoutes(host),
    ...accounts_spacesRoutes(host),
    ...approvalsRoutes(host),
    ...authRoutes(host),
    ...billingRoutes(host),
    ...computerRoutes(host),
    ...conversations_groupsRoutes(host),
    ...conversations_messagingRoutes(host),
    ...conversations_searchRoutes(host),
    ...conversations_threadsRoutes(host),
    ...filesRoutes(host),
    ...integrations_connectionsRoutes(host),
    ...integrations_mcpRoutes(host),
    ...integrations_setupRoutes(host),
    ...jobsRoutes(host),
    ...recruitingRoutes(host),
    ...settings_capabilitiesRoutes(host),
    ...settings_modelsRoutes(host),
    ...settingsRoutes(host),
    ...voiceRoutes(host),
  });
}

function updaterConfig(deps: RouterDeps): UpdaterProxyConfig {
  return {
    url: deps.env.updaterUrl ?? null,
    token: deps.env.updaterToken ?? null,
    gitSha: deps.env.gitSha,
    imageTag: deps.env.imageTag ?? null,
  };
}

function mapUpdaterError(error: unknown): never {
  if (error instanceof UpdaterProxyError) {
    if (error.status === 401 || error.status === 403) {
      throw new ORPCError("FORBIDDEN", { message: error.message });
    }
    if (error.status >= 500) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: error.message });
    }
    throw new ORPCError("BAD_REQUEST", { message: error.message });
  }
  throw new ORPCError("INTERNAL_SERVER_ERROR", {
    message: error instanceof Error ? error.message : "Update failed.",
  });
}

function sidebarGroupState(group: Group, updatedAt: string): SidebarBotState {
  return {
    groupId: group.id,
    roleId: group.roleId ?? null,
    crmRoleReference: group.crmRoleReference ?? null,
    name: group.name,
    working: group.working === true,
    needsInput: group.needsInput === true,
    unread: group.unread,
    preview: group.preview.slice(0, SIDEBAR_PREVIEW_MAX_LENGTH),
    ...(group.progress === undefined
      ? {}
      : { progress: group.progress, searching: group.searching === true }),
    updatedAt,
  };
}

function sidebarBotState(bot: Bot, updatedAt: string): SidebarBotState {
  const status =
    bot.status === "running"
      ? "running"
      : bot.status === "queued" || bot.status === "leased"
        ? "queued"
        : bot.status === "waiting_input" || bot.status === "waiting_takeover"
          ? "waiting"
          : "idle";
  return {
    botId: bot.id,
    name: bot.name,
    status,
    runErrorId: bot.runErrorId,
    unread: bot.unread,
    // listBots already redacts previews (plain text, peer/background runs skipped); only cap it.
    preview: bot.preview.slice(0, SIDEBAR_PREVIEW_MAX_LENGTH),
    updatedAt,
  };
}

async function spaceNavigationDto(
  deps: RouterDeps,
  actor: Actor,
  repos: ReturnType<typeof createRepos>,
  groupRepos: ReturnType<typeof createGroupRepos>,
  offset = 0,
  deferRoleProgress = false,
): Promise<SpaceNavigation> {
  const currentSpace = await deps.prisma.space.findUnique({
    where: { id: actor.spaceId },
    select: { organizationId: true },
  });
  if (!currentSpace) throw new IsolationError();
  const memberships = await deps.prisma.spaceMember.findMany({
    where: { userId: actor.userId, organizationId: currentSpace.organizationId },
    select: {
      spaceId: true,
      role: true,
      space: { select: { name: true, isDefault: true, deletingAt: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const spaceIds = memberships.map((membership) => membership.spaceId);
  const inactiveSpaceIds = spaceIds.filter((spaceId) => spaceId !== actor.spaceId);
  const [
    currentBots,
    currentGroups,
    inactiveBots,
    inactiveGroups,
    botSections,
    externalConversations,
    contentBots,
    contentGroups,
  ] = await Promise.all([
    repos.listBots(actor, { limit: 200, offset }),
    groupRepos.listGroups(actor, {
      limit: 200,
      offset,
      ...(deferRoleProgress ? { deferRoleProgress } : {}),
    }),
    repos.listSpaceBotsForSpaces(actor, inactiveSpaceIds, { offset }),
    groupRepos.listSpaceGroupsForSpaces(actor, inactiveSpaceIds, { offset }),
    repos.listBotSectionsForSpaces(actor, spaceIds, { offset }),
    createExternalConversationRepos(deps.prisma).listForSpaces(actor, spaceIds, { offset }),
    // Active-only navigation lists miss archived content in other spaces; count any
    // bot/group in the actor's spaces (including another member's) so a shared
    // non-empty space cannot look empty for onboarding redirects.
    deps.prisma.bot.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
    deps.prisma.chatGroup.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
  ]);
  const spacesWithContent = new Set([
    ...contentBots.map((row) => row.spaceId),
    ...contentGroups.map((row) => row.spaceId),
  ]);
  const currentMembership = memberships.find((membership) => membership.spaceId === actor.spaceId);
  if (!currentMembership) throw new IsolationError();
  const botsBySpace = partitionBySpace([...currentBots, ...inactiveBots]);
  const groupsBySpace = partitionBySpace([...currentGroups, ...inactiveGroups]);
  const sectionsBySpace = partitionBySpace(botSections);
  const botsFor = (spaceId: string) => botsBySpace.get(spaceId) ?? [];
  const groupsFor = (spaceId: string) => groupsBySpace.get(spaceId) ?? [];
  const sectionsFor = (spaceId: string) => sectionsBySpace.get(spaceId) ?? [];
  const staleClaimBefore = new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS);

  // Counts include filtered-out groups; an empty mapped page must still advance.
  // Archived bots and roles are not in these pages, so they must not add empty ones.
  const scope = { userId: actor.userId, spaceId: { in: spaceIds } };
  const totals = await Promise.all([
    deps.prisma.bot.count({ where: { ...scope, archivedAt: null } }),
    deps.prisma.chatGroup.count({ where: { ...scope, archivedAt: null } }),
    deps.prisma.botSection.count({ where: scope }),
    deps.prisma.externalConversation.count({ where: scope }),
  ]);
  return {
    nextOffset: Math.max(0, ...totals) > offset + 200 ? offset + 200 : null,
    current: {
      id: actor.spaceId,
      name: currentMembership.space.name,
      bots: currentBots,
      groups: currentGroups,
      externalConversations: externalConversations.filter(
        (conversation) => conversation.spaceId === actor.spaceId,
      ),
      botSections: sectionsFor(actor.spaceId),
    },
    spaces: memberships.map((membership) => {
      const spaceBots = botsFor(membership.spaceId);
      const spaceGroups = groupsFor(membership.spaceId);
      return {
        id: membership.spaceId,
        name: membership.space.name,
        isDefault: membership.space.isDefault,
        hasContent: spacesWithContent.has(membership.spaceId),
        canRename: membership.role === "owner" && membership.space.deletingAt === null,
        canDelete:
          membership.role === "owner" &&
          !membership.space.isDefault &&
          memberships.length > 1 &&
          !spacesWithContent.has(membership.spaceId) &&
          (membership.space.deletingAt === null || membership.space.deletingAt < staleClaimBefore),
        bots: spaceBots.map((bot) => ({
          id: bot.id,
          parentBotId: bot.parentBotId,
          spaceId: bot.spaceId,
          name: bot.name,
          title: bot.title,
          color: bot.color,
          notifyOnFinish: bot.notifyOnFinish,
          pinned: bot.pinned,
          sectionId: bot.sectionId,
          unread: bot.unread,
          preview: bot.preview,
          status: bot.status,
          runErrorId: bot.runErrorId,
          updatedAt: bot.updatedAt,
        })),
        groups: spaceGroups.map((group) => ({
          id: group.id,
          spaceId: group.spaceId,
          name: group.name,
          pinned: group.pinned,
          sectionId: group.sectionId,
          members: group.members,
          preview: group.preview,
          unread: group.unread,
          updatedAt: group.updatedAt,
        })),
        externalConversations: externalConversations.filter(
          (conversation) => conversation.spaceId === membership.spaceId,
        ),
        botSections: sectionsFor(membership.spaceId),
      };
    }),
  };
}

function partitionBySpace<T extends { spaceId: string }>(rows: T[]): Map<string, T[]> {
  const partitioned = new Map<string, T[]>();
  for (const row of rows) {
    const spaceRows = partitioned.get(row.spaceId) ?? [];
    spaceRows.push(row);
    partitioned.set(row.spaceId, spaceRows);
  }
  return partitioned;
}

function hostCredentials(active: boolean, provider: string) {
  return active
    ? { hostCredentialProvider: provider, hostCredentialSource: hostCredentialSource(provider) }
    : { hostCredentialProvider: null, hostCredentialSource: null };
}

async function meDto(
  deps: RouterDeps,
  actor: Actor,
  ownProfile: ReturnType<typeof createOwnProfile>,
): Promise<Me> {
  const [user, setup] = await Promise.all([ownProfile.read(actor), modelSetup(deps, actor)]);
  return {
    ticketBoardEnabled: deps.env.ticketBoardEnabled === true,
    userId: actor.userId,
    email: actor.email,
    name: user.name,
    spaceId: actor.spaceId,
    isDeploymentOwner: actor.isDeploymentOwner,
    needsModel: setup.needsModel,
    defaultProvider:
      setup.credential?.provider ??
      setup.settings?.defaultModelProvider ??
      deps.env.defaultProvider,
    defaultModel:
      setup.credential?.defaultModel ?? setup.settings?.defaultModelId ?? deps.env.defaultModel,
    // Set only while the active default is the deployment's own, running on host credentials.
    ...hostCredentials(
      !setup.credential &&
        !setup.settings?.defaultModelProvider &&
        Boolean(deps.env.deploymentModelHostCredentials),
      deps.env.defaultProvider,
    ),
    computerHost: computerHostFor(setup.settings?.computerHost, deps.env.sandboxProvider),
    canChooseHostComputer: actor.isDeploymentOwner && deps.env.sandboxProvider === "docker",
    sandboxProvider: deps.env.sandboxProvider,
    avatarStyle: user.avatarStyle === "robot" ? "robot" : "organic",
    billingEnabled: Boolean(deps.billing) && !actor.isDeploymentOwner,
  };
}

function requireBilling(deps: RouterDeps): BillingService {
  if (!deps.billing) throw new ORPCError("NOT_FOUND", { message: "Billing is not enabled" });
  return deps.billing;
}

function requireMailboxBilling(deps: RouterDeps): MailboxBillingService {
  if (!deps.mailboxBilling)
    throw new ORPCError("NOT_FOUND", { message: "Mailbox purchases are not enabled" });
  return deps.mailboxBilling;
}

/** The send gate only needs to know whether a model exists; skip the lookups when the deployment provides one. */
async function sendNeedsModel(deps: RouterDeps, actor: Actor): Promise<boolean> {
  if (deps.env.agentRuntime === "scripted" || deps.env.deploymentModelConfigured) return false;
  return !(await findDefaultModelCredential(deps.prisma, actor));
}

async function modelSetup(deps: RouterDeps, actor: Actor) {
  const [credential, settings] = await Promise.all([
    findDefaultModelCredential(deps.prisma, actor),
    deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { defaultModelProvider: true, defaultModelId: true, computerHost: true },
    }),
  ]);
  const hasDeployment = Boolean(deps.env.deploymentModelConfigured);
  return {
    credential,
    settings,
    needsModel: deps.env.agentRuntime !== "scripted" && !credential && !hasDeployment,
  };
}

/**
 * Thinking levels a caller may set for a provider/model. Catalog models answer from
 * `thinkingLevels`; unknown catalog ids return undefined (no check). OpenAI-compatible
 * connections only advertise levels when the stored endpoint's saved model matches.
 */
async function prepareAllowedThinkingLevels(
  deps: RouterDeps,
  actor: Actor,
  provider: string,
  modelId: string,
): Promise<{ allowed: string[] | undefined; secret?: { id: string; ciphertext: string } }> {
  if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
    return {
      allowed: listPiCatalog().find((item) => item.provider === provider && item.id === modelId)
        ?.thinkingLevels,
    };
  }
  let allowed: string[] | undefined = ["off"];
  let savedSecret: { id: string; ciphertext: string } | undefined;
  const credential = await findModelCredential(deps.prisma, actor, provider, modelId);
  if (credential && credential.defaultModel === modelId) {
    const secret = await deps.prisma.secret.findFirst({
      where: { id: credential.secretId, userId: actor.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (secret) {
      savedSecret = { id: credential.secretId, ciphertext: secret.ciphertext };
      try {
        allowed =
          modelCredentialDto(
            credential,
            await deps.secrets.load(secret.ciphertext, credential.secretId),
          ).thinkingLevels ?? allowed;
      } catch {
        // Unreadable connections must not advertise reasoning support.
      }
    }
  }
  return { allowed, secret: savedSecret };
}

async function allowedThinkingLevels(
  ...args: Parameters<typeof prepareAllowedThinkingLevels>
): Promise<string[] | undefined> {
  return (await prepareAllowedThinkingLevels(...args)).allowed;
}

async function computerStatus(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  let bot = await repos.getBot(actor, botId);
  if (await expireStaleComputerControl(deps, bot.computer)) {
    bot = await repos.getBot(actor, botId);
  }
  const busyBotName = await resolveBusyBotName(deps.prisma, {
    computerId: bot.computer?.id,
    botId,
    botName: bot.name,
  });
  return toComputerStatus(botId, bot.computer, busyBotName);
}

/** Hand the user's screen control for this bot back, continuing any run waiting on it. */
async function releaseComputerControl(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  reason?: ComputerReleaseReason,
  expectedRunId?: string,
): Promise<void> {
  let bot = await createRepos(deps.prisma).getBot(actor, botId);
  if (!bot.computer) {
    if (expectedRunId !== undefined) return;
    throw new IsolationError();
  }
  const unopenedTakeover =
    expectedRunId !== undefined &&
    bot.computer.controlHolder === "none" &&
    bot.computer.controlBotId === null &&
    bot.computer.controlLeaseId === null &&
    bot.computer.controlRunId === expectedRunId;
  if (unopenedTakeover) {
    const released = await deps.events.finalizeComputerControlRelease({
      spaceId: actor.spaceId,
      computerId: bot.computer.id,
      botId: bot.id,
      runId: expectedRunId,
      leaseId: null,
      holder: "bot",
      reason: reason ?? "released",
    });
    if (released) {
      await enqueueTakeoverContinuation(deps, released.runId);
      scheduleComputerSleep(deps.jobs, bot.computer.id);
      return;
    }
    bot = await createRepos(deps.prisma).getBot(actor, botId);
    if (!bot.computer) return;
  }
  const controlBotId = bot.computer.controlBotId;
  const controlLeaseId = bot.computer.controlLeaseId;
  if (bot.computer.controlHolder !== "user" || !controlBotId || controlBotId !== bot.id) return;
  if (expectedRunId !== undefined && bot.computer.controlRunId !== expectedRunId) return;
  if (!hasActiveComputerControl(bot.computer) || !controlLeaseId) {
    // Stale controlHolder=user. Prefer expiry (revokes provider control). If a lease id
    // remains after a failed revoke, keep it so reconciliation can retry.
    if (controlLeaseId) {
      await expireComputerControl(deps, bot.computer.id, controlLeaseId).catch(() => undefined);
    } else {
      await clearInactiveUserComputerControl(deps.prisma, bot.computer.id);
    }
    return;
  }
  await revokeScreenControl(
    deps,
    bot.computer,
    computerContext(actor, controlBotId, "screen.release"),
    controlLeaseId,
  );

  const released = await deps.events.finalizeComputerControlRelease({
    spaceId: actor.spaceId,
    computerId: bot.computer.id,
    botId: controlBotId,
    runId: bot.computer.controlRunId,
    leaseId: controlLeaseId,
    holder: "bot",
    reason: reason ?? "released",
  });
  if (!released) return;
  // The lease-specific key makes this cancellation safe after a replacement takeover.
  await deps.jobs
    .cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId))
    .catch((error) => {
      // The expired job is harmless after the lease is cleared, so do not report a
      // failed release after the transaction has committed.
      getLogger().error("computer control expiry cancellation", error);
    });

  await enqueueTakeoverContinuation(deps, released.runId);
  scheduleComputerSleep(deps.jobs, bot.computer.id);
}

async function runComputerReplace(
  deps: RouterDeps,
  context: { actor: Actor },
  botId: string,
  mode: "recover" | "reset" | "update",
  operationId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  const bot = await repos.getBot(context.actor, botId);
  if (!bot.computer) throw new IsolationError();
  if (mode === "update" && !computerSupportsUpdate(bot.computer.kind)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Computer update is not available on this device",
    });
  }
  const manualRunId = `${mode}:${randomUUID()}`;
  let lease: ComputerExecutionLease | null;
  try {
    lease = await acquireComputerExecutionLease(deps.prisma, {
      computerId: bot.computer.id,
      runId: manualRunId,
      botId: bot.id,
    });
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    }
    throw error;
  }
  try {
    await replaceComputer(
      deps,
      bot.computer.id,
      mode,
      {
        ...computerContext(context.actor, bot.id, operationId),
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      },
      "none",
      undefined,
      { handBackIdleTakeover: true },
    );
    scheduleComputerSleep(deps.jobs, bot.computer.id);
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    }
    throw error;
  } finally {
    await releaseComputerExecutionLease(deps.prisma, lease);
  }
  return computerStatus(deps, context.actor, botId);
}

async function expireStaleComputerControl(
  deps: RouterDeps,
  computer:
    | (NonNullable<Parameters<typeof hasActiveComputerControl>[0]> & {
        id: string;
        controlHolder?: string;
      })
    | null
    | undefined,
): Promise<boolean> {
  if (!computer || hasActiveComputerControl(computer)) return false;
  if (computer.controlHolder !== "user") {
    // Holder "none" with a surviving lease id is a revoke that failed mid-expiry;
    // retry it so the row does not sit busy forever.
    if (computer.controlLeaseId) {
      await expireComputerControl(deps, computer.id, computer.controlLeaseId).catch(
        () => undefined,
      );
      return true;
    }
    return false;
  }
  const leaseId = computer.controlLeaseId;
  // Keep a failed revoke's lease id so reconciliation can retry provider shutdown.
  if (leaseId) {
    await expireComputerControl(deps, computer.id, leaseId).catch(() => undefined);
    return true;
  }
  return clearInactiveUserComputerControl(deps.prisma, computer.id).catch(() => false);
}

/** When the user already holds control during waiting_takeover, bind controlRunId so
 * takeoverRequested becomes true and release can resume the waiting run. */
async function bindWaitingTakeoverToControl(
  deps: RouterDeps,
  input: {
    spaceId: string;
    threadId: string | null | undefined;
    botId: string;
    computerId: string;
    controlLeaseId: string;
    controlRunId: string | null;
  },
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    // Lock the execution lease so a reclaimed fence/run cannot be bound by a stale read.
    const locked = await tx.$queryRaw<Array<{ runId: string; fence: number }>>`
      SELECT "runId", fence FROM computer_execution_leases
      WHERE "computerId" = ${input.computerId} AND "botId" = ${input.botId}
      FOR UPDATE`;
    const executionLease = locked[0];
    if (!executionLease) return;

    const executionRun = await tx.run.findUnique({
      where: { id: executionLease.runId },
      select: { botId: true, status: true },
    });
    const waitingForTakeover =
      executionRun?.botId === input.botId && executionRun.status === "waiting_takeover";
    if (!waitingForTakeover) return;
    if (input.controlRunId === executionLease.runId) return;

    // Confirm the locked lease row still matches before writing controlRunId.
    const leaseStillCurrent = await tx.computerExecutionLease.count({
      where: {
        computerId: input.computerId,
        botId: input.botId,
        runId: executionLease.runId,
        fence: executionLease.fence,
      },
    });
    if (leaseStillCurrent !== 1) return;

    const bound = await tx.computer.updateMany({
      where: {
        id: input.computerId,
        controlLeaseId: input.controlLeaseId,
        controlBotId: input.botId,
      },
      data: { controlRunId: executionLease.runId },
    });
    if (bound.count !== 1 || !input.threadId) return;

    await deps.events.append({
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "computer.takeover.granted",
      payload: { leaseId: input.controlLeaseId, takeoverRequested: true },
    });
  });
}

async function computerScreenContext(
  prisma: PrismaClient,
  actor: Actor,
  computerId: string,
  botId: string,
  operationId: string,
): Promise<AdapterContext> {
  const context = computerContext(actor, botId, operationId);
  const lease = await prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId, botId } },
    select: { runId: true, fence: true, expiresAt: true },
  });
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return context;
  return { ...context, screenLeaseId: screenLeaseIdForRun(lease, lease.runId) };
}

async function deploymentDto(prisma: PrismaClient, sandboxProvider: string) {
  const [settings, configured] = await Promise.all([
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: {
        senderSelfSetup: true,
        supportEmail: true,
        ownerUserId: true,
        signupsEnabled: true,
        signupAllowlist: true,
        defaultModelProvider: true,
        defaultModelId: true,
        computerHost: true,
      },
    }),
    prisma.deploymentSettings.count({
      where: { id: "default", deploymentModelCredentialCipher: { not: "" } },
    }),
  ]);
  const { plans, poolMailboxes } = await accountPlansOverview(prisma);
  return {
    plans,
    poolMailboxes,
    senderSelfSetup: settings?.senderSelfSetup ?? false,
    supportEmail: settings?.supportEmail ?? null,
    ownerUserId: settings?.ownerUserId ?? null,
    signupsEnabled: settings?.signupsEnabled ?? true,
    signupAllowlist: settings?.signupAllowlist
      ? settings.signupAllowlist.split(",").filter(Boolean)
      : [],
    hasDeploymentModelCredential: configured > 0,
    defaultProvider: settings?.defaultModelProvider ?? null,
    defaultModel: settings?.defaultModelId ?? null,
    computerHost: computerHostFor(settings?.computerHost, sandboxProvider),
    canChooseHostComputer: sandboxProvider === "docker",
    sandboxProvider,
  };
}

function computerHostFor(
  stored: string | null | undefined,
  sandboxProvider: string,
): "docker" | "this-mac" | null {
  if (sandboxProvider === "desktop") return "this-mac";
  if (sandboxProvider !== "docker") return null;
  if (stored === "this-mac" || stored === "docker") return stored;
  return null;
}

async function persistModelCredential(
  deps: RouterDeps,
  actor: Actor,
  input: {
    provider: string;
    plaintext: string;
    label?: string;
    modelId?: string;
    thinkingLevel?: string | null;
    supportsImages?: boolean;
    signal?: AbortSignal;
  },
  codexCatalog: CodexLiveCatalog,
) {
  throwIfAborted(input.signal);
  const requestedModelId = usableModelId(input.modelId);
  const authError = requestedModelId
    ? validateModelAuthAvailability(input.provider, requestedModelId, input.plaintext)
    : undefined;
  // The backend's live catalog can clear a static OAuth exclusion for the
  // account this credential signs into (e.g. Codex Spark on ChatGPT plans).
  if (
    authError &&
    requestedModelId &&
    !(await codexLiveListsModel(
      codexCatalog,
      actor.userId,
      parseModelSecret(input.plaintext),
      requestedModelId,
    ))
  ) {
    throw new ORPCError("BAD_REQUEST", { message: authError });
  }
  const defaultModel =
    requestedModelId ??
    defaultCatalogModelId(input.provider, input.plaintext) ??
    usableModelId(deps.env.defaultModel);
  const allowedThinking = defaultModel
    ? await allowedThinkingLevels(deps, actor, input.provider, defaultModel)
    : undefined;
  const stored = await deps.secrets.put(input.plaintext, {
    operationId: "cred",
    traceId: "cred",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: input.signal ?? new AbortController().signal,
  });
  throwIfAborted(input.signal);
  const cred = await withSerializableRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        throwIfAborted(input.signal);
        const existing = await tx.userModelCredential.findFirst({
          where: { userId: actor.userId, provider: input.provider },
          orderBy: newestModelCredentialOrder,
        });
        throwIfAborted(input.signal);
        const secret = await tx.secret.create({
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: null,
            kind: "model",
            ciphertext: stored.ciphertext,
          },
        });
        throwIfAborted(input.signal);
        const credential = !existing
          ? await tx.userModelCredential.create({
              data: {
                userId: actor.userId,
                provider: input.provider,
                label: input.label ?? input.provider,
                secretId: secret.id,
                supportsImages: input.supportsImages ?? false,
              },
            })
          : await tx.userModelCredential.update({
              where: { id: existing.id },
              data: {
                label: input.label ?? input.provider,
                secretId: secret.id,
                ...(input.supportsImages !== undefined
                  ? { supportsImages: input.supportsImages }
                  : {}),
              },
            });
        throwIfAborted(input.signal);
        let thinkingLevel = input.thinkingLevel;
        if (thinkingLevel === undefined) {
          // A stored effort only carries over while it still names this model.
          const previous = await tx.spaceModelPreference.findFirst({
            where: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              credentialId: credential.id,
            },
            select: { modelId: true, thinkingLevel: true },
          });
          thinkingLevel =
            previous?.modelId === usableModelId(defaultModel) ? previous.thinkingLevel : null;
        }
        // Connect and limit saves can still carry an effort chosen for the previous
        // model. Keep it only when this model supports it; otherwise clamp or clear.
        thinkingLevel = defaultModel
          ? clampCatalogThinkingLevel(thinkingLevel, allowedThinking)
          : null;
        await selectSpaceModelPreference(tx, actor, credential.id, defaultModel, thinkingLevel);
        throwIfAborted(input.signal);
        if (existing) {
          await deleteUnreferencedCredentialSecret(tx, {
            credentialKind: "model",
            credentialId: existing.id,
            secretId: existing.secretId,
          });
          throwIfAborted(input.signal);
        }
        return { ...credential, isDefault: true, defaultModel };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return modelCredentialDto(cred, input.plaintext);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

/**
 * The provider killed this sandbox (idle timeout) while the row still says running. Clear the
 * dead ref so the UI offers a boot instead of 500ing, and rethrow anything else. Leave any
 * active control lease alone: expireComputerControl owns that release (provider screen-control,
 * events, takeover continuation).
 */
async function clearGoneSandbox(
  deps: RouterDeps,
  computer: { id: string; providerRef: string | null },
  error: unknown,
): Promise<null> {
  if (!isSandboxGoneError(error)) throw error;
  getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
  await deps.prisma.computer.updateMany({
    where: { id: computer.id, providerRef: computer.providerRef },
    data: { state: "stopped", providerRef: null },
  });
  return null;
}

async function keepComputerAwake(deps: RouterDeps, computerId: string) {
  await deps.prisma.computer.updateMany({
    where: { id: computerId, state: "running" },
    data: { updatedAt: new Date() },
  });
  scheduleComputerSleep(deps.jobs, computerId);
}

function withViewOnly(url: string, viewOnly: boolean) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("view_only", viewOnly ? "true" : "false");
    return parsed.toString();
  } catch {
    const join = url.includes("?") ? "&" : "?";
    return `${url}${join}view_only=${viewOnly ? "true" : "false"}`;
  }
}

/** Valid UTF-8 stays readable text; anything else is base64 so the bytes survive the JSON. */
function exportFile(path: string, content: Uint8Array): ExportManifest["files"][number] {
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    };
  } catch {
    return { path, content: Buffer.from(content).toString("base64"), encoding: "base64" };
  }
}

function duplicateBotName(name: string) {
  return `${name.slice(0, 75)} copy`;
}

const _ACTIVE_CHANNEL_MEMBERS = {
  where: { status: { in: ["invited", "approved"] } },
  select: { id: true },
};

async function messagingIdentityDto(
  prisma: PrismaClient,
  identity: { id: string; provider: string; address: string; botId: string },
) {
  const bot = await prisma.bot.findUnique({
    where: { id: identity.botId },
    select: { name: true },
  });
  return {
    id: identity.id,
    provider: identity.provider,
    address: identity.address,
    botId: identity.botId,
    botName: bot?.name ?? "Assistant",
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

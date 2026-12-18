import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import {
  AdminFreezeLabelSetInput,
  AdminLabelOverviewSchema,
  AdminLabelSetInput,
  AdminLabelSetSchema,
  AdminLabelSetSummarySchema,
  AdminSaveLabelInput,
} from "./admin-labels.js";
import {
  AdminApproveWaitlistInput,
  AdminApproveWaitlistOutput,
  AdminOrganizationsInput,
  AdminOrganizationsOutput,
  AdminPoolPeopleInput,
  AdminPoolPeopleOutput,
  AdminPoolQueryInput,
  AdminPoolQueryOutput,
  AdminWaitlistInput,
  AdminWaitlistOutput,
} from "./admin-pool.js";
import { AiConsentQuerySchema, AiConsentStatusSchema } from "./ai-consent.js";
import {
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BASE64_LENGTH,
  ATTACHMENT_MAX_COUNT,
} from "./attachments.js";
import {
  AccountPlanSchema,
  ActionApprovalRuleSchema,
  AgentSkillCatalogEntrySchema,
  AgentSkillSchema,
  AppBootstrapSchema,
  ArtifactSchema,
  ArtifactVersionSchema,
  ArtifactWithContentSchema,
  AvatarStyleSchema,
  BillingStatusSchema,
  BotMcpServerSchema,
  BotSchema,
  BotSectionSchema,
  CapabilityInstallSchema,
  ComputerModeSchema,
  ComputerReleaseReasonSchema,
  ComputerStatusSchema,
  ComputerUpdateSchema,
  ConnectionCatalogItemSchema,
  ConnectionSchema,
  CreateAgentSkillInput,
  CreateBotInput,
  CreateGroupInput,
  CreateRoutineInput,
  CreateScratchpadItemInput,
  DeploymentSettingsSchema,
  EffortModeSchema,
  ExportManifestSchema,
  GroupDetailSchema,
  GroupSchema,
  IntegrationCatalogResultSchema,
  InternalUsageCostsSchema,
  MailboxPurchaseStatusSchema,
  McpServerConfigInput,
  McpServerSchema,
  MemoryDocumentSchema,
  MemoryRevisionSchema,
  MeSchema,
  MessagingStatusSchema,
  ModelCatalogEntrySchema,
  ModelConnectInputSchema,
  ModelCredentialSchema,
  ModelOAuthBeginSchema,
  ReorderBotsInput,
  RoutineSchema,
  ScratchpadItemSchema,
  ScratchpadItemStatusSchema,
  ServerUpdateCheckSchema,
  ServerUpdateRequestSchema,
  ServerUpdateRunSchema,
  ServerUpdateStatusSchema,
  SharedRoutineSchema,
  SkillPlaybookSchema,
  SpaceNavigationSchema,
  SpaceSchema,
  StandingChoicesSchema,
  TaughtSkillSchema,
  TeachRecordingEventSchema,
  ThinkingLevelSchema,
  ThreadBackgroundTaskSchema,
  ThreadMessagePageSchema,
  ThreadSnapshotSchema,
  UpdateAgentSkillInput,
  UpdateBotInput,
  UpdateGroupInput,
  UpdateRoutineInput,
  UsageCostsSchema,
  UsageRecordSchema,
  VoiceCatalogEntrySchema,
  VoiceCredentialSchema,
  VoiceInfoSchema,
  VoiceStatusSchema,
  WorkMetricsSchema,
} from "./domain.js";
import {
  AskAnswerSchema,
  CanvasJsonSchema,
  ClientTimeZone,
  ComputerCommandSchema,
  ProductEventSchema,
  UiLocaleTag,
} from "./events.js";
import { Id, IsoDate } from "./ids.js";
import {
  EditRecruitingClientCompanyInput,
  RecruitingClientCompanySchema,
} from "./recruiting-client-company.js";
import {
  IntegrationProviderConfigSchema,
  IntegrationSetupStateSchema,
  SaveJudgeInputSchema,
} from "./integration-settings.js";
import { McpOAuthConfigInput } from "./mcp.js";
import {
  MessageFeedbackDetailSchema,
  MessageFeedbackReportSchema,
  MessageReactionSchema,
} from "./reactions.js";
import {
  CreateRecruitingCandidateNoteInput,
  CreateRecruitingReminderInput,
  CreateRecruitingRoleInput,
  DeleteRecruitingCandidateNoteInput,
  DeleteRecruitingReminderInput,
  EditRecruitingCriteriaInput,
  EditRecruitingRequirementsInput,
  EditRecruitingRoleFactsInput,
  EditRecruitingRoleIdealsInput,
  ListCandidateMaterialsInput,
  ListCandidateMaterialsOutput,
  ListRoleResumeHoldersInput,
  ListRoleResumeHoldersOutput,
  ListRecruitingCandidateNotesInput,
  ListRecruitingCandidateNotesOutput,
  ListRecruitingCandidateSourcesInput,
  ListRecruitingCandidateSourcesOutput,
  ListRecruitingCandidatesInput,
  ListRecruitingCandidatesOutput,
  ListRecruitingFeedbackInput,
  ListRecruitingFeedbackOutput,
  ListRecruitingRemindersInput,
  ListRecruitingRemindersOutput,
  ReadRecruitingSourceInput,
  ReadRecruitingViewInput,
  RecordRecruitingProfileViewInput,
  RecruitingCalibrationRoundOutput,
  RecruitingCandidateFeedbackSelectionSchema,
  RecruitingCandidateNoteSchema,
  RecruitingCandidateReportSchema,
  RecruitingChatContextSchema,
  RecruitingCorrespondenceInputPage,
  RecruitingCorrespondenceReferenceSchema,
  RecruitingCorrespondenceSchema,
  RecruitingCrmDataInputSchema,
  RecruitingCrmDataOutputSchema,
  RecruitingCrmSyncInputFields,
  RecruitingCrmSyncOutputSchema,
  RecruitingId,
  RecruitingSavedProfileSchema,
  RecruitingOverviewEventSchema,
  RecruitingProfileActivityInput,
  RecruitingProfileActivityOutput,
  RecruitingProfileViewSchema,
  RecruitingReminderSchema,
  RecruitingResearchSavedObservationSchema,
  RecruitingRoleCampaignSchema,
  RecruitingRoleCandidatesInputFields,
  RecruitingRoleCandidatesOutputSchema,
  RecruitingRoleRevisionSchema,
  RecruitingRoleSchema,
  RestorePreviousRecruitingCriteriaInput,
  ReviseRecruitingRoleInput,
  SetRecruitingCandidateShortlistInput,
  SetRecruitingCandidateShortlistOutput,
  UpdateRecruitingCandidateNoteInput,
  UpdateRecruitingReminderInput,
} from "./recruiting.js";
import {
  ListRecruitingCandidateFocusInput,
  ListRecruitingCandidateFocusOutput,
  ListRecruitingContactTouchesInput,
  ListRecruitingContactTouchesOutput,
  LogRecruitingContactTouchInput,
  RecruitingCandidateFocusSchema,
  RecruitingClientHandoffInput,
  RecruitingClientHandoffOutput,
  RecruitingContactSummaryInput,
  RecruitingContactSummarySchema,
  RecruitingContactTouchSchema,
  SetRecruitingCandidateFocusInput,
} from "./recruiting-follow-up.js";
import {
  RecruitingAccountViewInputSchema,
  RecruitingAccountViewOutputSchema,
} from "./recruiting-account.js";
import {
  RecruitingAnalyticsInputSchema,
  RecruitingAnalyticsOutputSchema,
  RecruitingAnalyticsPeopleInputSchema,
  RecruitingAnalyticsPeopleOutputSchema,
  RecruitingSearchQualityInputSchema,
  RecruitingSearchQualityOutputSchema,
} from "./recruiting-analytics.js";
import {
  ListRecruitingContactsInput,
  ListRecruitingContactsOutput,
  RecruitingContactFacetsOutput,
  UpdateRecruitingContactTagsInput,
} from "./recruiting-contacts.js";
import {
  RecruitingCrmRoleReferenceSchema,
  RecruitingCrmSyncedRolesSchema,
} from "./recruiting-crm.js";
import {
  GlobalRecruitingInboxInputSchema,
  GlobalRecruitingInboxOutputSchema,
  GlobalRecruitingInboxSummaryOutputSchema,
} from "./recruiting-global-inbox.js";
import {
  ClearRecruitingFailedSendInput,
  MarkRecruitingThreadHandledInput,
  RecruitingTodayOutputSchema,
} from "./recruiting-today.js";
import {
  ListRecruitingInboxInputSchema,
  MarkRecruitingInboxInputSchema,
  RecruitingInboxReadStateSchema,
} from "./recruiting-inbox.js";
import { RecruitingRequestProgressSchema } from "./recruiting-request-progress.js";
import {
  ListRecruitingInterviewOutcomesInput,
  ListRecruitingInterviewOutcomesOutput,
  RecordRecruitingInterviewOutcomeInput,
  RecruitingInterviewOutcomeRecordSchema,
  RecruitingSchedulingPlanInputSchema,
  RecruitingSchedulingPlanSchema,
  RecruitingSchedulingSlotSchema,
} from "./recruiting-scheduling.js";
import { ListSentPeopleInput, ListSentPeopleOutput } from "./recruiting-sent-people.js";
import {
  CandidateContactInputSchema,
  CandidateContactOutputSchema,
  CandidateEmailLookupInputSchema,
  CandidateEmailLookupOutputSchema,
  RecruitingSequenceInputSchema,
  RecruitingSequenceOutputSchema,
} from "./recruiting-sequences.js";
import {
  RoutineHistorySchema,
  RoutineRunCursorSchema,
  RunsListOutputSchema,
  RunTraceSchema,
} from "./runs.js";
import { RecruitingSearchTargetsOutputSchema, SearchQueryOutputSchema } from "./search.js";

const listPageFields = { offset: z.number().int().min(0).max(1000000).optional() };

const sidebarPage = z.object({
  offset: z.number().int().min(0).default(0),
  archived: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).optional(),
});

const draftEvent = {
  messageId: Id.max(128),
  source: z.enum(["chat", "question"]),
  field: z.enum(["composer", "card"]),
};
const DraftFeedbackSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...draftEvent, action: z.literal("shown") }),
  z.strictObject({
    ...draftEvent,
    action: z.literal("accepted"),
    method: z.enum(["tab", "space", "button"]),
  }),
]);
export type DraftFeedback = z.infer<typeof DraftFeedbackSchema>;

const TurnMs = z.number().int().nonnegative().max(86_400_000);
const botId = z.object({ botId: Id });
const groupId = z.object({ groupId: Id });
const recruitingWorkspace = z.strictObject({
  role: RecruitingRoleSchema,
  revision: RecruitingRoleRevisionSchema,
});
const CompanySiteAnswer = z.object({
  host: z.string().nullable(),
  icon: z.string().optional(),
  retry: z.boolean().optional(),
});

export const MailReplyMessageFilterSchema = z
  .strictObject({
    sourceId: Id,
    mailbox: z.string().trim().toLowerCase().min(1).max(512),
    threadId: Id.optional(),
    emailIds: z.array(Id).min(1).max(50).optional(),
  })
  .refine(
    (input) => Boolean(input.threadId || input.emailIds?.length),
    "Provide an original email or mail thread",
  );
export type MailReplyMessageFilter = z.infer<typeof MailReplyMessageFilterSchema>;

/**
 * The conversation a request is about: exactly one of a bot or a group. A union, so a call that
 * names neither (or both) is a type error at the caller, not a 400 at runtime.
 */
const threadTarget = z.union([
  z.object({ botId: Id, groupId: z.undefined().optional() }),
  z.object({ groupId: Id, botId: z.undefined().optional() }),
]);
export type ThreadTargetInput = z.infer<typeof threadTarget>;
/** A thread-target input with more fields. */
const targeted = <T extends z.ZodRawShape>(shape: T) => threadTarget.and(z.object(shape));

const WorkEstimateOutput = z
  .strictObject({
    kind: z.enum(["search", "emails"]),
    people: z.number().int().nonnegative(),
    startedAt: z.string(),
    estimateMs: z.number().int().positive().nullable(),
    longSearch: z.enum(["ask", "email", "wait"]).optional(),
  })
  .nullable();

const structuredMentionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
]);

const threadSendInput = targeted({
  text: z.string().optional(),
  correspondenceReference: RecruitingCorrespondenceReferenceSchema.optional(),
  recruitingContext: RecruitingChatContextSchema.optional(),
  /** The sender's interface language, so replies can name controls as the screen shows them. */
  uiLocale: UiLocaleTag.optional(),
  /** The sender's device time zone, so the agent can state times in it. */
  timeZone: ClientTimeZone.optional(),
  artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
  /** Steer the current reply, or wait until it has finished speaking. */
  queueMode: z.enum(["steer", "follow_up"]).optional(),
  /** Bare bot ids (legacy) or typed mention chips from the composer. */
  mentions: z
    .array(z.union([Id, structuredMentionTarget]))
    .max(64)
    .optional(),
  /** Mentioned connectors that have no connection row yet, so no mention id: by display name. */
  connectorNames: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().trim().min(1).optional(),
  clientNonce: z.string().min(1).max(200).optional(),
}).superRefine((input, ctx) => {
  const text = input.text?.trim() ?? "";
  const artifactIds = input.artifactIds ?? [];
  if (!text && artifactIds.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "Provide text or at least one attachment",
      path: ["text"],
    });
  }
  if (input.replyQuote && !input.replyToMessageId) {
    ctx.addIssue({
      code: "custom",
      message: "replyQuote requires replyToMessageId",
      path: ["replyQuote"],
    });
  }
});

const spaceName = z.string().trim().min(1).max(60);

export const SIDEBAR_PREVIEW_MAX_LENGTH = 120;
/** One sidebar frame: a bot's busy state, unread flag and redacted preview as of `updatedAt`. */
export const SidebarBotStateSchema = z.object({
  botId: Id.optional(),
  /** A role's conversation; its frame carries `working` and `needsInput` instead of `status`. */
  groupId: Id.optional(),
  roleId: Id.nullable().optional(),
  crmRoleReference: GroupSchema.shape.crmRoleReference.nullable(),
  /** The bot's or role's current name; a rename (such as a new role's saved title) shows at once. */
  name: z.string().optional(),
  status: z.enum(["idle", "queued", "running", "waiting"]).optional(),
  /** The bot's last failed run, for the sidebar's error mark; null when the last run did not fail. */
  runErrorId: Id.nullable().optional(),
  working: z.boolean().optional(),
  needsInput: z.boolean().optional(),
  unread: z.boolean().optional(),
  preview: z.string().max(SIDEBAR_PREVIEW_MAX_LENGTH).optional(),
  /** Unique, Exa-verified people shown for the current recruiter request. */
  progress: RecruitingRequestProgressSchema.optional(),
  searching: z.boolean().optional(),
  /** Recruiting rows changed; `roleId` names the role, null for account-wide rows (mail, CRM). */
  recruiting: z
    .object({
      roleId: Id.nullable(),
      /** The table the change came from, so a screen re-reads only what depends on it. */
      table: z.string().nullable().optional(),
      /** The saved person a candidate row change belongs to, so a screen reads just that person. */
      candidateKey: z.string().nullable().optional(),
      /** That person's shown fields from the changed row, so a screen can show them before reading. */
      person: z
        .object({
          name: z.string().nullable().optional(),
          title: z.string().nullable().optional(),
          company: z.string().nullable().optional(),
          location: z.string().nullable().optional(),
          linkedinUrl: z.string().nullable().optional(),
          grade: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
  updatedAt: IsoDate,
});
export type SidebarBotState = z.infer<typeof SidebarBotStateSchema>;

/** An account's request for its one free sending address. */
export const FreeAddressRequest = z.object({
  state: z.enum(["setting_up", "ready", "failed"]),
  /** The address, once chosen. */
  email: z.string().nullable(),
  /** Every sending address the account holds once ready, oldest first. */
  addresses: z.array(z.string()),
});
export type FreeAddressRequest = z.infer<typeof FreeAddressRequest>;

export const appContract = {
  aiConsent: {
    status: oc.input(AiConsentQuerySchema).output(AiConsentStatusSchema),
    allow: oc
      .input(
        z.object({
          scope: z.string(),
          version: z.string(),
          keys: z.array(z.string()).min(1).max(200),
        }),
      )
      .output(AiConsentStatusSchema),
    revoke: oc.input(z.object({ key: z.string().nullable() })).output(AiConsentStatusSchema),
  },
  health: oc.output(z.object({ ok: z.literal(true), version: z.string() })),
  /** A crash in the signed-in user's browser, so the team sees it; logged only. */
  reportClientError: oc
    .input(
      z.object({
        kind: z.enum(["render", "error", "unhandledrejection"]),
        message: z.string().max(1_000),
        stack: z.string().max(8_000).optional(),
        componentStack: z.string().max(8_000).optional(),
        /** Path of the page, without its query string. */
        path: z.string().max(500),
      }),
    )
    .output(z.object({ ok: z.literal(true) })),
  me: oc.output(MeSchema),
  billing: {
    status: oc.output(BillingStatusSchema),
    checkout: oc.output(z.object({ url: z.string().url() })),
    portal: oc.output(z.object({ url: z.string().url() })),
    mailboxes: oc.output(MailboxPurchaseStatusSchema),
    /** Pays for `packs` mailbox packs in all: a checkout to start, else more packs charged now. */
    buyMailboxes: oc
      .input(z.object({ packs: z.number().int().min(1).max(20) }))
      .output(z.object({ url: z.string().url().nullable(), packs: z.number().int() })),
    manageMailboxes: oc.output(z.object({ url: z.string().url() })),
  },
  preferences: {
    update: oc.input(z.object({ avatarStyle: AvatarStyleSchema })).output(MeSchema),
  },
  spaces: {
    list: oc
      .input(z.object({ offset: z.number().int().min(0).max(1000000).optional() }).optional())
      .output(SpaceNavigationSchema),
    /**
     * The account's one live stream in the current space. Opens with every bot's and role's
     * current state (durable rows, not replayed events), then one frame per change: a bot or
     * role frame, or a recruiting data change. A frame with none of `botId`, `groupId` and
     * `recruiting` is a liveness heartbeat. An id the client does not know means the roster
     * changed: refetch `spaces.list`. Each (re)connect starts with the full state, so a client
     * that was away misses nothing.
     */
    subscribe: oc
      .input(z.object({ since: IsoDate.optional() }))
      .output(eventIterator(SidebarBotStateSchema)),
    create: oc.input(z.object({ name: spaceName })).output(SpaceSchema),
    rename: oc
      .input(z.object({ spaceId: Id, name: spaceName }))
      .output(z.object({ id: Id, name: z.string() })),
    remove: oc
      .input(z.object({ spaceId: Id }))
      .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
  },
  bootstrap: oc
    .input(
      z
        .object({
          botId: Id.optional(),
          groupId: Id.optional(),
          offset: z.number().int().min(0).max(1000000).optional(),
          /** Leave archived bots and roles for a later read, so first paint skips them. */
          activeOnly: z.boolean().optional(),
          /** Load the sidebar before its account-wide sourcing progress. */
          deferRoleProgress: z.boolean().optional(),
        })
        .refine((input) => !(input.botId && input.groupId), {
          message: "Provide at most one of botId or groupId",
          path: ["botId"],
        }),
    )
    .output(AppBootstrapSchema),
  deployment: {
    get: oc.output(DeploymentSettingsSchema),
    update: oc
      .input(
        z.object({
          senderSelfSetup: z.boolean().optional(),
          supportEmail: z.string().trim().email().nullable().optional(),
          signupsEnabled: z.boolean().optional(),
          signupAllowlist: z.array(z.string()).optional(),
          computerHost: z.enum(["docker", "this-mac"]).nullable().optional(),
        }),
      )
      .output(DeploymentSettingsSchema),
    /** The owner adds an allowlisted person directly when the deployment cannot send email. */
    createAccount: oc
      .input(
        z.object({
          email: z.string().email().max(320),
          name: z.string().max(200).default(""),
          password: z.string().min(12).max(128),
        }),
      )
      .output(z.object({ userId: Id })),
    /**
     * The owner removes example.com test accounts with no run or sign-in for `idleHours`, except
     * those starting with a kept prefix; up to 25 per call, `more` when others still qualify.
     */
    removeIdleTestAccounts: oc
      .input(
        z.object({
          idleHours: z.number().int().min(24).max(24 * 365).default(24),
          keepPrefixes: z.array(z.string().trim().min(3).max(100)).max(50).default([]),
          dryRun: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          removed: z.array(z.string()),
          failed: z.array(z.object({ email: z.string(), error: z.string() })),
          more: z.boolean(),
        }),
      ),
    /** The owner sets aside one existing product sending mailbox for an account it onboards. */
    assignSendingMailbox: oc
      .input(
        z.object({
          accountEmail: z.string().trim().email().max(320),
          mailbox: z.string().trim().email().max(320),
          displayName: z
            .string()
            .trim()
            .max(100)
            .regex(/^[^\r\n<>]*$/)
            .default(""),
        }),
      )
      .output(z.object({ userId: Id, mailbox: z.string(), linkedRoles: z.number().int() })),
    /** The owner adds or changes a plan's limits; accounts on it get them on their next call. */
    upsertPlan: oc.input(AccountPlanSchema).output(AccountPlanSchema),
    /** The owner moves an account to a plan. */
    setAccountPlan: oc
      .input(
        z.object({
          accountEmail: z.string().trim().email().max(320),
          planId: AccountPlanSchema.shape.id,
        }),
      )
      .output(z.object({ userId: Id, planId: z.string() })),
    /**
     * The owner sets how accounts' free addresses are ordered: our domains to open, in order, once
     * the ordered ones are full, and whether orders are placed for real (otherwise quoted only).
     */
    setMailboxOrders: oc
      .input(
        z.object({
          live: z.boolean().optional(),
          ownDomains: z
            .array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/))
            .max(100)
            .optional(),
        }),
      )
      .output(z.object({ live: z.boolean(), ownDomains: z.array(z.string()) })),
    /**
     * The owner adds ready product mailboxes to the pool; an account on a plan with room and no
     * sending address takes one on its next mail call. A mailbox an account holds is skipped.
     */
    addPoolMailboxes: oc
      .input(
        z.object({
          mailboxes: z.array(z.string().trim().email().max(320)).min(1).max(500),
        }),
      )
      .output(
        z.object({
          added: z.array(z.string()),
          skipped: z.array(z.string()),
          poolMailboxes: z.number().int(),
        }),
      ),
    /** The owner takes back a mailbox it assigned that the account has not started using. */
    unassignSendingMailbox: oc
      .input(
        z.object({
          accountEmail: z.string().trim().email().max(320),
          mailbox: z.string().trim().email().max(320),
        }),
      )
      .output(z.object({ userId: Id, mailbox: z.string() })),
    /** Test environment only: new outside connections fail for this long, as in a network blip. */
    networkBlip: oc
      .input(z.object({ seconds: z.number().int().min(1).max(300) }))
      .output(z.object({ until: z.string() })),
  },
  /**
   * Deployment-owner product updates. When the Compose updater sidecar is reachable, these proxy
   * to its `/state` `/plan` `/apply` contract. Rollback stays on the sidecar for ops only and is
   * not exposed here. Never git-fetch from the API process.
   */
  updater: {
    status: oc.output(ServerUpdateStatusSchema),
    check: oc.input(ServerUpdateRequestSchema).output(ServerUpdateCheckSchema),
    apply: oc.input(ServerUpdateRequestSchema).output(ServerUpdateRunSchema),
  },
  models: {
    list: oc.input(z.object(listPageFields).nullish()).output(z.array(ModelCatalogEntrySchema)),
    credentials: oc
      .input(z.object(listPageFields).nullish())
      .output(z.array(ModelCredentialSchema)),
    connect: oc.input(ModelConnectInputSchema).output(ModelCredentialSchema),
    probeOpenAiCompatible: oc
      .input(
        z.object({
          baseUrl: z.string(),
          apiKey: z.string().optional(),
        }),
      )
      .output(z.object({ models: z.array(z.string()) })),
    probeCatalog: oc
      .input(
        z.object({
          provider: z.string().trim().min(1),
          apiKey: z.string().trim().min(8),
        }),
      )
      .output(z.object({ models: z.array(z.string()) })),
    beginOAuth: oc
      .input(
        z.object({
          provider: z.string(),
          label: z.string().optional(),
          modelId: z.string().optional(),
          thinkingLevel: ThinkingLevelSchema.nullable().optional(),
        }),
      )
      .output(ModelOAuthBeginSchema),
    submitOAuthCode: oc
      .input(z.object({ loginId: z.string(), code: z.string().trim().min(1).max(8_192) }))
      .output(z.object({ ok: z.literal(true) })),
    completeOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(
        z.discriminatedUnion("status", [
          z.object({ status: z.literal("pending") }),
          z.object({ status: z.literal("ready") }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      ),
    finishOAuth: oc.input(z.object({ loginId: z.string() })).output(ModelCredentialSchema),
    cancelOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    setDefault: oc
      .input(
        z.object({
          provider: z.string(),
          modelId: z.string(),
          thinkingLevel: ThinkingLevelSchema.nullable().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    disconnect: oc
      .input(z.object({ provider: z.string().trim().min(1) }))
      .output(z.object({ ok: z.literal(true) })),
  },
  bots: {
    page: oc
      .input(sidebarPage)
      .output(
        z.object({ items: z.array(BotSchema).max(200), nextOffset: z.number().int().nullable() }),
      ),
    list: oc.output(z.array(BotSchema).max(200)),
    listArchived: oc.output(z.array(BotSchema).max(200)),
    get: oc.input(botId).output(BotSchema),
    create: oc.input(CreateBotInput).output(BotSchema),
    duplicate: oc.input(botId).output(BotSchema),
    reorder: oc.input(ReorderBotsInput).output(z.object({ ok: z.literal(true) })),
    update: oc.input(UpdateBotInput).output(BotSchema),
    setComputer: oc.input(z.object({ botId: Id, mode: ComputerModeSchema })).output(BotSchema),
    archive: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    remove: oc
      .input(z.object({ botId: Id, deleteMemories: z.boolean().default(false) }))
      .output(z.object({ ok: z.literal(true) })),
    rotateWebhookSecret: oc.input(botId).output(
      z.object({
        secret: z.string(),
        path: z.string(),
        webhookConfigured: z.literal(true),
      }),
    ),
  },
  groups: {
    create: oc.input(CreateGroupInput).output(GroupSchema),
    page: oc.input(sidebarPage.extend({ rolesOnly: z.boolean().optional() })).output(
      z.object({
        items: z.array(GroupSchema).max(200),
        nextOffset: z.number().int().nullable(),
        total: z.number().int().nonnegative().optional(),
      }),
    ),
    list: oc.output(z.array(GroupSchema).max(200)),
    listArchived: oc.output(z.array(GroupSchema).max(200)),
    get: oc.input(groupId).output(GroupDetailSchema),
    duplicate: oc.input(groupId).output(GroupSchema),
    update: oc.input(UpdateGroupInput).output(GroupSchema),
    archive: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
    remove: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
  },
  botSections: {
    list: oc.input(z.object(listPageFields).nullish()).output(z.array(BotSectionSchema)),
    create: oc.input(targeted({ name: z.string().trim().min(1).max(60) })).output(BotSectionSchema),
    update: oc
      .input(z.object({ sectionId: Id, name: z.string().trim().min(1).max(60) }))
      .output(BotSectionSchema),
  },
  threads: {
    head: oc.input(threadTarget).output(
      z.object({
        threadId: Id,
        cursor: z.number().int().min(-1),
      }),
    ),
    get: oc.input(threadTarget).output(ThreadSnapshotSchema),
    messages: oc
      .input(
        targeted({
          before: z.number().int().nonnegative().optional(),
          mailReplyFor: MailReplyMessageFilterSchema.optional(),
          includePeerRuns: z.boolean().optional(),
          includePeerReceipts: z.boolean().optional(),
          includeReplySources: z.boolean().optional(),
          around: z
            .object({
              messageId: Id.optional(),
              seq: z.number().int().nonnegative().optional(),
            })
            .optional(),
        }),
      )
      .output(ThreadMessagePageSchema),
    subscribe: oc
      .input(targeted({ cursor: z.number().int().min(-1) }))
      .output(eventIterator(ProductEventSchema)),
    send: oc.input(threadSendInput).output(
      z.object({
        /** Null when the message went to the agent's session: its run starts when the lane takes it. */
        runId: Id.nullable(),
        seq: z.number().int(),
        runIds: z.array(Id).optional(),
      }),
    ),
    /** Set how hard this chat's replies think; FORBIDDEN for accounts outside the operator. */
    setEffort: oc
      .input(targeted({ mode: EffortModeSchema }))
      .output(z.object({ ok: z.literal(true) })),
    /** Change a message still waiting for the working reply; CONFLICT once the run read it. */
    updateQueued: oc
      .input(
        targeted({
          messageId: Id,
          change: z.discriminatedUnion("action", [
            z.object({ action: z.literal("edit"), text: z.string().trim().min(1) }),
            z.object({ action: z.literal("remove") }),
            z.object({ action: z.literal("send_now") }),
          ]),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** The recruiter is writing here: start the conversation's session ahead of the message. */
    prepare: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
    /** One optional draft shown or inserted, independent of sending and message ratings. */
    reportDraftFeedback: oc.input(DraftFeedbackSchema).output(z.object({ ok: z.literal(true) })),
    /** Client-measured milliseconds from Send for one turn; logged only. */
    reportTiming: oc
      .input(
        z.object({
          runId: Id,
          echoMs: TurnMs.optional(),
          acceptedMs: TurnMs.optional(),
          serverEchoMs: TurnMs.optional(),
          firstTokenMs: TurnMs.optional(),
          finalMs: TurnMs.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    react: oc
      .input(
        targeted({
          messageId: Id,
          reaction: MessageReactionSchema,
          clientNonce: z.string().min(1).max(200),
          /** What went wrong, added to a rating; resend with the same nonce to add it later. */
          feedback: MessageFeedbackDetailSchema.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** Data a canvas app in this conversation saved; replaces its earlier data. */
    saveCanvasState: oc
      .input(targeted({ canvasId: Id, state: CanvasJsonSchema }))
      .output(z.object({ ok: z.literal(true) })),
    /** The person's vote on a poll card in this conversation; a new vote replaces theirs. */
    votePoll: oc
      .input(
        targeted({
          pollId: Id,
          optionIds: z.array(z.string().min(1)).min(1).max(6),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    stop: oc
      .input(
        targeted({
          runId: Id.optional(),
          scope: z.enum(["turn", "all"]).default("turn"),
          uiLocale: UiLocaleTag.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    backgroundTasks: oc.input(threadTarget).output(z.array(ThreadBackgroundTaskSchema)),
    cancelTask: oc
      .input(
        targeted({
          id: Id,
          kind: z.enum(["cloud_agent", "run", "agent_run"]),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    followUp: oc
      .input(
        targeted({
          text: z.string().min(1),
          artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
          recruitingFeedback: RecruitingCandidateFeedbackSelectionSchema.optional(),
          crmRoleReference: RecruitingCrmRoleReferenceSchema.optional(),
          recruitingContext: RecruitingChatContextSchema.optional(),
          /** Sent with the New role form: the recruiter asked to open this as a new role. */
          newRole: z.literal(true).optional(),
          mentions: z.array(Id).max(64).optional(),
          /** Carries the call id, so a turn taken mid-run stays in the call's card. */
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    /** The client hung up: close the call card and let the bot finish what was asked on it. */
    endCall: oc
      // ":" separates the call id from the nonce suffix, so it can never appear inside one.
      .input(
        botId.safeExtend({
          callId: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[^:]+$/),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    clear: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
    answer: oc
      .input(
        targeted({
          runId: Id,
          messageId: Id,
          answer: AskAnswerSchema,
          /** Carries the call id for an answer spoken during a call. */
          clientNonce: z.string().min(1).max(200).optional(),
          /** Only for a login card; `answer` carries its password. */
          username: z.string().min(1).max(512).optional(),
          /** A question stack's earlier picks, sent with this one as one message. */
          together: z
            .array(z.object({ runId: Id, messageId: Id, answer: AskAnswerSchema }))
            .max(3)
            .optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    markRead: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
    markUnread: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
  },
  computer: {
    status: oc.input(botId).output(ComputerStatusSchema),
    boot: oc.input(botId).output(ComputerStatusSchema),
    stop: oc.input(botId).output(ComputerStatusSchema),
    recover: oc.input(botId).output(ComputerUpdateSchema),
    reset: oc.input(botId).output(ComputerStatusSchema),
    update: oc.input(botId).output(ComputerUpdateSchema),
    updates: oc.input(z.object(listPageFields).nullish()).output(z.array(ComputerUpdateSchema)),
    releaseInterrupted: oc
      .input(z.object({ id: Id, workersStopped: z.literal(true) }))
      .output(z.object({ ok: z.literal(true) })),
    dismissUpdate: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    takeover: oc.input(botId).output(z.object({ leaseId: Id, expiresAt: z.string() })),
    release: oc
      .input(
        z.object({
          botId: Id,
          reason: ComputerReleaseReasonSchema.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    input: oc
      .input(
        z.object({
          botId: Id,
          kind: z.enum(["key", "pointer", "clipboard", "scroll"]),
          payload: z.record(z.string(), z.unknown()),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    files: oc
      .input(z.object({ botId: Id, path: z.string().default("/") }))
      .output(
        z.array(z.object({ path: z.string(), kind: z.enum(["file", "dir"]), size: z.number() })),
      ),
    readFile: oc
      .input(z.object({ botId: Id, path: z.string() }))
      .output(z.object({ path: z.string(), content: z.string() })),
    downloadFile: oc
      .input(z.object({ botId: Id, path: z.string().min(1) }))
      .output(z.object({ path: z.string(), contentBase64: z.string() })),
    uploadFile: oc
      .input(
        z.object({
          botId: Id,
          path: z.string().min(1),
          contentBase64: z.string().max(ATTACHMENT_MAX_BASE64_LENGTH),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    terminalUrl: oc.input(botId).output(z.object({ url: z.string().nullable() })),
    commands: oc
      .input(botId)
      .output(z.array(ComputerCommandSchema.extend({ createdAt: z.string() }))),
    screenUrl: oc.input(botId).output(z.object({ url: z.string().nullable() })),
    heartbeat: oc.input(botId).output(z.object({ ok: z.literal(true) })),
  },
  recruiting: {
    inboxReadState: oc
      .input(ListRecruitingInboxInputSchema.safeExtend({ spaceId: Id }))
      .output(RecruitingInboxReadStateSchema),
    markInboxThread: oc
      .input(MarkRecruitingInboxInputSchema.safeExtend({ spaceId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    analytics: oc.input(RecruitingAnalyticsInputSchema).output(RecruitingAnalyticsOutputSchema),
    globalInbox: oc
      .input(GlobalRecruitingInboxInputSchema.safeExtend({ spaceId: Id }))
      .output(GlobalRecruitingInboxOutputSchema),
    globalInboxSummary: oc
      .input(z.strictObject({ spaceId: Id }))
      .output(GlobalRecruitingInboxSummaryOutputSchema),
    analyticsPeople: oc
      .input(RecruitingAnalyticsPeopleInputSchema)
      .output(RecruitingAnalyticsPeopleOutputSchema),
    sequenceDraft: oc
      .input(targeted({ command: RecruitingSequenceInputSchema }))
      .output(RecruitingSequenceOutputSchema),
    candidateContact: oc
      .input(targeted({ command: CandidateContactInputSchema }))
      .output(CandidateContactOutputSchema),
    findEmails: oc
      .input(targeted({ command: CandidateEmailLookupInputSchema }))
      .output(CandidateEmailLookupOutputSchema),
    accountView: oc
      .input(RecruitingAccountViewInputSchema)
      .output(RecruitingAccountViewOutputSchema),
    sentPeople: oc.input(ListSentPeopleInput).output(ListSentPeopleOutput),
    contacts: {
      list: oc.input(ListRecruitingContactsInput).output(ListRecruitingContactsOutput),
      facets: oc.input(z.strictObject({})).output(RecruitingContactFacetsOutput),
      updateTags: oc
        .input(UpdateRecruitingContactTagsInput)
        .output(z.object({ ok: z.literal(true) })),
    },
    profileActivity: {
      list: oc.input(RecruitingProfileActivityInput).output(RecruitingProfileActivityOutput),
      recordView: oc.input(RecordRecruitingProfileViewInput).output(RecruitingProfileViewSchema),
    },
    crmData: oc
      .input(z.intersection(threadTarget, RecruitingCrmDataInputSchema))
      .output(RecruitingCrmDataOutputSchema),
    crmSyncedRoles: oc
      .input(z.strictObject({ spaceId: Id }))
      .output(RecruitingCrmSyncedRolesSchema),
    schedulingPlans: oc.input(z.object({ threadId: Id }).safeExtend(listPageFields)).output(
      z.object({
        plans: z.array(RecruitingSchedulingPlanSchema),
        slots: z.array(RecruitingSchedulingSlotSchema.safeExtend({ observedAt: IsoDate })),
        partial: z.boolean(),
      }),
    ),
    saveSchedulingPlan: oc
      .input(RecruitingSchedulingPlanInputSchema)
      .output(RecruitingSchedulingPlanSchema),
    correspondence: oc
      .input(
        targeted({
          view: z.enum(["inbox", "interview", "contacts"]),
          ...RecruitingCorrespondenceInputPage,
        }),
      )
      .output(RecruitingCorrespondenceSchema),
    roleCampaign: oc
      .input(
        threadTarget.and(
          z
            .object({
              campaignId: Id.optional(),
              campaignOffset: z.number().int().min(0).max(1_000_000).optional(),
              leadCursor: z.string().min(1).max(1600).optional(),
              serverId: Id.optional(),
            })
            .refine(
              (input) =>
                (input.campaignOffset === undefined && input.leadCursor === undefined) ||
                input.campaignId !== undefined,
              "Campaign offset requires an exact campaign selection",
            ),
        ),
      )
      .output(RecruitingRoleCampaignSchema),
    /** The latest calibration review round of the thread's role (the ten people it showed). */
    calibrationRound: oc
      .input(targeted({ roundId: Id.optional() }))
      .output(RecruitingCalibrationRoundOutput),
    /** A published round's spreadsheet, built from the saved records when it is downloaded. */
    roundCsv: oc
      .input(targeted({ roundId: Id }))
      .output(z.strictObject({ name: z.string(), csv: z.string() })),
    /** The recruiter accepts that round; the role moves on to finding more people. */
    approveCalibrationRound: oc
      .input(targeted({ round: z.number().int().positive() }))
      .output(z.strictObject({ round: z.number().int().positive(), approvedAt: IsoDate })),
    listFeedback: oc.input(ListRecruitingFeedbackInput).output(ListRecruitingFeedbackOutput),
    /** The recruiter's good-example and not-a-fit verdicts per calibration round. */
    searchQuality: oc
      .input(RecruitingSearchQualityInputSchema)
      .output(RecruitingSearchQualityOutputSchema),
    readSource: oc.input(ReadRecruitingSourceInput).output(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("text"),
          text: z.string(),
          start: z.number().int().nonnegative(),
          end: z.number().int().nonnegative(),
        }),
        z.strictObject({ kind: z.literal("report"), report: RecruitingCandidateReportSchema }),
      ]),
    ),
    listCandidates: oc.input(ListRecruitingCandidatesInput).output(ListRecruitingCandidatesOutput),
    readView: oc.input(ReadRecruitingViewInput).output(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("candidates"),
          workspace: recruitingWorkspace
            .extend({ crmTarget: ListRecruitingCandidatesOutput.shape.crmTarget })
            .nullable(),
          data: ListRecruitingCandidatesOutput.nullable(),
        }),
        z.strictObject({
          kind: z.literal("research"),
          workspace: recruitingWorkspace
            .extend({ crmTarget: ListRecruitingCandidatesOutput.shape.crmTarget })
            .nullable(),
          data: z
            .strictObject({
              observations: z.array(RecruitingResearchSavedObservationSchema).max(200),
            })
            .nullable(),
        }),
      ]),
    ),

    /** The big search or contact lookup this conversation is waiting on, with its estimate. */
    workEstimate: oc.input(threadTarget).output(WorkEstimateOutput),
    /** The recruiter's choice for a search still running: email when done, or keep waiting. */
    chooseLongSearch: oc
      .input(
        targeted({
          choice: z.enum(["email", "wait"]),
          /** Also for every later search. */
          remember: z.boolean(),
        }),
      )
      .output(WorkEstimateOutput),
    /** Every active role's Home numbers in one request, streamed as each role is read. */
    overview: oc.input(z.strictObject({})).output(eventIterator(RecruitingOverviewEventSchema)),
    roleCandidates: oc
      .input(targeted(RecruitingRoleCandidatesInputFields))
      .output(RecruitingRoleCandidatesOutputSchema),
    crmSync: oc.input(targeted(RecruitingCrmSyncInputFields)).output(RecruitingCrmSyncOutputSchema),
    /** Fill people's saved work history and photo from the role's earlier people searches. */
    fillRoleProfiles: oc
      .input(z.strictObject({ roleId: RecruitingId, dryRun: z.boolean().optional() }))
      .output(
        z.strictObject({
          people: z.number().int().nonnegative(),
          filled: z.number().int().nonnegative(),
          photos: z.number().int().nonnegative(),
          missing: z.number().int().nonnegative(),
          inventory: z.strictObject({
            dryRun: z.boolean(),
            missingBefore: z.record(
              z.enum(["photo", "work", "education", "employerLogo", "schoolLogo"]),
              z.number().int().nonnegative(),
            ),
            recoverable: z.record(
              z.enum(["photo", "work", "education", "employerLogo", "schoolLogo"]),
              z.number().int().nonnegative(),
            ),
            sourceCalls: z.number().int().nonnegative(),
            sourcePageSize: z.literal(400),
            sourceCoverage: z.literal("owned_saved_results"),
          }),
        }),
      ),
    listCandidateSources: oc
      .input(ListRecruitingCandidateSourcesInput)
      .output(ListRecruitingCandidateSourcesOutput),
    setCandidateShortlist: oc
      .input(SetRecruitingCandidateShortlistInput)
      .output(SetRecruitingCandidateShortlistOutput),
    createRole: oc.input(CreateRecruitingRoleInput).output(recruitingWorkspace),
    bindRole: oc
      .input(z.strictObject({ threadId: RecruitingId, roleId: RecruitingId.nullable() }))
      .output(recruitingWorkspace.nullable()),
    getWorkspace: oc
      .input(z.strictObject({ threadId: RecruitingId }))
      .output(
        recruitingWorkspace
          .extend({ crmTarget: ListRecruitingCandidatesOutput.shape.crmTarget })
          .nullable(),
      ),
    reviseRole: oc.input(ReviseRecruitingRoleInput).output(recruitingWorkspace),
    archiveRole: oc
      .input(
        z.strictObject({
          roleId: RecruitingId,
          expectedRevision: z.number().int().min(1),
          archived: z.boolean(),
        }),
      )
      .output(recruitingWorkspace),
    interviewOutcomes: {
      list: oc
        .input(ListRecruitingInterviewOutcomesInput)
        .output(ListRecruitingInterviewOutcomesOutput),
      record: oc
        .input(RecordRecruitingInterviewOutcomeInput)
        .output(RecruitingInterviewOutcomeRecordSchema),
    },
    today: {
      read: oc.output(RecruitingTodayOutputSchema),
      markHandled: oc
        .input(MarkRecruitingThreadHandledInput)
        .output(z.strictObject({ ok: z.literal(true) })),
      clearFailedSend: oc
        .input(ClearRecruitingFailedSendInput)
        .output(z.strictObject({ ok: z.literal(true) })),
    },
    reminders: {
      list: oc.input(ListRecruitingRemindersInput).output(ListRecruitingRemindersOutput),
      create: oc.input(CreateRecruitingReminderInput).output(RecruitingReminderSchema),
      update: oc.input(UpdateRecruitingReminderInput).output(RecruitingReminderSchema),
      delete: oc
        .input(DeleteRecruitingReminderInput)
        .output(z.strictObject({ ok: z.literal(true) })),
    },
    focus: {
      list: oc.input(ListRecruitingCandidateFocusInput).output(ListRecruitingCandidateFocusOutput),
      set: oc
        .input(SetRecruitingCandidateFocusInput)
        .output(z.strictObject({ item: RecruitingCandidateFocusSchema.nullable() })),
    },
    clientHandoff: oc.input(RecruitingClientHandoffInput).output(RecruitingClientHandoffOutput),
    touches: {
      list: oc.input(ListRecruitingContactTouchesInput).output(ListRecruitingContactTouchesOutput),
      log: oc.input(LogRecruitingContactTouchInput).output(RecruitingContactTouchSchema),
      summary: oc.input(RecruitingContactSummaryInput).output(RecruitingContactSummarySchema),
    },
    notes: {
      materials: oc.input(ListCandidateMaterialsInput).output(ListCandidateMaterialsOutput),
      resumeHolders: oc.input(ListRoleResumeHoldersInput).output(ListRoleResumeHoldersOutput),
      list: oc.input(ListRecruitingCandidateNotesInput).output(ListRecruitingCandidateNotesOutput),
      create: oc.input(CreateRecruitingCandidateNoteInput).output(RecruitingCandidateNoteSchema),
      update: oc.input(UpdateRecruitingCandidateNoteInput).output(RecruitingCandidateNoteSchema),
      delete: oc
        .input(DeleteRecruitingCandidateNoteInput)
        .output(z.strictObject({ ok: z.literal(true) })),
    },
    editCriteria: oc.input(EditRecruitingCriteriaInput).output(recruitingWorkspace),
    editIdeals: oc.input(EditRecruitingRoleIdealsInput).output(recruitingWorkspace),
    editRoleFacts: oc.input(EditRecruitingRoleFactsInput).output(recruitingWorkspace),
    /** The role's ideal people, each with the profile saved for them (null until saved). */
    idealProfiles: oc.input(z.strictObject({ threadId: RecruitingId })).output(
      z.strictObject({
        people: z.array(
          z.strictObject({
            linkedinUrl: z.string(),
            name: z.string().nullable(),
            reasons: z.array(z.string()),
            profile: RecruitingSavedProfileSchema.nullable(),
          }),
        ),
      }),
    ),
    clientCompany: oc
      .input(z.strictObject({ sectionId: Id }))
      .output(RecruitingClientCompanySchema),
    editClientCompany: oc
      .input(EditRecruitingClientCompanyInput)
      .output(RecruitingClientCompanySchema),
    editRequirements: oc.input(EditRecruitingRequirementsInput).output(recruitingWorkspace),
    restorePreviousCriteria: oc
      .input(RestorePreviousRecruitingCriteriaInput)
      .output(recruitingWorkspace),
    listResearch: oc
      .input(z.strictObject({ roleId: RecruitingId }).safeExtend(listPageFields))
      .output(
        z.strictObject({
          observations: z.array(RecruitingResearchSavedObservationSchema),
        }),
      ),
  },
  memory: {
    list: oc
      .input(
        z
          .object({
            botId: Id.optional(),
            scope: z.enum(["bot", "user"]).optional(),
            /** One group conversation's memory, e.g. a role's; not combined with botId or scope. */
            groupId: Id.optional(),
          })
          .safeExtend(listPageFields)
          .refine((input) => !input.groupId || (!input.botId && !input.scope), {
            message: "groupId is not combined with botId or scope",
          }),
      )
      .output(z.array(MemoryDocumentSchema)),
    update: oc
      .input(
        z.object({
          documentId: Id,
          content: z.string(),
          expectedRevision: z.number().int().nonnegative(),
        }),
      )
      .output(MemoryDocumentSchema),
    history: oc
      .input(z.object({ documentId: Id }).safeExtend(listPageFields))
      .output(z.array(MemoryRevisionSchema)),
    exportMarkdown: oc.input(z.object({ botId: Id.optional() })).output(z.string()),
  },
  routines: {
    list: oc
      .input(
        botId.safeExtend({
          ...listPageFields,
          threadId: Id.optional(),
          allConversations: z.boolean().optional(),
        }),
      )
      .output(z.array(RoutineSchema)),
    history: oc
      .input(z.object({ routineId: Id, before: RoutineRunCursorSchema.optional() }))
      .output(RoutineHistorySchema),
    create: oc.input(CreateRoutineInput).output(RoutineSchema),
    update: oc.input(UpdateRoutineInput).output(RoutineSchema),
    remove: oc.input(z.object({ routineId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Routines other members of this Space chose to share; `added` when the caller has a copy. */
    shared: oc.input(z.object({}).nullish()).output(z.array(SharedRoutineSchema)),
    /** Copy a shared routine to one of the caller's bots; it runs as the caller. */
    addShared: oc
      .input(z.object({ routineId: Id, botId: Id, active: z.boolean().default(true) }))
      .output(RoutineSchema),
    testRun: oc
      .input(
        z.object({
          routineId: Id,
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  scratchpad: {
    list: oc
      .input(
        z
          .object({
            botId: Id,
            status: ScratchpadItemStatusSchema.optional(),
            includeDone: z.boolean().optional(),
          })
          .safeExtend(listPageFields),
      )
      .output(z.array(ScratchpadItemSchema)),
    create: oc.input(CreateScratchpadItemInput).output(ScratchpadItemSchema),
    update: oc
      .input(
        z.object({
          itemId: Id,
          title: z.string().min(1).max(200).optional(),
          status: ScratchpadItemStatusSchema.optional(),
          notes: z.string().max(4_000).optional(),
        }),
      )
      .output(ScratchpadItemSchema),
    remove: oc.input(z.object({ itemId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  skills: {
    list: oc.input(botId.safeExtend(listPageFields)).output(z.array(TaughtSkillSchema)),
    get: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    start: oc
      .input(z.object({ botId: Id, goal: z.string().min(1).max(4000) }))
      .output(TaughtSkillSchema),
    appendEvent: oc
      .input(z.object({ skillId: Id, event: TeachRecordingEventSchema }))
      .output(TaughtSkillSchema),
    snapshot: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    stop: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    updateDraft: oc
      .input(
        z.object({
          skillId: Id,
          name: z.string().optional(),
          playbook: SkillPlaybookSchema,
        }),
      )
      .output(TaughtSkillSchema),
    save: oc
      .input(z.object({ skillId: Id, name: z.string().optional() }))
      .output(TaughtSkillSchema),
    testRun: oc
      .input(z.object({ skillId: Id, prompt: z.string().optional() }))
      .output(z.object({ ok: z.literal(true) })),
    remove: oc.input(z.object({ skillId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  /** Claude Agent Skills (SKILL.md recipes) shared across assistants (not taught/demo skills). Pi already understands this format; we persist and inject them. */
  agentSkills: {
    list: oc
      .input(z.object({ ...listPageFields, threadId: Id.optional() }).nullish())
      .output(z.array(AgentSkillCatalogEntrySchema)),
    get: oc
      .input(
        z
          .object({
            skillId: Id.optional(),
            name: z.string().min(1).max(80).optional(),
            revision: z.number().int().positive().optional(),
          })
          .superRefine((input, ctx) => {
            if (input.revision && !input.skillId)
              ctx.addIssue({
                code: "custom",
                path: ["skillId"],
                message: "A revision requires a skill id.",
              });
            if (!input.skillId && !input.name?.trim()) {
              ctx.addIssue({
                code: "custom",
                message: "Provide skillId or name",
                path: ["skillId"],
              });
            }
          }),
      )
      .output(AgentSkillSchema),
    create: oc.input(CreateAgentSkillInput).output(AgentSkillSchema),
    update: oc.input(UpdateAgentSkillInput).output(AgentSkillSchema),
    remove: oc
      .input(z.object({ skillId: Id, expectedRevision: z.number().int().positive().optional() }))
      .output(z.object({ ok: z.literal(true) })),
  },
  capabilities: {
    list: oc.input(z.object(listPageFields).nullish()).output(z.array(CapabilityInstallSchema)),
    catalogSearch: oc
      .input(
        z.object({
          query: z.string().trim().max(253).default(""),
          usePublicCatalog: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          enabled: z.boolean(),
          results: z.array(IntegrationCatalogResultSchema),
        }),
      ),
    install: oc
      .input(
        z.object({
          kind: z.enum(["skill", "plugin", "mcp", "api", "graphql"]),
          name: z.string().min(1).max(120),
          source: z.string().min(1).max(2048),
          config: z.record(z.string(), z.unknown()).default({}),
          credential: z.string().max(16_384).optional(),
        }),
      )
      .output(CapabilityInstallSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  mcp: {
    servers: {
      list: oc.input(z.object(listPageFields).nullish()).output(z.array(McpServerSchema)),
      create: oc.input(McpServerConfigInput).output(McpServerSchema),
      update: oc
        .input(
          z.union([
            z.object({ id: Id, config: McpServerConfigInput }),
            z.object({ id: Id, secret: z.string().min(1).max(16384) }),
          ]),
        )
        .output(McpServerSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    },
    assignments: {
      list: oc.input(botId.safeExtend(listPageFields)).output(z.array(BotMcpServerSchema)),
      all: oc.input(z.object(listPageFields).nullish()).output(z.array(BotMcpServerSchema)),
      approve: oc
        .input(
          z.object({
            botId: Id,
            serverId: Id,
            threadId: Id.optional(),
            allowedTools: z.array(z.string().min(1).max(200)).max(500).optional(),
          }),
        )
        .output(BotMcpServerSchema),
      dismiss: oc
        .input(z.object({ botId: Id, serverId: Id, threadId: Id.optional() }))
        .output(z.object({ ok: z.literal(true) })),
      replace: oc
        .input(
          z.object({
            botId: Id,
            assignments: z.array(
              z.object({
                serverId: Id,
                allowAllTools: z.boolean().default(true),
                allowedTools: z.array(z.string().min(1).max(200)).max(500).default([]),
              }),
            ),
          }),
        )
        .output(z.array(BotMcpServerSchema)),
    },
    oauth: {
      begin: oc
        .input(
          z.object({
            serverId: Id,
            redirectUri: z.string().url(),
            oauth: McpOAuthConfigInput.optional(),
          }),
        )
        .output(
          z.discriminatedUnion("status", [
            z.object({
              status: z.literal("authorization_required"),
              sessionId: Id,
              authorizationUrl: z.string().url(),
            }),
            z.object({
              status: z.enum([
                "already_connected",
                "authorization_not_requested",
                "product_sign_in_required",
              ]),
            }),
          ]),
        ),
      complete: oc
        .input(
          z.object({
            sessionId: Id,
            code: z.string().min(1),
            state: z.string().min(1),
            iss: z.string().min(1).optional(),
          }),
        )
        .output(z.object({ ok: z.literal(true) })),
      disconnect: oc.input(z.object({ serverId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  onboarding: {
    ensureRecruiting: oc
      /** The device's time zone, for Kruit's weekday watch. */
      .input(z.object({ timeZone: z.string().max(100).optional() }))
      .output(z.object({ botId: Id, groupId: Id })),
    /**
     * First-run setup facts. Gives an account on a plan its first sending address from the
     * product's pool if it has none yet (idempotent), then reports the address it sends from.
     */
    setup: oc.input(z.object({})).output(
      z.object({
        /** The address this account's candidate emails go out from, once it has one. */
        sendingAddress: z.string().nullable(),
        /** The product provides this account's sending address (false for internal accounts). */
        sendingIncluded: z.boolean(),
        /** The account's one free address, once asked for: being set up, ready, or not set up. */
        addressRequest: FreeAddressRequest.nullable(),
        /** Every sending address the account holds, oldest first. */
        sendingAddresses: z.array(z.string()),
      }),
    ),
    /**
     * Asks for the account's one free sending address on one of our domains, named from the
     * recruiter's first and last name. Once per account: a second call returns the first request.
     */
    claimAddress: oc
      .input(
        z.object({
          firstName: z.string().trim().min(1).max(60),
          lastName: z.string().trim().max(60),
        }),
      )
      .output(FreeAddressRequest),
    /** Seed the first-run greeting into the bot's thread (focus card is separate). */
    start: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Post the focus choice card when the thread is still idle. */
    promptFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Answer the focus choice; posts the app cards. Does not rename the bot. */
    choose: oc
      .input(z.object({ botId: Id, optionId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Dismiss the unanswered focus card without choosing an option. */
    dismissFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Flip an app_connect card to connected after authorization completes. */
    appConnected: oc
      .input(
        z.object({ botId: Id, provider: z.string(), connectorId: z.string().default("composio") }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  integrationSetup: {
    get: oc.output(IntegrationSetupStateSchema),
    save: oc.input(IntegrationProviderConfigSchema).output(z.object({ ok: z.literal(true) })),
    saveJudge: oc.input(SaveJudgeInputSchema).output(z.object({ ok: z.literal(true) })),
  },
  connections: {
    catalog: oc
      .input(
        z
          .object({ query: z.string().optional(), connectorId: z.string().optional() })
          .safeExtend(listPageFields),
      )
      .output(z.array(ConnectionCatalogItemSchema)),
    list: oc.input(z.object(listPageFields).nullish()).output(z.array(ConnectionSchema)),
    begin: oc
      .input(
        z.object({
          connectorId: z.string().default("composio"),
          provider: z.string(),
          displayName: z.string(),
        }),
      )
      .output(z.object({ connectionId: Id, authorizationUrl: z.string().nullable() })),
    complete: oc
      .input(z.object({ connectionId: Id, code: z.string().optional() }))
      .output(ConnectionSchema),
    rename: oc
      .input(z.object({ connectionId: Id, displayName: z.string().trim().min(1).max(80) }))
      .output(ConnectionSchema),
    revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Tools the connected provider exposes. Read-only; no per-tool allowlist yet. */
    tools: oc
      .input(z.object({ connectorId: z.string(), provider: z.string() }).safeExtend(listPageFields))
      .output(
        z.array(
          z.object({
            name: z.string(),
            description: z.string(),
          }),
        ),
      ),
  },
  /** Whether external messaging is on, and which chat apps it offers. */
  messaging: {
    status: oc.output(MessagingStatusSchema),
  },
  approvalRules: {
    list: oc.input(z.object(listPageFields).nullish()).output(z.array(ActionApprovalRuleSchema)),
    set: oc
      .input(
        z.object({
          effect: z.enum(["always_allow", "require_approval", "block", "hide"]),
          matchKind: z.enum(["tool", "connector", "category", "egress"]),
          matchValue: z.string().min(1),
        }),
      )
      .output(ActionApprovalRuleSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  /** The recruiter's standing choices in one read; each is removed through its own store. */
  standingChoices: {
    list: oc.output(StandingChoicesSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    /** Writes the account's preferences file (groupId null) or one role's, the files every run loads. */
    savePreferences: oc
      .input(
        z.object({
          groupId: Id.nullable(),
          content: z.string(),
          expectedRevision: z.number().int().nonnegative(),
        }),
      )
      .output(MemoryDocumentSchema),
  },
  artifacts: {
    list: oc
      .input(
        botId.extend({ includeDiagnostics: z.boolean().optional() }).safeExtend(listPageFields),
      )
      .output(z.array(ArtifactSchema)),
    listSpace: oc
      .input(
        z.object({
          botId: Id.optional(),
          /** One role's folder; null lists the files outside any role. */
          groupId: Id.nullable().optional(),
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(60).optional(),
          includeDiagnostics: z.boolean().optional(),
        }),
      )
      .output(
        z.object({
          items: z.array(ArtifactSchema.extend({ versionCount: z.number().int() })),
          nextCursor: z.string().nullable(),
        }),
      ),
    folders: oc
      .input(z.object({ includeDiagnostics: z.boolean().optional() }))
      .output(
        z.array(
          z.object({
            groupId: Id.nullable(),
            name: z.string().nullable(),
            /** The role is archived; its files stay reachable in their own section. */
            archived: z.boolean(),
            fileCount: z.number().int(),
            lastAt: z.string(),
          }),
        ),
      ),
    listVersions: oc
      .input(
        z
          .object({ familyId: Id, includeDiagnostics: z.boolean().optional() })
          .safeExtend(listPageFields),
      )
      .output(z.array(ArtifactVersionSchema)),
    create: oc
      .input(
        threadTarget.and(
          z.object({
            name: z.string().min(1).max(ARTIFACT_NAME_MAX_LENGTH),
            description: z.string().max(ARTIFACT_DESCRIPTION_MAX_LENGTH).optional(),
            mimeType: z.string().min(1),
            contentBase64: z.string().min(1).max(ATTACHMENT_MAX_BASE64_LENGTH),
            /** Unique per upload; a retry with the same nonce returns the artifact it created. */
            clientNonce: z.string().min(1).max(200).optional(),
          }),
        ),
      )
      .output(ArtifactSchema),
    get: oc
      .input(
        threadTarget.and(z.object({ artifactId: Id, includeDiagnostics: z.boolean().optional() })),
      )
      .output(ArtifactWithContentSchema),
    getById: oc
      .input(z.object({ artifactId: Id, includeDiagnostics: z.boolean().optional() }))
      .output(ArtifactWithContentSchema),
    remove: oc.input(z.object({ artifactId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  usage: {
    list: oc.output(z.array(UsageRecordSchema)),
    summary: oc.output(
      z.object({
        inputTokens: z.number().nullable(),
        outputTokens: z.number().nullable(),
        totalTokens: z.number().nullable().optional(),
        modelCalls: z.number().optional(),
        runs: z.number(),
      }),
    ),
    costs: oc.output(UsageCostsSchema),
    internalCosts: oc.output(InternalUsageCostsSchema),
    workMetrics: oc.output(WorkMetricsSchema),
    /** Rated replies across accounts, newest first; operators only. */
    feedback: oc
      .input(z.object({ pageToken: z.string().max(200).optional() }))
      .output(MessageFeedbackReportSchema),
  },
  /** WeKruit staff only (verified @wekruit.com accounts); FORBIDDEN for everyone else. */
  admin: {
    /** Translate a staff question to public profile filters. No candidate data is sent to Pi. */
    createPoolQuery: oc.input(AdminPoolQueryInput).output(AdminPoolQueryOutput),
    /** The internal people pool as Contacts rows, most recently updated first. */
    poolPeople: oc.input(AdminPoolPeopleInput).output(AdminPoolPeopleOutput),
    /** Companies or schools of the pool, most pool people first. */
    organizations: oc.input(AdminOrganizationsInput).output(AdminOrganizationsOutput),
    /** People waiting for an account, oldest first, or approved ones, newest approval first. */
    waitlist: oc.input(AdminWaitlistInput).output(AdminWaitlistOutput),
    /** Approve an address so it can create its account, and email it that it can. */
    approveWaitlist: oc.input(AdminApproveWaitlistInput).output(AdminApproveWaitlistOutput),
    /** Blind holdout labelling: frozen staff test roles and staff test roles not frozen yet. */
    labelOverview: oc.input(z.object({})).output(AdminLabelOverviewSchema),
    /** Freeze a staff test role's Results people as a label set (one set per role, kept). */
    freezeLabelSet: oc.input(AdminFreezeLabelSetInput).output(AdminLabelSetSummarySchema),
    /** One set's people in the caller's own order, profile only, with the caller's labels. */
    labelSet: oc.input(AdminLabelSetInput).output(AdminLabelSetSchema),
    /** Save or replace the caller's label on one person of a set. */
    saveLabel: oc.input(AdminSaveLabelInput).output(z.object({ labelled: z.number().int() })),
  },
  export: {
    bot: oc.input(botId).output(ExportManifestSchema),
  },
  notifications: {
    desktopActivity: oc.output(z.object({ ok: z.literal(true) })),
    claimBrowser: oc
      .input(z.object({ threadId: Id, eventId: Id }))
      .output(z.object({ allowed: z.boolean(), reserved: z.boolean() })),
    registerPush: oc
      // No whitespace: the token store keeps the registering session on the next line.
      .input(z.object({ token: z.string().min(8).max(512).regex(/^\S+$/) }))
      .output(z.object({ ok: z.literal(true) })),
    unregisterPush: oc.output(z.object({ ok: z.literal(true) })),
  },
  search: {
    query: oc.input(z.object({ q: z.string().max(200) })).output(SearchQueryOutputSchema),
    recruitingTargets: oc
      .input(z.strictObject({ q: z.string().trim().min(1).max(200) }))
      .output(RecruitingSearchTargetsOutputSchema),
  },
  links: {
    /**
     * The site icon for a link's origin as a small data URL, resolved and cached by the server.
     * `retry` means the server was too busy to look; the origin may still have an icon.
     */
    favicon: oc
      // The longest origin: a scheme, a 253-character host name and a port.
      .input(z.object({ origin: z.string().max("https://".length + 253 + ":65535".length) }))
      .output(z.object({ icon: z.string().nullable(), retry: z.boolean().optional() })),
    /**
     * An organization's own website host, found from its name for its logo, or null when no site
     * could be confirmed; `icon` is its logo as a small data URL when one was found with it.
     * `retry` means the server was too busy to look.
     */
    companySite: oc.input(z.object({ name: z.string().max(200) })).output(CompanySiteAnswer),
    /** `companySite` for a page's organizations in one request; answers follow `names`' order. */
    companySites: oc
      .input(z.object({ names: z.array(z.string().max(200)).min(1).max(50) }))
      .output(z.object({ sites: z.array(CompanySiteAnswer) })),
  },
  runs: {
    trace: oc
      .input(z.object({ runId: Id, includeDiagnostics: z.boolean() }))
      .output(RunTraceSchema),
    list: oc
      .input(z.object({ filter: z.enum(["active", "recent"]) }).safeExtend(listPageFields))
      .output(RunsListOutputSchema),
  },
  voice: {
    catalog: oc.input(z.object(listPageFields).nullish()).output(z.array(VoiceCatalogEntrySchema)),
    status: oc.output(VoiceStatusSchema),
    credentials: oc
      .input(z.object(listPageFields).nullish())
      .output(z.array(VoiceCredentialSchema)),
    connect: oc
      .input(
        z.object({
          provider: z.string(),
          apiKey: z.string().min(8),
          voiceId: z.string().max(120).optional(),
          speechModel: z.string().max(64).optional(),
        }),
      )
      .output(VoiceCredentialSchema),
    disconnect: oc
      .input(z.object({ provider: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true) })),
    setVoice: oc
      .input(z.object({ voiceId: z.string().min(1).max(120), provider: z.string().optional() }))
      .output(VoiceStatusSchema),
    setSpeechModel: oc
      .input(z.object({ provider: z.string().min(1), speechModel: z.string().max(64) }))
      .output(VoiceCredentialSchema),
    voices: oc
      .input(z.object({ provider: z.string().optional() }).safeExtend(listPageFields))
      .output(z.array(VoiceInfoSchema)),
    prepare: oc
      .input(
        z.object({
          text: z.string().max(20000),
          voiceId: z.string().max(120).optional(),
          botId: Id.optional(),
        }),
      )
      .output(z.object({ ready: z.boolean(), utterances: z.array(z.string()) })),
  },
};

export type AppContract = typeof appContract;

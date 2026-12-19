export * from "./computer-commands.js";

import { EmailNoticeSchema } from "./email-notice.js";
import { MessageRole, ReplyPreviewSchema } from "./thread-message-metadata.js";

export type { ReplyPreview } from "./thread-message-metadata.js";
export {
  canReactToThreadMessage,
  MessageRole,
  ReplyPreviewSchema,
} from "./thread-message-metadata.js";

import * as z from "zod";
import { botSecretDestinationSchema } from "./bot-secrets.js";
import { Id, IsoDate } from "./ids.js";
import { McpTransportSchema } from "./mcp.js";
import {
  RECRUITING_CANDIDATE_OUTPUT_SCHEMA,
  ReadRecruitingSourceInput,
  RecruitingActionDeliveryStateSchema,
  RecruitingArtifactRefSchema,
  RecruitingAssessmentAskTargetSchema,
  RecruitingCandidateFeedbackSelectionSchema,
  RecruitingCandidateSubsetResultSchema,
  RecruitingChatContextSchema,
  RecruitingCorrespondenceReferenceSchema,
  RecruitingId,
  RecruitingProfileActivityInput,
} from "./recruiting.js";
import { RecruitingCrmRoleReferenceSchema } from "./recruiting-crm.js";

export const ProductEventType = z.enum([
  "thread.message.created",
  "thread.cleared",
  "thread.message.updated",
  /** A queued message its sender removed before the run read it. */
  "thread.message.deleted",
  "thread.message.reaction",
  "thread.progress",
  /** Live-only guess at the user's next message after a finished reply. */
  "thread.suggestion",
  "thread.artifact",
  "thread.ask",
  "thread.choice",
  "thread.meta",
  "thread.computer",
  "thread.subagent",
  "thread.cloud_agent",
  "thread.call.ended",
  "run.started",
  "run.requeued",
  "run.steering.claimed",
  "run.checkpointed",
  "run.waiting_input",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "computer.status",
  "computer.takeover.requested",
  "computer.takeover.granted",
  "computer.takeover.released",
  "computer.command",
  "memory.revised",
  "routine.created",
  "routine.updated",
  "routine.fired",
  "skill.teaching.started",
  "skill.teaching.stopped",
  "skill.draft.created",
  "skill.saved",
  "effect.recorded",
  "effect.approval.answered",
  "agent.tool.called",
  "agent.tool.completed",
  "effect.reconciled",
  "usage.recorded",
  "bot.spawned",
  "bot.updated",
  "bot.archived",
  "bot.deleted",
  "group.created",
  "group.updated",
  "group.handoff",
  "recruiting.changed",
  "recruiting.context.adopted",
  "recruiting.action.transitioned",
  "recruiting.read",
  "recruiting.candidates.saved",
  "recruiting.material.read",
  "recruiting.assessment.saved",
  "recruiting.question.asked",
  "recruiting.searches.planned",
  "recruiting.profile.viewed",
  /** Liveness only: never persisted, never applied to a snapshot, always seq 0. */
  "heartbeat",
]);
export type ProductEventType = z.infer<typeof ProductEventType>;

/**
 * Live working display timestamps, on thread.progress and run.completed payloads.
 * `activeSince`: when this attempt began executing on its worker. `resumedAt`: the same
 * instant when the run resumed after a restart or recovery, null when it never resumed.
 */
export const RunTimingSchema = z.object({
  activeSince: IsoDate.optional(),
  resumedAt: IsoDate.nullable().optional(),
});
export type RunTiming = z.infer<typeof RunTimingSchema>;

export const THREAD_PROGRESS_THOUGHT_MAX_CHARS = 200;
/** thread.progress payload: run timing plus one user-safe thinking line on phase "thinking". */
export const ThreadProgressPayloadSchema = RunTimingSchema.extend({
  thought: z.string().max(THREAD_PROGRESS_THOUGHT_MAX_CHARS).optional(),
  thinkingSince: IsoDate.optional(),
});
export type ThreadProgressPayload = z.infer<typeof ThreadProgressPayloadSchema>;

export const ThreadSuggestionPayloadSchema = z.object({
  /** Exact public reply. Older suggestion events only carried a run id. */
  messageId: Id.optional(),
  text: z.string().min(1).max(200),
  /** A suggested answer to the card the run is waiting on, not a next message after a reply. */
  card: z.literal(true).optional(),
});

export const RunCompletedPayloadSchema = RunTimingSchema.extend({
  startedAt: IsoDate.optional(),
  activeMs: z.number().int().nonnegative().optional(),
  steps: z.array(z.object({ category: z.string(), count: z.number().int().positive() })),
  /** Model calls retried after a stalled stream; absent when none were. */
  modelRetries: z.number().int().positive().optional(),
});
export type RunCompletedPayload = z.infer<typeof RunCompletedPayloadSchema>;

/** Per-model-call execution timing; usage amounts remain in the existing usage ledger. */
export const UsageRecordedPayloadSchema = z.object({
  callId: Id,
  startedAt: IsoDate,
  durationMs: z.number().nonnegative(),
  outcome: z.enum(["completed", "failed"]),
  /** Time from the first to the last reasoning token, when the model streamed any. */
  thinkingMs: z.number().nonnegative().optional(),
});
export type UsageRecordedPayload = z.infer<typeof UsageRecordedPayloadSchema>;

export const BotMessageIntent = z.enum(["request", "result", "question", "status", "fyi"]);
export type BotMessageIntent = z.infer<typeof BotMessageIntent>;

export const MAX_CHART_DATA_ROWS = 5_000;

const ChartSpec = z.record(z.string(), z.any());

function embeddedChartRowCount(spec: Record<string, unknown>): number {
  const specData = Array.isArray(spec.data) ? spec.data.length : 0;
  const markData = Array.isArray(spec.marks)
    ? spec.marks.reduce((total, mark) => {
        if (!mark || typeof mark !== "object" || !Array.isArray(mark.data)) return total;
        return total + mark.data.length;
      }, 0)
    : 0;
  return specData + markData;
}

const ChartBlock = z
  .object({
    kind: z.literal("chart"),
    name: z.string(),
    /** Declarative Observable Plot spec, validated by render_plot before publish.
        z.any keeps the inferred type JSON-assignable for persistence. */
    spec: ChartSpec,
    data: z.array(z.any()).max(MAX_CHART_DATA_ROWS),
  })
  .superRefine((block, ctx) => {
    if (block.data.length + embeddedChartRowCount(block.spec) <= MAX_CHART_DATA_ROWS) return;
    ctx.addIssue({
      code: "custom",
      message: `Chart data exceeds the ${MAX_CHART_DATA_ROWS.toLocaleString("en-US")}-row limit`,
    });
  });

export const SecretAskPurpose = z.enum(["otp", "password", "api_key"]);
export type SecretAskPurpose = z.infer<typeof SecretAskPurpose>;

// ponytail: MCP form-mode's flat vocabulary; expand with upstream fields rather
// than a separate schema engine. Zod's native importer validates formats/bounds.
const formTitle = { title: z.string().optional(), description: z.string().optional() };
const formOption = z.strictObject({ const: z.string(), title: z.string() });
const formString = z.strictObject({
  ...formTitle,
  type: z.literal("string"),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  format: z.enum(["date", "uri", "email", "date-time"]).optional(),
  default: z.string().optional(),
});
export const AskFormFieldSchema = z.union([
  formString,
  z.strictObject({
    ...formTitle,
    type: z.literal("string"),
    enum: z.array(z.string()).min(1),
    enumNames: z.array(z.string()).optional(),
    default: z.string().optional(),
  }),
  z.strictObject({
    ...formTitle,
    type: z.literal("string"),
    oneOf: z.array(formOption).min(1),
    default: z.string().optional(),
  }),
  z.strictObject({
    ...formTitle,
    type: z.enum(["number", "integer"]),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    default: z.number().optional(),
  }),
  z.strictObject({ ...formTitle, type: z.literal("boolean"), default: z.boolean().optional() }),
  z.strictObject({
    ...formTitle,
    type: z.literal("array"),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    items: z.union([
      z.strictObject({ type: z.literal("string"), enum: z.array(z.string()).min(1) }),
      z.strictObject({ anyOf: z.array(formOption).min(1) }),
    ]),
    default: z.array(z.string()).optional(),
  }),
]);
export type AskFormField = z.infer<typeof AskFormFieldSchema>;
export const AskRequestedSchema = z
  .strictObject({
    type: z.literal("object"),
    properties: z.record(z.string(), AskFormFieldSchema),
    required: z.array(z.string()).optional(),
  })
  .refine(
    (schema) => schema.required?.every((name) => Object.hasOwn(schema.properties, name)) ?? true,
    "Required fields must exist",
  );
export type AskRequestedSchema = z.infer<typeof AskRequestedSchema>;
const AskFormContent = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
);
export type AskFormContent = z.infer<typeof AskFormContent>;
export const AskFormResponseSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("accept"), content: AskFormContent }),
  z.strictObject({ action: z.literal("cancel") }),
  z.strictObject({ action: z.literal("decline") }),
]);
export type AskFormResponse = z.infer<typeof AskFormResponseSchema>;
export const MailReplySendAnswerSchema = z.strictObject({
  action: z.literal("send"),
  body: z
    .string()
    .min(1)
    .max(20_000)
    .refine((value) => Boolean(value.trim())),
  cc: z.array(z.email()).max(100),
});
export type MailReplySendAnswer = z.infer<typeof MailReplySendAnswerSchema>;
export const MailReplyErrorCodeSchema = z.enum([
  "sender_unavailable",
  "sender_not_ready",
  "sender_changed",
  "send_failed",
  "delivery_unconfirmed",
]);
export type MailReplyErrorCode = z.infer<typeof MailReplyErrorCodeSchema>;
export const MailReplySchema = z.strictObject({
  from: z.string().trim().toLowerCase().nullable(),
  /** The sender name shown instead of the address (2026-12-18: recruiters never see sending addresses). */
  fromName: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  bcc: z.array(z.string()),
  subject: z.string(),
  body: z.string(),
  inReplyTo: z.strictObject({
    emailId: Id,
    sourceId: Id,
    threadId: z.string().nullable(),
    subject: z.string().nullable(),
    sender: z.string().nullable(),
    /** Who wrote the email this card answers: the person ("received") or this mailbox ("sent"). Older cards omit it. */
    direction: z.enum(["received", "sent"]).optional(),
    receivedContent: z.object({ text: z.string(), isSnippet: z.boolean() }).optional(),
    /** The role's own reading of the original, quoted from it when it addressed the assistant. */
    instructionsToAssistant: z.string().optional(),
    inboxKey: z.string().optional(),
    roleId: Id.optional(),
  }),
  status: z.enum([
    "needs_approval",
    "sending",
    "sent",
    "discarded",
    "not_sent",
    "failed",
    "unknown",
  ]),
  sentAt: IsoDate.nullable(),
  /** Provider ID of the sent reply, as recorded by the send receipt. */
  sentEmailId: Id.optional(),
  canAnswer: z.boolean().optional(),
  error: z.string().optional(),
  /** The candidate's questions that the agent says nothing the recruiter said or saved answers. */
  openQuestions: z.array(z.string().min(1).max(500)).max(20).optional(),
  /** Interview times the reply offers; each is held privately on the recruiter's calendar once sent. */
  proposedTimes: z
    .array(z.strictObject({ start: IsoDate, lengthInMinutes: z.number().int().min(5).max(480) }))
    .max(6)
    .optional(),
  /**
   * Other ways to answer, each a complete reply under a short label, when the reply turns on a
   * decision only the recruiter makes; one of them matches `body`, which the card starts on.
   */
  replyOptions: z
    .array(
      z.strictObject({ label: z.string().min(1).max(80), body: z.string().min(1).max(20_000) }),
    )
    .min(2)
    .max(4)
    .optional(),
});
export type MailReply = z.infer<typeof MailReplySchema>;
export const AskAnswerSchema = z.union([
  z.string().min(1),
  AskFormResponseSchema,
  MailReplySendAnswerSchema,
]);
export type AskAnswer = z.infer<typeof AskAnswerSchema>;

export function parseAskFormResponse(
  schema: AskRequestedSchema,
  response: unknown,
): AskFormResponse {
  const parsed = AskFormResponseSchema.parse(response);
  if (parsed.action !== "accept") return parsed;
  // JSON Schema defaults are UI suggestions, not implicit user answers.
  const properties = Object.fromEntries(
    Object.entries(schema.properties).map(([name, { default: _default, ...field }]) => [
      name,
      field,
    ]),
  );
  const result = z
    .fromJSONSchema({ ...schema, properties, additionalProperties: false })
    .safeParse(parsed.content);
  if (!result.success)
    throw new Error(
      result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n"),
    );
  const content = result.data;
  return { action: "accept", content: AskFormContent.parse(content) };
}

/** The person may pick several of the options; they can still type their own answer too. */
export const AskMultiple = z
  .boolean()
  .describe(
    "true when the person may pick more than one option (e.g. several kinds of experience that all count); leave out for a single choice.",
  );

/** Queries of the retired planned-search events; kept so stored events still read. */
export const PlannedPeopleSearchesSchema = z.array(z.string().trim().min(3).max(300)).max(4);
const askQuestion = {
  question: z
    .string()
    .min(1)
    .max(240)
    .describe(
      "One question with a single question mark; a recommendation follows it as a statement, never as a second question.",
    ),
};
/**
 * One choice on a question card: a short label and one optional line on what picking it means
 * (Claude Agent SDK AskUserQuestion options carry `label` and `description`). A bare string from
 * an older call is read as its label (ask-card.ts shortAskOptions).
 */
export const AskOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(160).optional(),
});
export type AskOption = z.infer<typeof AskOptionSchema>;
export const askOptionLabel = (option: AskOption) => option.label;

export const AskUserInputSchema = z.union([
  z.strictObject({
    ...askQuestion,
    options: z
      .array(AskOptionSchema)
      .min(2)
      .max(4)
      .refine((values) => new Set(values.map(askOptionLabel)).size === values.length),
    suggestedReply: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Single choice only: the complete reply the recruiter's recent words clearly imply, in " +
          "their language and voice, keeping conditions and scope. Omit when unsure, for approvals, " +
          "sends, spending, secrets or candidate decisions, or to assume they agree with your pick.",
      ),
    multiple: AskMultiple.optional(),
    keepWorking: z.literal(true).optional(),
  }),
  z.strictObject({ ...askQuestion, requestedSchema: AskRequestedSchema }),
]);
export const AskUserInputJsonSchema = z.toJSONSchema(AskUserInputSchema);

/** Literal messages shown before a Gmail account is authorized. They are never a send approval. */
export const ConnectionEmailDrafts = z
  .array(
    z.strictObject({
      to: z.array(z.email().max(254)).length(1),
      subject: z.string().trim().min(1).max(500),
      body: z
        .string()
        .min(1)
        .max(50_000)
        .refine((v) => Boolean(v.trim()), "Provide the complete email body."),
    }),
  )
  .min(1)
  .max(50);

/** An integration the agent needs the user to connect, shown as a connect card. */
export const AskConnectionSchema = z.strictObject({
  /** The MCP server whose existing OAuth flow the card runs. */
  serverId: Id,
  name: z.string().trim().min(1).max(80),
  iconUrl: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "Expected an HTTPS icon URL")
    .optional(),
  drafts: ConnectionEmailDrafts.optional(),
  /** One sentence on why the agent needs it. */
  reason: z.string().trim().min(1).max(240),
});
export type AskConnection = z.infer<typeof AskConnectionSchema>;
/** The answer a connect card sends; the runtime still verifies the connection itself. */
export const ConnectionAskAnswer = z.enum(["connected", "not_connected"]);
export type ConnectionAskAnswer = z.infer<typeof ConnectionAskAnswer>;

/** A vote cast on a poll card, by the person or by a member bot. */
export const PollVoteSchema = z.object({
  voter: z.enum(["user", "bot"]),
  /** The person's user id or the voting bot's id. */
  voterId: Id,
  name: z.string(),
  optionIds: z.array(z.string()).min(1),
});
export type PollVote = z.infer<typeof PollVoteSchema>;

/**
 * A question or vote that does not pause the asking agent: it keeps working, votes count live
 * until the deadline, and the asker is woken with the result when the poll closes.
 */
export const PollBlockSchema = z.object({
  kind: z.literal("poll"),
  pollId: Id,
  question: z.string(),
  options: z
    .array(z.object({ id: z.string(), label: z.string() }))
    .min(2)
    .max(6),
  multiple: z.boolean().default(false),
  /** Also wait for the conversation's other assistants before closing early. */
  includeTeam: z.boolean().default(false),
  closesAt: IsoDate,
  status: z.enum(["open", "closed"]),
  votes: z.array(PollVoteSchema).default([]),
});
export type PollBlock = z.infer<typeof PollBlockSchema>;

/** Most a canvas's own saved data may take. */
export const CANVAS_STATE_MAX_BYTES = 64_000;
/** Most HTML one canvas may carry. */
export const CANVAS_HTML_MAX_BYTES = 150_000;

/**
 * A small interactive app an agent wrote for this conversation. It runs in the sandboxed HTML
 * frame (no network, no app session); the agent can rewrite it, and the app can save its own
 * data, which the agent reads back.
 */
export type CanvasJson =
  | string
  | number
  | boolean
  | null
  | CanvasJson[]
  | { [key: string]: CanvasJson };
export const CanvasJsonSchema: z.ZodType<CanvasJson> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(CanvasJsonSchema),
    z.record(z.string(), CanvasJsonSchema),
  ]),
);

export const CanvasBlockSchema = z.object({
  kind: z.literal("canvas"),
  canvasId: Id,
  title: z.string(),
  html: z.string(),
  revision: z.number().int().positive(),
  /** The app's own saved data, as JSON. */
  state: CanvasJsonSchema.optional(),
});
export type CanvasBlock = z.infer<typeof CanvasBlockSchema>;

const ViewCell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** Records an agent lays out for reading: a table, a board grouped by one column, or metrics. */
export const ViewBlockSchema = z.object({
  kind: z.literal("view"),
  title: z.string().optional(),
  layout: z.enum(["table", "board", "metrics"]),
  columns: z
    .array(z.object({ key: z.string(), label: z.string() }))
    .max(12)
    .default([]),
  rows: z.array(z.record(z.string(), ViewCell)).max(500).default([]),
  /** Board layout: the column whose values name the lanes. */
  groupBy: z.string().optional(),
  metrics: z
    .array(z.object({ label: z.string(), value: z.string(), detail: z.string().optional() }))
    .max(8)
    .default([]),
});
export type ViewBlock = z.infer<typeof ViewBlockSchema>;

export const AskBlockSchema = z
  .object({
    kind: z.literal("ask"),
    /** Editable draft generated with this question. It never counts as an answer. */
    suggestedReply: z.string().trim().min(1).max(200).optional(),
    text: z.string(),
    /** Original model tool call which displayed this card. */
    toolCallId: Id.optional(),
    approvalEffectId: Id.optional(),
    /**
     * Addressed drafts as reviewed on this card; batch subjects belong to their own recipients.
     * `body` is the email's text, shown on the card as written (the first few emails only).
     */
    reviewedEmails: z
      .array(
        z.object({
          to: z.array(z.string()),
          subject: z.string().optional(),
          body: z.string().optional(),
          /** Why the contact lookup's address may be wrong to send to; the recruiter decides. */
          notice: EmailNoticeSchema.optional(),
          /** The mailbox it goes out from, where the card knows it. */
          from: z.string().optional(),
          /** Its place among the role's emails: 1 is the first email, 2 the first follow-up. */
          step: z.number().int().min(1).optional(),
          /** For a follow-up: days after the email before it. */
          daysAfter: z.number().min(0).optional(),
        }),
      )
      .optional(),
    /** Each fact these emails state, with the record it comes from and the words there. */
    emailFacts: z
      .array(
        z.object({
          claim: z.string(),
          source: z.enum(["role", "company", "recruiter"]),
          quote: z.string(),
        }),
      )
      .optional(),
    mailReply: MailReplySchema.optional(),
    /**
     * A recruiting email kind the recruiter may, on this card, let this role send without a card
     * from now on ("always" action; their standing approval, decided 2026-12-12). "reply" is kept
     * so reply cards stored before 2026-12-18 still read; replies no longer take a standing choice.
     */
    standingSend: z.enum(["first_email", "reply"]).optional(),
    /** Retired main-chat role choice for a candidate email; kept so stored cards still read. */
    candidateMailInboxId: Id.optional(),
    supersedesCandidateMailInboxId: Id.optional(),
    approvalEvidenceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    detail: z.string().optional(),
    input: z.enum(["text", "secret"]).optional(),
    /** Why the secret is needed; drives field label on the masked card. */
    purpose: SecretAskPurpose.optional(),
    // Records what the runtime could produce under either deployment mode, so
    // an ask persisted before an owner toggles the private-HTTP flag still
    // validates on replay.
    credential: botSecretDestinationSchema({ allowPrivateHttpOrigin: true }).optional(),
    /** expired: the wait ended before anyone answered; the card is closed. */
    status: z.enum(["pending", "answered", "expired"]).optional(),
    /** The options are checkboxes: the answer is every picked label plus any typed text. */
    multiple: z.boolean().optional(),
    answer: z.string().optional(),
    /** The answer was typed in the chat while the card was open, not given on the card. */
    answeredInChat: z.literal(true).optional(),
    /**
     * The agent kept working after posting it (ask_user keepWorking): no run waits on it, so it
     * stays open until answered, and its answer reaches the agent as the person's message.
     */
    heldOpen: z.literal(true).optional(),
    requestedSchema: AskRequestedSchema.optional(),
    formResponse: AskFormResponseSchema.optional(),
    connection: AskConnectionSchema.optional(),
    /** A copy of another conversation's card: answering it answers that card. */
    answerTarget: z.object({ threadId: Id, runId: Id, messageId: Id }).optional(),
    actions: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          /** What picking this choice means, shown under its label. */
          description: z.string().optional(),
          outcome: z.enum(["created", "cancelled", "send_approved"]).optional(),
        }),
      )
      .optional(),
  })
  .refine(
    (block) =>
      !block.mailReply ||
      Boolean(
        block.approvalEffectId &&
          block.actions?.every((action) => ["allow", "deny"].includes(action.id)) &&
          block.actions.some((action) => action.id === "allow") &&
          block.actions.some((action) => action.id === "deny"),
      ),
    "A mail reply belongs to one one-time native approval",
  )
  .refine(
    (block) =>
      !block.requestedSchema ||
      (!block.approvalEffectId &&
        block.input !== "secret" &&
        !block.purpose &&
        !block.credential &&
        !block.actions?.length),
    "A form cannot be an approval, secret or choice card",
  )
  .refine(
    (block) =>
      !block.connection ||
      (!block.requestedSchema &&
        !block.approvalEffectId &&
        block.input !== "secret" &&
        !block.purpose &&
        !block.credential &&
        !block.actions?.length),
    "A connect card cannot be a form, approval, secret or choice card",
  )
  .refine(
    (block) => !block.formResponse || Boolean(block.requestedSchema && block.status === "answered"),
    "A form response belongs to an answered form",
  );

/** A BCP 47 language tag for the interface, such as "zh-CN" or "en". */
/** An IANA time zone name as the sender's device reports it, such as "America/Chicago". */
export const ClientTimeZone = z
  .string()
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/);

export const UiLocaleTag = z
  .string()
  .max(35)
  .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);

export const MessageBlock = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    text: z.string(),
    recruitingFeedback: RecruitingCandidateFeedbackSelectionSchema.optional(),
    correspondenceReference: RecruitingCorrespondenceReferenceSchema.optional(),
    crmRoleReference: RecruitingCrmRoleReferenceSchema.optional(),
    recruitingContext: RecruitingChatContextSchema.optional(),
    /** Set by the server on a role team's round list; `roundId` once the round is recorded. */
    recruitingRoundList: z.object({ roundId: z.string().optional() }).optional(),
    /** Set by the server on the message it records an answer to a question card as (picked, typed on the card or spoken). */
    cardAnswer: z.literal(true).optional(),
    /** The sender's interface language when they wrote this, such as "zh-CN" or "en". */
    uiLocale: UiLocaleTag.optional(),
    /** The sender's device time zone when they wrote this. */
    timeZone: ClientTimeZone.optional(),
    /** Sent with the New role form: the recruiter asked to open this as a new role. */
    newRole: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal("card"),
    lines: z.array(z.object({ k: z.string(), v: z.string() })),
  }),
  z.strictObject({
    /** A role's emails as they were just saved: the first email and its follow-ups, in order. */
    kind: z.literal("role_emails"),
    /** The mailbox they go out from, where the save named one. */
    from: z.string().optional(),
    emails: z
      .array(
        z.strictObject({
          /** Empty for a follow-up that replies in the first email's thread. */
          subject: z.string(),
          body: z.string(),
          /** For a follow-up: days after the email before it. */
          daysAfter: z.number().min(0).optional(),
        }),
      )
      .min(1)
      .max(10),
  }),
  z.strictObject({
    kind: z.literal("candidate_subset"),
    result: RecruitingCandidateSubsetResultSchema,
    groupId: Id.optional(),
  }),
  z.object({
    /** Opens a role's conversation from another conversation. */
    kind: z.literal("role_link"),
    /** Present only for a role created for this authenticated human message. */
    openingRequestMessageId: Id.optional(),
    /** Native receipt in the new role, tied to the opening request. */
    assignmentDeliveryId: Id.optional(),
    /** The opening request's own client nonce, published after native receipt. */
    openedFromClientNonce: z.string().optional(),
    messageId: Id.optional(),
    groupId: z.string(),
    title: z.string(),
    /** Opens one person in the role at a tab: their name and the drawer target `<tab>.<key>`. */
    person: z.strictObject({ name: z.string(), detail: z.string() }).optional(),
    /** Opens the role at one of its pages instead of its conversation. */
    view: z.enum(["results", "brief", "sequence", "interview"]).optional(),
  }),
  z.strictObject({
    /** Asks the recruiter for the outcome of a role's interview that has ended; its form records it. */
    kind: z.literal("interview_outcome"),
    roleId: Id,
    eventId: Id,
    title: z.string(),
    start: z.string(),
    end: z.string(),
    round: z.number().int().min(1),
  }),
  AskBlockSchema,
  z.object({
    kind: z.literal("choice"),
    question: z.string(),
    subtitle: z.string().optional(),
    options: z.array(z.object({ id: z.string(), letter: z.string(), label: z.string() })),
    /** Set once the user picks an option; renders the picker as answered. */
    answerId: z.string().optional(),
  }),
  z.object({
    /** Inline app authorization card (Composio-backed): logo, name, one-line
        description, and an Authorize button that flips to connected. */
    kind: z.literal("app_connect"),
    connectorId: z.string().optional(),
    provider: z.string(),
    name: z.string(),
    description: z.string(),
    logo: z.string().nullable(),
    status: z.enum(["pending", "connected"]),
  }),
  z.object({
    kind: z.literal("connect"),
    name: z.string(),
    initial: z.string(),
    color: z.string(),
    status: z.enum(["pending", "connected"]),
  }),
  z.object({
    kind: z.literal("computer"),
    state: z.string(),
    text: z.string(),
  }),
  z.object({
    /** Transcript card left in the thread when the bot hangs up a voice call. */
    kind: z.literal("voice_call"),
    /** Absent when the call had no client nonce to derive an id from. */
    callId: z.string().optional(),
    title: z.string(),
    farewell: z.string(),
  }),
  z.object({
    kind: z.literal("meta"),
    text: z.string(),
    /** Set on the line a stop leaves, so the newest one offers to continue the stopped work. */
    resume: z.literal(true).optional(),
    savedPeopleAtStop: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("progress"),
    text: z.string(),
    /** Provider-generated tool status rather than assistant-authored narration. */
    activity: z.literal(true).optional(),
    /** A question to the person being written; shown even when reply streaming is off. */
    question: z.literal(true).optional(),
    pendingToolNames: z.array(z.string()).optional(),
    pendingToolCalls: z
      .array(
        z.object({
          name: z.string(),
          executionId: z.string().optional(),
          startedAt: IsoDate.optional(),
          /** Work category of the call, from its tool name and closed operation. */
          activity: z.string().max(40).optional(),
          /** Recruiter-facing topic of the call, e.g. a history query; never ids or JSON. */
          detail: z.string().max(80).optional(),
        }),
      )
      .optional(),
    /** Set while the runtime compacts context; cleared by the next progress update. */
    phase: z.enum(["compacting", "thinking", "retrying"]).optional(),
    /** User-safe label for the thinking phase; never raw reasoning. */
    summary: z.string().max(80).optional(),
    at: z.string().optional(),
    /** When the current thinking stretch began; drives the developer view's thinking clock. */
    thinkingSince: IsoDate.optional(),
  }),
  z.object({
    kind: z.literal("steps"),
    steps: z.array(
      z.object({
        label: z.string(),
        count: z.number().int().positive(),
        status: z.enum(["failed", "paused"]).optional(),
        /** Audited count of people with an email, never inferred from returned text. */
        peopleWithEmail: z.number().int().nonnegative().optional(),
        executionId: z.string().optional(),
        startedAt: IsoDate.optional(),
        durationMs: z.number().int().nonnegative().optional(),
        /** Work category of the call, from its tool name and closed operation. */
        activity: z.string().max(40).optional(),
        /** Recruiter-facing topic of the call, e.g. a history query; never ids or JSON. */
        detail: z.string().max(80).optional(),
      }),
    ),
    durationMs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("subagent"),
    agentId: z.string(),
    name: z.string(),
    task: z.string(),
    status: z.enum(["running", "completed", "failed"]),
    progress: z.string().optional(),
    result: z.string().optional(),
  }),
  z.object({
    kind: z.literal("child_bot"),
    botId: z.string(),
    name: z.string(),
    title: z.string().optional(),
    status: z.enum(["created", "archived", "deleted"]),
  }),
  z.object({
    /** Compact card for a remote cloud coding agent (not the bot computer). */
    kind: z.literal("cloud_agent"),
    agentId: z.string(),
    title: z.string(),
    status: z.enum(["running", "finished", "failed", "cancelled"]),
    url: z.string(),
    branch: z.string().optional(),
    prUrl: z.string().optional(),
    latestRunId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("skill_draft"),
    skillId: Id,
    name: z.string(),
    goal: z.string(),
    playbook: z.object({
      whenToUse: z.string(),
      inputs: z.array(z.string()),
      steps: z.array(z.string()),
      howToCheck: z.string(),
      whatToReturn: z.string(),
      approvalBoundaries: z.string(),
      failureHandling: z.string(),
    }),
    status: z.enum(["draft", "saved"]),
  }),
  ChartBlock,
  PollBlockSchema,
  CanvasBlockSchema,
  ViewBlockSchema,
  z.object({
    /** Approval card for an agent-created MCP server. The user completes the
        OAuth popup (or confirms no authorization is needed) in the UI. The
        status persists so the card renders its decision after a remount. */
    kind: z.literal("mcp_approval"),
    name: z.string(),
    serverId: Id,
    transport: McpTransportSchema,
    endpoint: z.string().nullable(),
    needsOAuth: z.boolean(),
    status: z.enum(["pending", "connected", "dismissed"]).default("pending"),
  }),
  z.object({
    kind: z.literal("image"),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
  }),
  z.object({
    kind: z.literal("file"),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
    size: z.number().int().nonnegative(),
    preview: z
      .object({ label: z.string(), source: ReadRecruitingSourceInput.nullable() })
      .optional(),
  }),
  z.object({
    kind: z.literal("handoff"),
    fromBotId: Id,
    toBotId: Id,
    text: z.string(),
    /** Links ownership transfers in one user-started group turn. */
    hop: z.number().int().positive().optional(),
    /** The sender asked to check this stage's result: it is handed back when the stage ends. */
    reportBack: z.boolean().optional(),
    /** Returns a finished or failed stage, or its one mid-stage check-in, to the member that asked. */
    report: z.enum(["completed", "failed", "progress"]).optional(),
  }),
  z.object({
    /** A group-chat message delivered into a member bot's own thread. */
    kind: z.literal("channel_message"),
    provider: z.string(),
    /** Per-message network when a provider spans multiple transports. */
    transport: z.string().optional(),
    channelId: Id,
    fromAddress: z.string(),
    fromLabel: z.string(),
    text: z.string(),
    hop: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /** Shown in the sending bot's own chat, so the user can see what it sent. */
    kind: z.literal("bot_message_sent"),
    toBotId: Id,
    toBotName: z.string(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
  }),
  z.object({
    /** Delivered into the receiving bot's own chat as the prompt that woke it. */
    kind: z.literal("bot_message_received"),
    fromBotId: Id,
    fromBotName: z.string(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
    /** Sender-thread echo this delivery answers, when applicable. */
    returnToMessageId: Id.optional(),
    /** Conversation the outcome returns to when it differs from the sender's own chat. */
    returnThreadId: Id.optional(),
    /** Links in a bot-started chain; absent when a person started it. */
    hop: z.number().int().nonnegative().optional(),
    /** The recruiter's own words this hands over, as they wrote them (delegate_work). */
    recruiterWords: z.string().optional(),
  }),
]);
export type MessageBlock = z.infer<typeof MessageBlock>;

export const RecruitingChangedPayloadSchema = z.strictObject({
  roleId: RecruitingId.nullable(),
});
export type RecruitingChangedPayload = z.infer<typeof RecruitingChangedPayloadSchema>;

export const RecruitingContextAdoptedPayloadSchema = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  contextArtifact: RecruitingArtifactRefSchema,
});
export type RecruitingContextAdoptedPayload = z.infer<typeof RecruitingContextAdoptedPayloadSchema>;

export const RecruitingActionTransitionedPayloadSchema = z.strictObject({
  taskId: RecruitingId,
  actionId: RecruitingId,
  from: RecruitingActionDeliveryStateSchema.nullable(),
  to: RecruitingActionDeliveryStateSchema,
});
export type RecruitingActionTransitionedPayload = z.infer<
  typeof RecruitingActionTransitionedPayloadSchema
>;

export const RecruitingReadPayloadSchema = z.discriminatedUnion("phase", [
  z.strictObject({
    phase: z.literal("bound"),
    taskId: RecruitingId,
    actionId: RecruitingId,
    effectId: RecruitingId,
    toolName: z.enum(["get_task", "get_rows"]),
  }),
  z.strictObject({
    phase: z.literal("recorded"),
    taskId: RecruitingId,
    actionId: RecruitingId,
    effectId: RecruitingId,
    outputArtifact: RecruitingArtifactRefSchema,
  }),
]);
export type RecruitingReadPayload = z.infer<typeof RecruitingReadPayloadSchema>;

export const RecruitingCandidatesSavedPayloadSchema = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  effectId: RecruitingId,
  mcpServerId: RecruitingId,
  serverRevision: z.number().int().positive(),
  providerTaskId: RecruitingId,
  requestCursor: z.string().nullable(),
  outputArtifact: RecruitingArtifactRefSchema,
  candidateOutputSchema: z.literal(RECRUITING_CANDIDATE_OUTPUT_SCHEMA),
});
export type RecruitingCandidatesSavedPayload = z.infer<
  typeof RecruitingCandidatesSavedPayloadSchema
>;

export const RecruitingMaterialReadPayloadSchema = z.strictObject({
  reader: z.literal("web_fetch"),
  artifact: RecruitingArtifactRefSchema,
  url: z.httpUrl(),
  readAt: IsoDate,
});
export type RecruitingMaterialReadPayload = z.infer<typeof RecruitingMaterialReadPayloadSchema>;

export const RecruitingSearchesPlannedPayloadSchema = z.strictObject({
  queries: PlannedPeopleSearchesSchema,
});

export const RecruitingAssessmentSavedPayloadSchema = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  candidateKey: RecruitingId,
  version: z.number().int().positive(),
  effectId: RecruitingId,
});
export type RecruitingAssessmentSavedPayload = z.infer<
  typeof RecruitingAssessmentSavedPayloadSchema
>;

export const RecruitingQuestionAskedPayloadSchema = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  target: RecruitingAssessmentAskTargetSchema,
  effectId: RecruitingId,
  messageId: Id,
  askIndex: z.number().int().nonnegative(),
});
export type RecruitingQuestionAskedPayload = z.infer<typeof RecruitingQuestionAskedPayloadSchema>;

export const RecruitingProfileViewedPayloadSchema = RecruitingProfileActivityInput.extend({
  /** Stored rows are never rewritten: a view recorded before the key rename keeps "autumn:<key>". */
  candidateKey: z
    .string()
    .max(300)
    .regex(/^(sourced|autumn|crm):\S+$/),
  roleTitle: z.string(),
  /** Exact imported attachment provenance; never an execution or approval receipt. */
  crmSource: RecruitingCrmRoleReferenceSchema.optional(),
  crmBindingEffectId: Id.nullable(),
  viewId: z.uuid(),
  actorUserId: Id,
  actorName: z.string().nullable(),
});

export const NativeAskAnswerPayloadSchema = z.strictObject({
  messageId: Id,
  askIndex: z.number().int().nonnegative(),
  answerMessageId: Id,
  answeredByUserId: Id,
});
export type NativeAskAnswerPayload = z.infer<typeof NativeAskAnswerPayloadSchema>;

export const EffectApprovalAnsweredPayloadSchema = z.strictObject({
  approvalEvidenceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  effectId: Id,
  messageId: Id,
  answerMessageId: Id.optional(),
  askIndex: z.number().int().nonnegative(),
  answeredByUserId: Id,
  answer: z.enum(["allow", "always", "deny"]),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type EffectApprovalAnsweredPayload = z.infer<typeof EffectApprovalAnsweredPayloadSchema>;

const RunRequeuedPayloadSchema = z.strictObject({
  status: z.enum(["queued", "waiting_takeover"]),
});

/**
 * Typed payloads of stored events. Rows are kept forever and replayed, so a change here (or to
 * the event types or message blocks) must bump EVENT_FORMAT_VERSION; the golden test enforces it.
 */
export const PRODUCT_EVENT_PAYLOAD_SCHEMAS: Partial<Record<ProductEventType, z.ZodType>> = {
  "recruiting.profile.viewed": RecruitingProfileViewedPayloadSchema,
  "recruiting.changed": RecruitingChangedPayloadSchema,
  "recruiting.context.adopted": RecruitingContextAdoptedPayloadSchema,
  "recruiting.action.transitioned": RecruitingActionTransitionedPayloadSchema,
  "recruiting.read": RecruitingReadPayloadSchema,
  "recruiting.candidates.saved": RecruitingCandidatesSavedPayloadSchema,
  "recruiting.material.read": RecruitingMaterialReadPayloadSchema,
  "recruiting.assessment.saved": RecruitingAssessmentSavedPayloadSchema,
  "recruiting.question.asked": RecruitingQuestionAskedPayloadSchema,
  "recruiting.searches.planned": RecruitingSearchesPlannedPayloadSchema,
  "thread.choice": NativeAskAnswerPayloadSchema,
  "effect.approval.answered": EffectApprovalAnsweredPayloadSchema,
  "run.requeued": RunRequeuedPayloadSchema,
  "run.completed": RunCompletedPayloadSchema,
  "thread.progress": ThreadProgressPayloadSchema,
  "thread.suggestion": ThreadSuggestionPayloadSchema,
};

/** Version of the stored event and message format. Bump it with every shape change. */
export const EVENT_FORMAT_VERSION = 50;

export const ProductEventSchema = z
  .object({
    id: Id,
    spaceId: Id,
    threadId: Id,
    botId: Id,
    seq: z.number().int().nonnegative(),
    type: ProductEventType,
    runId: Id.optional(),
    createdAt: z.string(),
    payload: z.record(z.string(), z.unknown()),
  })
  .superRefine((event, ctx) => {
    if (event.type === "run.requeued" && !event.runId) {
      ctx.addIssue({ code: "custom", path: ["runId"], message: "Requeue requires its run" });
    }
    const schema = PRODUCT_EVENT_PAYLOAD_SCHEMAS[event.type];
    if (!schema) return;
    const parsed = schema.safeParse(event.payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
      }
    }
  });
export type ProductEvent = z.infer<typeof ProductEventSchema>;

export const ThreadMessageSchema = z.object({
  forwardedFromKruit: z.literal(true).optional(),
  /** Authenticated recruiter messages and cards that led to this reply, when requested. */
  requestMessageIds: z.array(Id).optional(),
  /** Server-generated continuation; retained for history but hidden in conversation views. */
  internal: z.boolean().optional(),
  id: Id,
  threadId: Id,
  seq: z.number().int().nonnegative(),
  role: MessageRole,
  blocks: z.array(MessageBlock),
  botId: Id.optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().optional(),
  replyPreview: ReplyPreviewSchema.nullable().optional(),
  runId: Id.optional(),
  /** Set when the message was sent from a live voice call; groups one call's transcript. */
  callId: z.string().optional(),
  createdAt: z.string(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

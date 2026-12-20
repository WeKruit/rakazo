import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { MailReplyErrorCode } from "@rakazo/contracts";
import { MailReplyErrorCodeSchema } from "@rakazo/contracts";
import {
  abortableDelay,
  INSTANTLY_MCP_ENDPOINT,
  LITERAL_EMAIL_NOTE,
  literalEmailReady,
  PLACEHOLDER_NOTE,
  unfilledPlaceholder,
} from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  accountPlan,
  alreadyContacted,
  campaignSendCardHash,
  createRoleCampaign,
  findRoleCampaign,
  IsolationError,
  planLimitFacts,
  roleCampaignKey,
  roleHistoryKey,
  roleSequenceKey,
  Prisma as Sql,
  saveRoleCampaign,
  shortlistRolePeopleForEmail,
  splitByPlanRoom,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import addressparser from "nodemailer/lib/addressparser";
import { z } from "zod";
import { OWN_EMAIL_STEP, ownEmailSequences, ownFirstEmails } from "./campaign-own-emails.js";
import {
  followUpPositions,
  followUpsAs,
  followUpVariables,
  namedFollowUpSteps,
  roleStepsFrom,
  saveOwnFollowUp,
  withFollowUpTemplates,
} from "./campaign-own-follow-ups.js";
import { confirmedRecipients, confirmedSends, sendingElsewhere } from "./campaign-send-record.js";
import { readBoundedText } from "./connector-http.js";
import { instantlyThreadCorrespondent, receivedInstantlyAnchor } from "./instantly-reply.js";
import { addSendersForToday, spreadOverAccountSenders } from "./instantly-sender-rotation.js";
import type { SendingToday } from "./instantly-senders.js";
import {
  adoptAssignedSenders,
  adoptLegacySender,
  confirmedSendingMailbox,
  confirmedSendingMailboxes,
  defaultSendingMailbox,
  EnsureSenderInput,
  ensureSendingIdentity,
  noSelfSetup,
  ownMailboxSendingAllowed,
  requireSendingMailboxReady,
  SendingMailboxError,
  sendingMailboxState,
  sendingToday,
} from "./instantly-senders.js";
import { recipientParts, untypedAddressRefusal } from "./named-address.js";
import { oneAtATime } from "./one-at-a-time.js";
import { outreachStopRefusal, outreachStops, stopContact } from "./outreach-stops.js";
import { providerAnswer } from "./platform-tool-text.js";
import type { EmailNotice, FoundEmail } from "./recruiting/candidates/contact-lookup.js";
import { linkedinPersonKey } from "./recruiting/candidates/profiles.js";
import { bestLookedUpEmail, lookedUpContactEmails } from "./recruiting/search/research.js";
import { campaignObservedDetails } from "./recruiting-campaign-details.js";
import { RefusedBeforeSending } from "./send-outcome.js";
import { checkDeliveryCopies, requireInternalRecipients, stageDeliveryRestricted } from "./stage-delivery.js";
import { InterviewGuestEmailInput, sendInterviewGuestEmail } from "./instantly-guest-email.js";
import { rolePreviewPerson, savedRoleEmails, sendTestEmails } from "./instantly-test-email.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";
import type { HeldHours } from "./send-now-hours.js";
import { stillWaiting, withSentNow } from "./send-now-hours.js";
import { daysBeforeSteps, providerDelays } from "./instantly-step-delays.js";

/**
 * Local REST-backed Instantly campaign/lead tools (official v2 API, https://developer.instantly.ai).
 * Approval classes live in @rakazo/core action-approval: non-sending writes are internal
 * record-keeping; activate_campaign (the only call that starts sending) is an explicit one-time card.
 */
const API = "https://api.instantly.ai/api/v2";
const Uuid = z.uuid();
export const Email = z.email().max(254);
export const Step = z.strictObject({
  subject: z
    .string()
    .max(500)
    .refine((subject) => !unfilledPlaceholder(subject), PLACEHOLDER_NOTE)
    .describe(
      "Empty for a follow-up: it goes as a reply in the first email's thread, under that email's subject. Any subject of its own, \"Re: …\" included, starts a new thread.",
    ),
  body: z
    .string()
    .min(1)
    .max(20_000)
    .describe('Plain text: a blank line between paragraphs, "• " to start a bullet.')
    .refine((body) => !unfilledPlaceholder(body), PLACEHOLDER_NOTE),
  delay_days: z
    .number()
    .int()
    .min(0)
    .max(366)
    .default(0)
    .describe("Days to wait before this step."),
});
/** The role's emails in order: the first needs its own subject, a follow-up may leave it empty. */
export const Steps = z
  .array(Step)
  .min(1)
  .max(10)
  .refine((steps) => Boolean(steps[0]?.subject.trim()), {
    message: "Email 1 needs a subject.",
    path: [0, "subject"],
  });
const TimeOfDay = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const SendHoursPreset = z.enum(["weekdays_9_to_5", "any_time"]);
const SendHours = z.union([
  SendHoursPreset,
  z.strictObject({
    timing: z
      .strictObject({ from: TimeOfDay, to: TimeOfDay })
      .refine(({ from, to }) => from < to, "The start must precede the cutoff on the same day."),
    days: z
      .record(z.enum(["0", "1", "2", "3", "4", "5", "6"]), z.boolean())
      .refine((days) => Object.values(days).some(Boolean), "Select at least one sending day."),
  }),
]);
type SendHours = z.output<typeof SendHours>;
const CampaignSetup = {
  eaccount: Email.describe("Your connected sending mailbox. Never a contact address."),
  steps: Steps.optional().describe("The role's emails; first item is email 1."),
  timezone: z
    .string()
    .max(64)
    .default("America/Chicago")
    .describe(
      "The candidates' time zone, taken from the role's location (IANA name, e.g. America/Los_Angeles).",
    ),
  send_hours: SendHoursPreset.optional().describe(
    "Only when the recruiter asks for other hours: any_time or weekdays_9_to_5. Without it emails go out Monday to Friday, 8:00 to 20:00 in timezone.",
  ),
};
const CreateCampaignInput = z.strictObject({
  name: z.string().min(1).max(200),
  ...CampaignSetup,
});
const ReadRoleDraftInput = z.strictObject({
  role_id: z.string().min(1).max(100),
  campaign_id: Uuid.optional(),
});
const Lead = z.strictObject({
  email: Email,
  first_name: z.string().max(200).optional(),
  last_name: z.string().max(200).optional(),
  company_name: z.string().max(200).optional(),
});
const AddLeadsInput = z.strictObject({
  campaign_id: Uuid,
  // The mail service's own limit per add (POST /api/v2/leads/add: up to 1000 leads).
  leads: z.array(Lead).min(1).max(1000),
  skip_if_in_workspace: z.boolean().default(false),
});
const ListLeadsInput = z.strictObject({
  campaign_id: Uuid.optional(),
  email: Email.optional().describe("Exact lead email; returns the lead id(s) for it."),
  limit: z.number().int().min(1).max(100).default(50),
  starting_after: z.string().max(1600).optional(),
});
const UpdateLeadInterestInput = z.strictObject({
  lead_email: Email,
  campaign_id: Uuid.optional(),
  interest_value: z
    .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
    .or(z.union([z.literal(-1), z.literal(-2), z.literal(-3), z.literal(-4)]))
    .nullable()
    .describe(
      "1 Interested, 2 Meeting booked, 3 Meeting completed, 4 Won, 0 Out of office, -1 Not interested, -2 Wrong person, -3 Lost, -4 No show, null resets to Lead.",
    ),
});
const CampaignIdInput = z.strictObject({ campaign_id: Uuid });
export const RoleId = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe("Recruiting role id; omit inside a role conversation (its linked role is used).");
const PauseCampaignInput = z
  .strictObject({
    campaign_id: Uuid.optional().describe(
      "The campaign to pause; with email, the campaign that emailed that person, when known.",
    ),
    scope: z.enum(["role", "account"]).optional().describe("With email, choose role for a pause limited to this role or account for a general do-not-contact request."),
    email: Email.optional().describe(
      "The address whose follow-ups and future sends should stop within the requested scope.",
    ),
    allow_again: z
      .boolean()
      .optional()
      .describe("With email: only when the recruiter says this person may be contacted again."),
    follow_ups_only: z
      .boolean()
      .optional()
      .describe("With email and scope=role: the recruiter stops only the follow-ups; a first email still queued goes out first."),
    role_id: RoleId,
  })
  .refine((input) => input.email ? Boolean(input.scope) : Boolean(input.campaign_id && !input.allow_again && !input.scope && !input.follow_ups_only), {
    message: "Pass campaign_id to pause a campaign, or email with explicit role/account scope to change contact for one person.",
  });
const Recipients = z.array(z.string().trim().min(1).max(254)).min(1).max(1000).optional();
const ActivateCampaignInput = z.strictObject({
  campaign_id: Uuid.optional().describe(
    "Omit inside a role conversation to activate the role's own campaign (created if needed).",
  ),
  recipients: Recipients.describe(
    "Only these people get the email: each one's email or name as added with add_shortlist_leads. Omit to send to everyone in the campaign.",
  ),
  send_at: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      "When the recruiter names a time for these recipients' first email: that time, ISO 8601 with their UTC offset. Give recipients with it. The card shows it, and the approved send goes out then.",
    ),
  send_now: z
    .boolean()
    .optional()
    .describe(
      "Send now instead of waiting for the sending hours: on a role already sending, everyone queued goes now (recipients are ignored) and its card lists who is queued; on a role not sending yet, its first email goes to the recipients at once. Set it whenever the recruiter asks to send without naming a time (such as send it, or go ahead): their send goes now, whatever the day; the sending hours hold only emails nobody timed.",
    ),
  resend: z
    .boolean()
    .optional()
    .describe(
      "Leave out: the send card sets it when it shows people who already got a first email, and confirming that card confirms emailing them again.",
    ),
});
export const SendTestEmailInput = z.strictObject({
  role_id: RoleId,
  to: z
    .array(Email)
    .min(1)
    .max(5)
    .describe("Who gets the test: the address the recruiter asked to get it, never a candidate's."),
  steps: z
    .array(z.number().int().min(1).max(10))
    .min(1)
    .max(10)
    .optional()
    .describe("Which emails to send, in order: 1 is the first email, 2 the first follow-up. Default: every email in drafts, or [1] for the saved emails."),
  drafts: z
    .array(
      z.strictObject({
        subject: z.string().max(500).describe("Empty for a follow-up that goes in the first email's thread."),
        body: z.string().min(1).max(20_000).describe('Plain text: a blank line between paragraphs, "• " to start a bullet.'),
      }),
    )
    .min(1)
    .max(10)
    .optional()
    .describe("Emails not saved on the role yet, tested as written; first item is email 1. Omit to test the role's saved emails. Testing them saves nothing."),
  as_person: Email.optional().describe(
    "Email of a person in this role's sending list: the test reads as they would get it, with their name and details filled in. Omitted, the fields are filled in for the first person in the list with a first name, else for the recruiter.",
  ),
});
const StepNumber = z.number().int().min(2).max(20).optional();
export const ChangeRoleEmailsInput = z.strictObject({
  role_id: RoleId,
  steps: Steps.describe("All of the role's emails as they should be from now on; first item is email 1. Copy every email you are not changing exactly as it is. With recipients and step_number: one step, their own email of that number."),
  recipients: Recipients.describe("Only these people's own email step_number changes (each one's email, full name or 'Full Name <email>'); everyone else keeps the role's."),
  step_number: StepNumber.describe("With recipients: which of the role's emails (2 is the first follow-up) becomes theirs."),
});
const EnsureRoleCampaignInput = z.strictObject({
  role_id: RoleId,
  eaccount: CampaignSetup.eaccount
    .optional()
    .describe("Sending mailbox; omit to use the last-used or first connected sending mailbox."),
  steps: CampaignSetup.steps,
  timezone: CampaignSetup.timezone.removeDefault().optional(),
  send_hours: SendHours.optional().describe(
    "Set sending hours only when requested. Use timing.from/to (24-hour local time) and days (0 Sunday through 6 Saturday) for an exact window, with timezone. To change just a cutoff, read the saved start, days and timezone first.",
  ),
  recipients: Recipients.describe(
    "Save steps (one step: one email each of them gets exactly as written, so it greets with {{firstName}}, never one person's name; or one step per person in the same order: each one's own email) as only these people's own email, each one's email, full name, or 'Full Name <email>' (which also gives {{firstName}} its name); a candidate of this role with a saved email, or an email the recruiter typed for someone not in Results, who is not in the campaign yet is added first. Everyone else keeps the role's email.",
  ),
  step_number: StepNumber.describe(
    "With recipients and one step: save its body as their own email of this number (2 is the first follow-up) instead of their first email. Its subject is theirs too where the role's email of that number has its own subject; where the role's has none, it stays a reply in the first email's thread.",
  ),
});
const AddShortlistLeadsInput = z.strictObject({
  role_id: RoleId,
  candidates: z
    .array(
      z.strictObject({
        candidate_key: z.string().min(1).max(500),
        email: Email.nullable()
          .optional()
          .describe("Verified email from enrichment. Omit when unknown; never guess."),
        first_name: z.string().max(200).optional(),
        last_name: z.string().max(200).optional(),
        company_name: z.string().max(200).optional(),
        email_type: z
          .enum(["work", "personal"])
          .optional()
          .describe("Which kind of address the lookup found; the send card shows it."),
      }),
    )
    .min(1)
    .max(1000),
  also_contacted_by_other_roles: z
    .array(z.string().min(1).max(500))
    .max(1000)
    .optional()
    .describe(
      "candidate_keys of people another of this account's roles already has in its email, whom the recruiter asked to email for this role too. Leave out otherwise: such people are skipped (alreadyInOtherCampaign). The send card names the role that emailed them before.",
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe("Only report who would be added (wouldAdd) and who would be skipped; nothing changes."),
});

const EmailIdInput = z.strictObject({
  check_sender: z
    .boolean()
    .optional()
    .describe(
      "Read-only check that this exact email can be replied to from its current sending mailbox.",
    ),
  id: Uuid.describe(
    "Provider email id from list_mailbox_emails, search_contact_emails or get_thread_history.",
  ),
});
const ReplyToEmailInput = z.strictObject({
  reply_to_uuid: Uuid.describe(
    "Provider id of the latest email in this person's thread: the one they sent, or, when they have not answered, the last one this mailbox sent them. Read search_contact_emails or get_thread_history for it. The reply goes to that person in the same thread.",
  ),
  eaccount: Email.optional().describe(
    "Your connected mailbox that sends the reply; omit to use the mailbox that holds the original email.",
  ),
  subject: z
    .string()
    .min(1)
    .max(500)
    .refine(literalEmailReady, LITERAL_EMAIL_NOTE)
    .optional()
    .describe('Omit for "Re: <original subject>".'),
  cc_address_email_list: z
    .string()
    .max(10_000)
    .refine((value) => !/[\r\n\0]/.test(value))
    .optional(),
  body: z.strictObject({
    text: z.string().min(1).max(20_000).refine(literalEmailReady, LITERAL_EMAIL_NOTE),
    html: z.string().min(1).max(50_000).refine(literalEmailReady, LITERAL_EMAIL_NOTE).optional(),
  }),
});

const tool = (name: string, schema: z.ZodType, readOnly: boolean, description: string) => ({
  name,
  toolName: `native_instantly_${name}`,
  inputSchema: z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>,
  readOnly,
  description,
});
export const nativeInstantlyWrites = [
  tool(
    "ensure_sender",
    EnsureSenderInput,
    false,
    "Reads this account's confirmed sending identity and how it sends (senders, selfSetup, missingSender, sendsFrom); propose adds the next address from the product's pool of ready mailboxes while the account's plan allows (state added, no card), otherwise proposes an available address on an existing product sending domain without purchasing; or confirms the proposal, which shows the native Create address / Change the address approval, and only that approval's allow receipt authorizes a paid order. select changes the default owned sender on its own native approval. The account's plan sets mailboxLimit. Never buys a domain, guesses a warmup completion date, activates campaigns, or approves sending.",
  ),
  tool(
    "get_role_draft",
    ReadRoleDraftInput,
    true,
    "Reads the exact role-bound campaign and connected sending mailboxes; never sends.",
  ),
  tool(
    "create_campaign",
    CreateCampaignInput,
    false,
    "Creates a draft (not sending) campaign from one of your connected mailboxes with stop-on-reply on; its steps are the emails. add_leads adds people to it and activate_campaign shows the one card that sends to them.",
  ),
  tool(
    "add_leads",
    AddLeadsInput,
    false,
    "Adds leads to a draft or paused campaign (refused while it is active, since that would send). Returns created lead ids.",
  ),
  tool(
    "list_leads",
    ListLeadsInput,
    true,
    "Lists leads of a campaign and/or one exact email, with lead id, status and interest.",
  ),
  tool(
    "get_campaign_analytics",
    CampaignIdInput,
    true,
    "Reads sent, opened and replied counts for one exact campaign. These totals lag behind sending; for who has been emailed and who is still queued, read get_campaign.",
  ),
  tool(
    "get_campaign",
    CampaignIdInput,
    true,
    "Reads one campaign's name, status (0 draft, 1 active, 2 paused, 3 completed), stop_on_reply, send hours, the sending mailbox and the first-email status of each recipient. unconfirmed lists approved recipients whose delivery the provider cannot verify. A new send requires its own approval.",
  ),
  tool(
    "update_lead_interest",
    UpdateLeadInterestInput,
    false,
    "Sets a lead's interest status (provider runs it as a background job).",
  ),
  tool(
    "activate_campaign",
    ActivateCampaignInput,
    false,
    "This campaign cannot carry file attachments. If the requested email requires a PDF, leave it unsent and report the missing attachment capability. Sends the campaign's first email by activating it (also resumes a paused one), after its confirmation card; the campaign needs its email saved first (ensure_role_campaign steps). With recipients, only those people are emailed and the card lists only them; people staged with add_shortlist_leads on a campaign already sending are emailed this way. Without recipients it sends to everyone in the campaign. send_now sends people who are queued (for later sending hours, or behind the gap between emails) as soon as the mail service picks them up (usually a few minutes, at most about 15), one a minute; its card lists who is queued.",
  ),
  tool(
    "pause_campaign",
    PauseCampaignInput,
    false,
    "Pauses a campaign; stops further sends. With email and scope=role, stop that person only for the current role, including queued follow-ups. Use scope=account for account-wide opt-out. Report the returned outcome before claiming they are paused. allow_again lifts that stop.",
  ),
  tool(
    "get_email",
    EmailIdInput,
    true,
    "Reads one email (subject, sender, recipients, mailbox, thread, body) by its provider id.",
  ),
  tool(
    "reply_to_email",
    ReplyToEmailInput,
    false,
    "This mailbox reply cannot carry file attachments. If a PDF is required, leave the reply unsent and report this constraint. Sends a message in one person's existing email thread from your connected mailbox: an answer to their email, or a follow-up to someone already emailed who has not answered. This is the only way to write again to someone already emailed; it shows the native confirmation card and nothing is sent until the human confirms. Every new request to reply gets its own call and card, whatever happened to earlier cards for that email (sent, discarded or still open): never skip the call because of them.",
  ),
  tool(
    "send_test_email",
    SendTestEmailInput,
    false,
    "Sends the role's saved emails, or the drafts given, as a test (subject starts with [Test]) from the role's sending mailbox to the addresses given, at once, after its confirmation card. Nobody in the role is emailed, and the role's emails, people and sending do not change.",
  ),
  tool(
    "email_interview_guests",
    InterviewGuestEmailInput,
    false,
    "Sends one email from the role's sending mailbox to guests already on this role's booked interview (interviewers, not the candidate), on its own: they are not added to the role's emails or sequence. Shows its confirmation card first.",
  ),
  tool(
    "change_role_emails",
    ChangeRoleEmailsInput,
    false,
    "Replaces the role's emails once they have started sending, after its confirmation card shows the new emails (before that, ensure_role_campaign steps saves them with no card). Each email goes out in its new form to everyone it has not reached yet; emails already sent stay as they were.",
  ),
  tool(
    "ensure_role_campaign",
    EnsureRoleCampaignInput,
    false,
    "Returns the role's emails at the mail service, setting them up (nothing sent, a person's emails stop when they reply, default mailbox) only if none exist. Idempotent; needs no arguments inside a role conversation. Pass steps, with timezone (the candidates' time zone), to save the role's emails (with no sending mailbox yet, steps are still saved for the role, no connection needed): before anything is sent the new emails replace the old, once paused only the first; emails written outside this product are kept and come back as currentEmail. Saved emails are shown in the role's chat as saved (shownInChat). Without steps it returns the saved emails as text (emails). hasEmail says whether the role has an email to send. New campaigns send on confirmation. Ordinary confirmation keeps the saved schedule. Set send_hours and timezone for the hours the recruiter requests; exact windows take timing and days. Pass recipients with one step to save an email written for those people as their own first email, which is their unsent email draft (a note on their profile is not one): activate_campaign with them as recipients then sends exactly it. Also returns candidate_key -> lead id mappings.",
  ),
  tool(
    "add_shortlist_leads",
    AddShortlistLeadsInput,
    false,
    "Adds the role's candidates the recruiter asked to contact to its campaign as leads (ensuring the campaign first); no shortlist is needed. Pass each person's email, email_type, first_name and company_name; a person passed without an email gets the best one an earlier contact lookup saved (an address with a lookup notice is still used; the send card shows the notice). Skips people with no email, on hold or passed for the role, stopped for good (pause_campaign with their email and account scope), already in the campaign, already in another campaign of this account (alreadyInOtherCampaign, so no one gets the same outreach twice, unless the recruiter asked to email them for this role too: also_contacted_by_other_roles), or past the account plan's limit on people contacted (notAddedPlanLimit, with peopleContactedLimit); records candidate_key -> lead id. When the campaign is already sending, the people are kept ready instead and are emailed only through activate_campaign with them as recipients.",
  ),
];
const TOOL_NAMES = new Set(nativeInstantlyWrites.map((entry) => entry.toolName));
/**
 * Writes the Sequence page runs by route that agents are not offered: an agent has one route per
 * capability (ensure_role_campaign, add_shortlist_leads, activate_campaign), and a branch play
 * that used these instead left the role with no record of whom it emailed.
 */
export const SERVICE_ONLY_INSTANTLY_WRITES = new Set(
  [
    "get_role_draft",
    "create_campaign",
    "add_leads",
  ].map((name) => `native_instantly_${name}`),
);
export const isNativeInstantlyWrite = (toolName: string) => TOOL_NAMES.has(toolName);

export type InstantlyRest = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<Record<string, unknown>>;

export class InstantlyRestError extends Error {
  constructor(
    readonly status: number,
    message = `HTTP ${status}`,
  ) {
    super(message);
  }
}

/** "HTTP 400: <the provider's whole answer>", so the agent can act on what came back. */
function providerError(status: number, text: string) {
  const answer = providerAnswer(text.replace(/\s+/g, " "));
  return answer ? `HTTP ${status}: ${answer}` : `HTTP ${status}`;
}

// The provider accepts only its own zone list; these common zones map to a listed zone with the
// same offsets and daylight-saving rules.
const PROVIDER_ZONE: Record<string, string> = {
  "America/New_York": "America/Detroit",
  "America/Toronto": "America/Detroit",
  "America/Indiana/Indianapolis": "America/Detroit",
  "US/Eastern": "America/Detroit",
  "America/Denver": "America/Boise",
  "US/Mountain": "America/Boise",
  "America/Phoenix": "America/Creston",
  "US/Central": "America/Chicago",
};
export const providerTimezone = (zone: string) => PROVIDER_ZONE[zone] ?? zone;
// The provider lists no Pacific zone that keeps daylight saving (its America/Dawson is fixed
// UTC-7), so Pacific hours are scheduled in Mountain time, always exactly one hour ahead.
const PACIFIC_WEEKDAYS = "Weekdays (Pacific)";
const PACIFIC_ANY_TIME = "Any time (Pacific)";
const PACIFIC_CUSTOM = "Custom (Pacific)";
const PACIFIC = new Set([
  "America/Los_Angeles",
  "America/Vancouver",
  "America/Tijuana",
  "US/Pacific",
]);

/**
 * A rate-limited read (HTTP 429) is read again, as pi-ai retries a provider's 429: it waits as
 * `Retry-After` says (RFC 9110 §10.2.3, seconds or a date), else 1 s doubling, at most three
 * times within 30 s. A write is never repeated. Past that bound the read fails as rate-limited.
 */
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BUDGET_MS = 30_000;
function retryAfterMs(header: string | null, attempt: number, now = Date.now()): number {
  const seconds = header?.trim() ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = header ? Date.parse(header) : Number.NaN;
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return 1000 * 2 ** attempt;
}

export function instantlyRest(
  fetch: (url: URL, init: RequestInit) => Promise<Response>,
  key: string,
  signal: AbortSignal,
): InstantlyRest {
  const stageChecks = async (path: string, body: unknown) => {
    const campaign = /^\/campaigns\/([^/]+)\/activate$/.exec(path);
    if (campaign) {
      const settings = await dispatch("GET", `/campaigns/${campaign[1]}`);
      if (settings.id !== campaign[1])
        throw new Error(
          `Cannot verify the sending settings. Its answer: ${providerAnswer(settings)}`,
        );
      checkDeliveryCopies(settings);
      await readCampaignPeople(async paging => {
        const page = await dispatch("POST", "/leads/list", { campaign: campaign[1], ...paging });
        if (!Array.isArray(page.items))
          throw new Error(`Cannot verify the recipients. Its answer: ${providerAnswer(page)}`);
        requireInternalRecipients(page.items.map(row => row?.email));
        return page;
      });
    } else if (path === "/leads/add") {
      const payload = body as { campaign_id?: string; leads?: { email?: unknown }[] };
      const leads = payload?.leads;
      if (!Array.isArray(leads))
        throw new Error("Cannot verify the recipients: the request lists no leads.");
      if (!payload.campaign_id) throw new Error("Cannot verify the sending settings.");
      const settings = await dispatch("GET", `/campaigns/${payload.campaign_id}`);
      if (settings.id !== payload.campaign_id)
        throw new Error(
          `Cannot verify the sending settings. Its answer: ${providerAnswer(settings)}`,
        );
      checkDeliveryCopies(settings);
      // People added to a draft or paused campaign are not emailed until it is activated, and
      // activation checks every recipient above: the send card can name anyone, the send cannot.
      if (!ENROLLABLE.has(Number(settings.status)))
        requireInternalRecipients(leads.map(row => row?.email));
    } else if (path === "/dfy-email-account-orders") {
      // The shared stage shares production's workspace and its card: it only asks for quotes.
      if ((body as { simulation?: unknown } | undefined)?.simulation !== true)
        throw new Error("Shared staging can only simulate mailbox orders.");
    } else if (path === "/emails/forward") {
      const payload = body as { to_address_email_list?: unknown };
      checkDeliveryCopies(payload as Record<string, unknown>);
      if (typeof payload.to_address_email_list !== "string")
        throw new Error("Cannot verify forward recipients.");
      requireInternalRecipients(payload.to_address_email_list.split(",").map((value) => value.trim()));
    } else if (path === "/emails/reply") {
      const payload = body as { reply_to_uuid: string; cc_address_email_list?: string };
      const original = await readEmail(dispatch, payload.reply_to_uuid);
      checkDeliveryCopies(payload);
      requireInternalRecipients([original.from_address_email]);
      if (original.reply_to) requireInternalRecipients([original.reply_to]);
    }
  };
  const dispatch: InstantlyRest = async (method, path, body) => {
    // The shared-stage checks run before the request leaves: a failure there sent nothing.
    if (stageDeliveryRestricted() && method === "POST") await stageChecks(path, body).catch((error: unknown) => {
      throw error instanceof RefusedBeforeSending ? error : new RefusedBeforeSending(error);
    });
    const deadline = Date.now() + RATE_LIMIT_BUDGET_MS;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const response = await fetch(new URL(`${API}${path}`), {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
      const { text, truncated } = await readBoundedText(response, 1_000_000);
      if (response.status === 429) {
        const wait = retryAfterMs(response.headers.get("retry-after"), attempt);
        if (method === "GET" && attempt < RATE_LIMIT_RETRIES && Date.now() + wait <= deadline) {
          getLogger().warn("instantly.rate_limited", { attempt: attempt + 1, retryMs: wait });
          await abortableDelay(wait, signal);
          continue;
        }
        const tries = attempt + 1;
        throw new InstantlyRestError(
          429,
          `${providerError(429, text)} (the email service is rate-limited; ${tries} ${tries === 1 ? "try" : "tries"})`,
        );
      }
      return parseRestResponse(response, text, truncated);
    }
  };
  return dispatch;
}

function parseRestResponse(response: Response, text: string, truncated: boolean) {
  if (!response.ok)
    throw new InstantlyRestError(response.status, providerError(response.status, text));
  if (truncated)
    throw new Error("The email service's answer was longer than 1 MB and was not read.");
  // Whatever the service answered reaches the caller: a bare list is read as a page of items (a
  // few reads such as daily analytics answer so), and any other answer is kept as it came.
  let value: unknown = {};
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    return { answer: text };
  }
  if (Array.isArray(value)) return { items: value };
  if (!value || typeof value !== "object") return { answer: value };
  return value as Record<string, unknown>;
}

// Instantly campaign status: 0 draft, 1 active, 2 paused, 3 completed. Enrolling into an active
// campaign starts sending, so leads only go into draft/paused ones; activation is the card.
const ENROLLABLE = new Set([0, 2]);
const ACTIVE = 1;
const DRAFT = 0;
const COMPLETED = 3;
const PAUSED = 2;
/** Lead.status values after which the provider emails a lead no more (lead/get-lead doc). */
const LEAD_DONE = new Set([3, -1, -2, -3]);
async function requireEnrollable(rest: InstantlyRest, campaignId: string) {
  const { status } = await rest("GET", `/campaigns/${campaignId}`);
  await reopenFinished(rest, campaignId, status);
}
/**
 * A campaign that finished sending is not sending, so it takes new people once paused (which
 * emails nobody); everyone it already emailed has no step left. Others must be draft or paused.
 */
async function reopenFinished(rest: InstantlyRest, campaignId: string, status: unknown) {
  if (status === COMPLETED) await rest("POST", `/campaigns/${campaignId}/pause`);
  else enrollable(status);
}
function enrollable(status: unknown) {
  if (!ENROLLABLE.has(status as number))
    throw new Error(
      `Campaign status ${String(status)} is not draft or paused, so no leads were added.`,
    );
}

export async function requireOwnMailbox(
  rest: InstantlyRest,
  eaccount: string,
  allowPendingSender = false,
) {
  try {
    await rest("GET", `/accounts/${encodeURIComponent(eaccount)}`);
    return true;
  } catch (error) {
    if (allowPendingSender && error instanceof InstantlyRestError && error.status === 404)
      return false;
    if (error instanceof InstantlyRestError && error.status === 404)
      throw new Error(`${eaccount} is not one of your connected sending mailboxes`);
    if (error instanceof IsolationError)
      throw new Error(
        `${eaccount} is not one of this account's sending mailboxes, so nothing was saved or sent. Without eaccount the role's own sending mailbox is used.`,
      );
    throw error;
  }
}

/**
 * The provider stores a body containing "&" as blank, even an encoded entity, and drops text that
 * is not inside a paragraph, so every body is sent as plain-text paragraphs: HTML is read as text
 * (a list becomes bullet lines) and "&" and the characters that would need an entity become their
 * full-width forms.
 */
export function bodyHtml(body: string) {
  const text = /<[a-z][^>]*>/i.test(body)
    ? htmlToPlainText(
        body
          .replace(/<\/?[ou]l\b[^>]*>/gi, "<br /><br />")
          .replace(/<li\b[^>]*>/gi, "<br />• ")
          .replace(/<\/li>/gi, ""),
      )
    : body;
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/&/g, "＆")
    .replace(/</g, "＜")
    .replace(/>/g, "＞")
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br />")}</p>`)
    .join("");
}

function sequences(steps: z.output<typeof Step>[]) {
  const delays = providerDelays(steps.map((step) => step.delay_days));
  return [
    {
      steps: steps.map((step, index) => ({
        type: "email",
        delay: delays[index],
        delay_unit: "days",
        variants: [{ subject: step.subject.replace(/&/g, "＆"), body: bodyHtml(step.body) }],
      })),
    },
  ];
}
function stepCount(campaign: Record<string, unknown> | undefined) {
  const list = Array.isArray(campaign?.sequences) ? campaign.sequences : [];
  const steps = (list[0] as { steps?: unknown } | undefined)?.steps;
  return Array.isArray(steps) ? steps.length : 0;
}
/** The first step's first variant, or null when the campaign has no email with visible text yet. */
function firstEmail(campaign: Record<string, unknown> | undefined) {
  const list = Array.isArray(campaign?.sequences) ? campaign.sequences : [];
  const steps = (list[0] as { steps?: unknown } | undefined)?.steps;
  const step = Array.isArray(steps) ? (steps[0] as { variants?: unknown }) : undefined;
  const variant = Array.isArray(step?.variants)
    ? (step.variants[0] as { subject?: unknown; body?: unknown })
    : undefined;
  return typeof variant?.subject === "string" &&
    typeof variant.body === "string" &&
    htmlToPlainText(variant.body).trim() !== ""
    ? { subject: variant.subject, body: variant.body }
    : null;
}

/** A follow-up the campaign sends after the first email: every version of each later step. */
type FollowUp = { after: string; subject: string; body: string };
function followUps(campaign: Record<string, unknown> | undefined): FollowUp[] {
  const list = Array.isArray(campaign?.sequences) ? campaign.sequences : [];
  const steps = (list[0] as { steps?: unknown } | undefined)?.steps;
  const all = (Array.isArray(steps) ? steps : []) as { delay?: unknown; delay_unit?: unknown; variants?: unknown }[];
  const waits = daysBeforeSteps(all);
  return all.slice(1).flatMap((step, index) => {
    const delay = waits[index + 1]!;
    const before = all[index]!;
    const unit = typeof before.delay_unit === "string" ? before.delay_unit : "days";
    const after = `${delay} ${delay === 1 ? unit.replace(/s$/, "") : unit} after the email before`;
    return (Array.isArray(step.variants) ? step.variants : []).flatMap((variant) => {
      const v = variant as { subject?: unknown; body?: unknown };
      return typeof v?.body === "string"
        ? [{ after, subject: typeof v.subject === "string" ? v.subject : "", body: v.body }]
        : [];
    });
  });
}
const hasVariables = (emails: readonly FirstEmail[]) =>
  emails.some((email) => `${email.subject} ${email.body}`.match(VARIABLE));

/**
 * One-person first emails. The role campaign keeps its one sequence, but once a person has their
 * own email its first step reads the lead's custom variables (POST /leads/add and PATCH
 * /leads/{id} `custom_variables`, kept in the lead's `payload`; {{name}} works in a subject and a
 * body). Each lead then holds its own first email, or the role's with its lead variables filled
 * in here, so no variable value relies on another variable. A person's own follow-ups work the same way (campaign-own-follow-ups.ts).
 */
const OWN_SUBJECT = "rk_subject";
const OWN_BODY = "rk_body";
const TEMPLATE_VARIANT = { subject: `{{${OWN_SUBJECT}}}`, body: `<p>{{${OWN_BODY}}}</p>` };
export type FirstEmail = { subject: string; body: string };
/** Also true for get_campaign's read, which labels the variable step for agents. */
export const isTemplated = (campaign: Record<string, unknown> | undefined) => {
  const subject = firstEmail(campaign)?.subject;
  return subject === TEMPLATE_VARIANT.subject || subject === OWN_EMAIL_STEP;
};
/** The body as one paragraph's content: the template keeps the value inside its paragraph. */
export const inlineHtml = (body: string) =>
  bodyHtml(body)
    .replace(/^<p>|<\/p>$/g, "")
    .replaceAll("</p><p>", "<br /><br />");
const emailVariables = (email: FirstEmail) => ({
  [OWN_SUBJECT]: email.subject.replace(/&/g, "＆"),
  [OWN_BODY]: inlineHtml(email.body),
});
const LEAD_VARIABLES: Record<
  string,
  "first_name" | "last_name" | "company_name"
> = {
  firstName: "first_name",
  first_name: "first_name",
  lastName: "last_name",
  last_name: "last_name",
  companyName: "company_name",
  company_name: "company_name",
};
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;
/** Refuses copy already on the campaign whose variables cannot be filled in per person (new copy is checked by Step). */
function requireFillable(email: FirstEmail) {
  const unknown = [...`${email.subject} ${email.body}`.matchAll(VARIABLE)]
    .map((match) => match[1]!)
    .filter((name) => !LEAD_VARIABLES[name]);
  if (unknown.length)
    throw new Error(
      `The role's first email uses {{${unknown[0]}}}; use only {{firstName}}, {{lastName}} and {{companyName}} in it, then save again.`,
    );
}
export const fillFor = (email: FirstEmail, person: Person): FirstEmail => {
  const fill = (value: string) =>
    value.replace(VARIABLE, (_, name: string) => {
      const field = LEAD_VARIABLES[name];
      return (field && text(person[field])) || "";
    });
  return { subject: fill(email.subject), body: fill(email.body) };
};
/** The variables an email uses that this person has no value for. */
export const missingFields = (email: FirstEmail, person: Person) =>
  [...`${email.subject} ${email.body}`.matchAll(VARIABLE)]
    .map((match) => match[1]!)
    .filter((name) => {
      const field = LEAD_VARIABLES[name];
      return !field || !text(person[field]);
    });
export type Copy = Pick<RoleBinding, "roleEmail" | "drafts" | "roleSteps" | "ownSteps"> | null | undefined;
/** The first email a person in a templated campaign gets: their own, else the role's. */
export function emailFor(binding: Copy, person: Person): FirstEmail | undefined {
  const own = binding?.drafts?.[person.email.toLowerCase()];
  if (own) return own;
  return binding?.roleEmail ? fillFor(binding.roleEmail, person) : undefined;
}
/**
 * A lead's own saved email as this product recorded it. The card and the send use it over the
 * mail service's copy, which can lag a save by seconds (gate deb21fb1: the card and the check at
 * approval read different text and three approved cards sent nothing).
 */
const savedVariables = (binding: Copy, person: Person) => {
  const own = binding?.drafts?.[person.email.toLowerCase()];
  return own ? { ...followUpVariables(binding, person), ...emailVariables(own) } : undefined;
};
export const variablesOf = (binding: Copy, person: Person) => {
  const email = emailFor(binding, person);
  const later = followUpVariables(binding, person);
  return email || Object.keys(later).length ? { ...(email && emailVariables(email)), ...later } : undefined;
};
const variablesFor = (binding: Copy, person: Person) => {
  const variables = variablesOf(binding, person);
  return variables ? { custom_variables: variables } : {};
};

function campaignSchedule(hours: SendHours, zone: string) {
  if (typeof hours === "object") {
    const { timing, days } = hours;
    const pacific = PACIFIC.has(zone);
    // The provider's Pacific equivalent is one hour ahead. Refuse a range crossing its
    // midnight rather than moving the cutoff or selecting different sending days.
    if (pacific && timing.to >= "23:00")
      throw new Error(
        "This Pacific window reaches the mail service’s next calendar day; it cannot be saved as one window.",
      );
    const ahead = (value: string) =>
      `${String(Number(value.slice(0, 2)) + 1).padStart(2, "0")}${value.slice(2)}`;
    return {
      schedules: [
        {
          name: pacific ? PACIFIC_CUSTOM : "Custom",
          timing: pacific ? { from: ahead(timing.from), to: ahead(timing.to) } : timing,
          days,
          timezone: pacific ? "America/Boise" : providerTimezone(zone),
        },
      ],
    };
  }
  const anyTime = hours === "any_time";
  const pacific = PACIFIC.has(zone);
  return {
    schedules: [
      {
        name: anyTime
          ? pacific
            ? PACIFIC_ANY_TIME
            : "Any time"
          : pacific
            ? PACIFIC_WEEKDAYS
            : "Weekdays",
        timing: anyTime
          ? { from: "00:00", to: "23:59" }
          : pacific
            ? { from: "10:00", to: "18:00" }
            : { from: "09:00", to: "17:00" },
        // ponytail: "1".."5" assumed Mon-Fri (docs do not define the day index); adjust in UI if off.
        days: { "0": anyTime, "1": true, "2": true, "3": true, "4": true, "5": true, "6": anyTime },
        timezone: pacific ? "America/Boise" : providerTimezone(zone),
      },
    ],
  };
}

type CampaignSettings = Omit<z.output<typeof CreateCampaignInput>, "send_hours"> & {
  send_hours?: SendHours;
};

/** A role's emails go out on the candidates' weekdays unless the recruiter sets hours (2026-12-18). */
const CANDIDATE_WEEKDAYS: SendHours = {
  timing: { from: "08:00", to: "20:00" },
  days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
};

function campaignBody(name: string, setup: CampaignSettings) {
  return {
    name,
    campaign_schedule: campaignSchedule(setup.send_hours ?? CANDIDATE_WEEKDAYS, setup.timezone),
    ...(setup.steps ? { sequences: sequences(setup.steps) } : {}),
    email_list: [setup.eaccount],
    // Instantly has no per-lead stop; the campaign flag is the only native stop on reply.
    stop_on_reply: true,
    // An out-of-office notice is not an answer: the person's follow-ups still go (Instantly's own
    // default; a recruiter's "follow up after two days" keeps applying to them).
    stop_on_auto_reply: false,
  };
}

async function createCampaign(
  rest: InstantlyRest,
  input: CampaignSettings,
  allowPendingSender = false,
) {
  const connected = await requireOwnMailbox(rest, input.eaccount, allowPendingSender);
  return rest("POST", "/campaigns", {
    ...campaignBody(input.name, input),
    email_list: connected ? [input.eaccount] : [],
  });
}

/** The provider can store a body as blank (it drops one containing "&"), so read it back. */
async function requireSavedEmail(rest: InstantlyRest, campaignId: unknown) {
  if (firstEmail(await rest("GET", `/campaigns/${String(campaignId)}`))) return;
  throw new Error(
    "The mail service saved the email with a blank body; rewrite the body in plain words and save the steps again",
  );
}

export type RoleBinding = {
  campaignId: string;
  campaignName: string;
  eaccount: string;
  leads: Record<string, { leadId: string; email: string; emailType?: "work" | "personal" }>;
  /** True only when this product created the campaign; adopted or older bindings never get copy. */
  created?: boolean;
  /** People waiting for a confirmed send that names them: not in the campaign (not emailed) until
   * then. Added while it was sending, or given their own email before any send card. */
  staged?: Record<string, StagedLead>;
  /** The role's first email once its campaign reads lead variables (see TEMPLATE_VARIANT). */
  roleEmail?: FirstEmail;
  /** Each person's own first email, by lowercased address. */
  drafts?: Record<string, FirstEmail>;
  /** The role's text of each follow-up that reads lead variables, by position (campaign-own-follow-ups.ts). */
  roleSteps?: Record<string, FirstEmail>;
  /** Each person's own follow-ups, by lowercased address, then position. */
  ownSteps?: Record<string, Record<string, FirstEmail>>;
  /** Hours the recruiter asked for; without them a confirmed send goes out at once. */
  sendHours?: SendHours;
  /** Addresses a send-now opened the schedule for (send-now-hours.ts). */
  sentNow?: string[];
  /** Hours saved while those still waited: applied once they have gone out. */
  heldHours?: HeldHours<SendHours>;
  /** Addresses whose follow-ups stop once their first email has gone out (stopAfterFirstEmail). */
  stopAfterFirst?: string[];
};
type StagedLead = {
  email: string;
  first_name?: string;
  last_name?: string;
  company_name?: string;
  emailType?: "work" | "personal";
};
const bindingKey = roleCampaignKey;
/**
 * A role's imported campaign: another tool's sequence that keeps emailing and answering the people
 * it already holds. The role reads and can reply in it, but adds new people to its own campaign.
 */
export const historyKey = roleHistoryKey;

/** The recruiting role linked to this run's conversation, if any. */
async function activeRoleId(prisma: PrismaClient, context: AdapterContext) {
  if (!context.runId) return null;
  const run = await prisma.run.findFirst({
    where: { id: context.runId, spaceId: context.spaceId, userId: context.userId },
    select: { thread: { select: { activeRecruitingRoleId: true } } },
  });
  return run?.thread.activeRecruitingRoleId ?? null;
}

async function requireRole(prisma: PrismaClient, context: AdapterContext, roleId?: string) {
  const id = roleId ?? (await activeRoleId(prisma, context));
  if (!id) throw new Error("This conversation has no linked recruiting role.");
  const role = await prisma.recruitingRole.findFirst({
    where: { id, spaceId: context.spaceId, userId: context.userId },
    select: { id: true, title: true },
  });
  if (!role) throw new IsolationError("Recruiting role not found");
  return role;
}

/** The mailbox this space last bound a role campaign to on this Instantly connection. */
export async function lastUsedMailbox(
  prisma: Pick<PrismaClient, "recruitingRoleCampaign">,
  spaceId: string,
  serverId: string,
  userId: string,
) {
  const row = await prisma.recruitingRoleCampaign.findFirst({
    where: { spaceId, userId, mcpServerId: serverId },
    orderBy: { updatedAt: "desc" },
    select: { eaccount: true },
  });
  return row?.eaccount ?? null;
}

const NO_MAILBOX =
  "No sending mailbox is set up for this account yet: the product's pool had no address left for it.";
class NoMailboxError extends Error {
  constructor(message = NO_MAILBOX) {
    super(message);
  }
}
/** Default sender: the last-used mailbox if still connected, else the first connected one. */
async function defaultMailbox(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
) {
  const confirmed = await defaultSendingMailbox(prisma, context);
  if (confirmed) return confirmed;
  const accounts = await rest("GET", "/accounts?limit=100");
  const emails = (Array.isArray(accounts.items) ? (accounts.items as { email?: unknown }[]) : [])
    .map((item) => item.email)
    .filter((email): email is string => typeof email === "string");
  const last = await lastUsedMailbox(prisma, context.spaceId, serverId, context.userId);
  const picked = emails.find((email) => last && sameAddress(email, last)) ?? emails[0];
  // The route this account does have goes with the refusal (one-off-email 11-29: the bare refusal
  // sent the recruiter to look for a mailbox setting instead of connecting their Gmail).
  if (!picked)
    throw new NoMailboxError(
      (await ownMailboxSendingAllowed(prisma, context)) ? noSelfSetup(true) : NO_MAILBOX,
    );
  return picked;
}
const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const INSTANTLY_CAMPAIGN_STATUS: Record<number, string> = {
  0: "Draft",
  1: "Active",
  2: "Paused",
  3: "Completed",
};
export type InstantlyActivationDisplay = {
  /** The live campaign or the complete recipient list could not be read. */
  sourceUnavailable?: true;
  senderState?: { state: string; warmup: string; readyAt: null };
  campaignName: string | null;
  status: string | null;
  mailbox: string | null;
  recipients: {
    name: string | null;
    email: string;
    emailType?: "work" | "personal";
    /** The first email exactly as this person gets it, when it is not the one shown for all. */
    firstEmail?: FirstEmail;
    /** The follow-ups exactly as this person gets them, when they are not the ones shown for all. */
    followUps?: FollowUp[];
    /** When this account already sent them a first email from another campaign. */
    alreadyEmailedAt?: string;
    /** The name of another role's email that is sending or has sent them a first email. */
    alreadyEmailedFrom?: string;
    /** Why the contact lookup's address may be wrong to send to (shown, never withheld). */
    addressNotice?: EmailNotice;
  }[];
  /** null when the leads could not be read; the list itself is capped at 100. */
  recipientCount: number | null;
  stopOnReply: boolean | null;
  schedule: string | null;
  /**
   * The first email everyone shown gets; null when the campaign has none, omitted when it could
   * not be read or each person gets their own (then each recipient carries it).
   */
  firstEmail?: { subject: string; body: string } | null;
  /** The follow-ups everyone shown gets, in order; omitted when each person carries their own. */
  followUps?: FollowUp[];
  /** Why this send cannot be shown as exact recipients; no card is shown. */
  refusal?: string;
  /** People a paused campaign never emailed who this send takes out of it, unemailed. */
  takenOut?: string[];
};
export const EMPTY_ACTIVATION_DISPLAY: InstantlyActivationDisplay = {
  campaignName: null,
  status: null,
  mailbox: null,
  recipients: [],
  recipientCount: null,
  stopOnReply: null,
  schedule: null,
};
function providerWindows(campaign: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const windows = (campaign?.campaign_schedule as { schedules?: unknown } | undefined)?.schedules;
  return Array.isArray(windows)
    ? windows.filter((window) => window && typeof window === "object")
    : [];
}

function describeSchedule(campaign: Record<string, unknown> | undefined) {
  return providerWindows(campaign).map(describeWindow).filter(Boolean).join(" / ") || null;
}

function describeWindow(first: Record<string, unknown>) {
  const timing = first.timing as { from?: unknown; to?: unknown } | undefined;
  if (
    (first.name === PACIFIC_WEEKDAYS || first.name === PACIFIC_CUSTOM) &&
    typeof timing?.from === "string" &&
    typeof timing.to === "string"
  ) {
    const local = (value: string) =>
      `${String((Number(value.slice(0, 2)) + 23) % 24).padStart(2, "0")}${value.slice(2)}`;
    const days = first.days as Record<string, boolean> | undefined;
    const selected = WEEKDAYS.filter((_, index) => days?.[String(index)]);
    return `${selected.join(",") === "Mon,Tue,Wed,Thu,Fri" ? "Weekdays" : selected.join(", ")} ${local(timing.from)}-${local(timing.to)} Pacific time`;
  }
  return (
    [
      typeof first.name === "string" ? first.name : null,
      typeof timing?.from === "string" && typeof timing.to === "string"
        ? `${timing.from}-${timing.to}`
        : null,
      typeof first.timezone === "string" ? first.timezone : null,
    ]
      .filter(Boolean)
      .join(" ") || null
  );
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const clockMinutes = (value: unknown) => {
  const hit = typeof value === "string" ? /^(\d{1,2}):(\d{2})$/.exec(value) : null;
  return hit ? Number(hit[1]) * 60 + Number(hit[2]) : null;
};
/** Weekday (0 = Sunday) and minutes past midnight of `at` on the wall clock of `zone`. */
function wallClock(at: Date, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return {
    day: WEEKDAYS.indexOf(String(parts.weekday)),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

type SendWindow = { now: true } | { now: false; at: string; local: string };
/** The first time any of the campaign's provider windows allows a queued email. */
export function nextSendWindow(
  campaign: Record<string, unknown> | undefined,
  now = new Date(),
): SendWindow | null {
  let next: Extract<SendWindow, { now: false }> | null = null;
  for (const window of providerWindows(campaign)) {
    const opening = nextOpening(window, now);
    if (opening?.now) return opening;
    if (opening && (!next || opening.at < next.at)) next = opening;
  }
  return next;
}

function nextOpening(first: Record<string, unknown>, now: Date): SendWindow | null {
  const zone = typeof first?.timezone === "string" ? first.timezone : null;
  const timing = first?.timing as { from?: unknown; to?: unknown } | undefined;
  const from = clockMinutes(timing?.from);
  const to = clockMinutes(timing?.to);
  const days = first?.days as Record<string, unknown> | undefined;
  if (!zone || from === null || to === null || !days) return null;
  let clock: ReturnType<typeof wallClock>;
  try {
    clock = wallClock(now, zone);
  } catch {
    return null;
  }
  const open = (day: number) => days[String(day)] === true;
  if (open(clock.day) && clock.minutes >= from && clock.minutes < to) return { now: true };
  for (let ahead = 0; ahead <= 7; ahead++) {
    // The window's start on that day, corrected once for a daylight-saving change in between.
    let start = new Date(now.getTime() + ((from - clock.minutes) * 60 + ahead * 86_400) * 1000);
    const drift = wallClock(start, zone).minutes - from;
    if (drift) start = new Date(start.getTime() - drift * 60_000);
    start = new Date(Math.floor(start.getTime() / 60_000) * 60_000);
    const day = wallClock(start, zone).day;
    if (start > now && open(day)) {
      // Pacific hours are stored one hour ahead in Mountain time (see PACIFIC_WEEKDAYS).
      const pacific = first?.name === PACIFIC_WEEKDAYS || first?.name === PACIFIC_CUSTOM;
      const shownFrom = pacific ? from - 60 : from;
      const time = `${String(Math.floor(shownFrom / 60)).padStart(2, "0")}:${String(shownFrom % 60).padStart(2, "0")}`;
      // The date as well as the weekday: "Sun" alone left a recruiter unsure it meant tomorrow.
      const date = start.toLocaleDateString("en-US", { timeZone: zone, month: "short", day: "numeric" });
      return {
        now: false,
        at: start.toISOString(),
        local: `${WEEKDAYS[day]} ${date} ${time} ${pacific ? "Pacific time" : zone}`,
      };
    }
  }
  return null;
}
/** The card and dispatch both follow the saved schedule unless the recruiter chose Send now. */
function sendTime(campaign: Record<string, unknown> | undefined, sendNow = false) {
  if (!campaign) return null;
  const today = campaign.sendingToday as SendingToday | undefined;
  if (today && !today.left)
    return `After the mailbox's daily limit resets at 00:00 UTC (${today.sent} of ${today.limit} sent today)`;
  const window = nextSendWindow(campaign);
  if (sendNow) return window && !window.now ? `Now, instead of ${window.local}` : "Now";
  if (!window) return describeSchedule(campaign);
  return window.now ? "Now" : `${window.local} (${describeSchedule(campaign)})`;
}
/**
 * When `count` people queued now in a sending campaign have all been emailed: one mailbox sends
 * one email every `email_gap` minutes (the provider's default is 10), so a confirmed send is
 * queued, not sent, and the recruiter is told until when.
 */
/** Minutes between two emails from one mailbox; the provider's default is 10. */
const emailGap = (campaign: Record<string, unknown> | undefined) =>
  Number(campaign?.email_gap) > 0 ? Number(campaign?.email_gap) : 10;
/** The shortest gap the provider takes: what a send-now sets so queued people go out at once. */
const FASTEST_GAP = 1;
/** A send to at most this many people goes out at the fastest gap from the start. */
const FEW_RECIPIENTS = 10;
/**
 * Minutes the provider can take to start emailing a campaign it just activated or whose hours
 * just opened: the provider documents 10–15 minutes, and a healthy mailbox started in about two
 * (staging 11-21). Longer waits were a mailbox it did not count, which its sending status names.
 */
const PICKUP_MINUTES = 15;

export function queuePace(
  campaign: Record<string, unknown> | undefined,
  count: number,
  /** When the first of these people was queued; the estimate counts from it, so it holds still. */
  since?: Date,
  now = new Date(),
): string {
  const gap = emailGap(campaign);
  const schedules = (campaign?.campaign_schedule as { schedules?: unknown } | undefined)?.schedules;
  const first = Array.isArray(schedules) ? (schedules[0] as Record<string, unknown>) : undefined;
  // Pacific schedules are stored in Mountain time (see PACIFIC_WEEKDAYS); show both by name.
  const pacific =
    first?.name === PACIFIC_WEEKDAYS ||
    first?.name === PACIFIC_ANY_TIME ||
    first?.name === PACIFIC_CUSTOM;
  const zone = pacific
    ? "America/Los_Angeles"
    : typeof first?.timezone === "string"
      ? first.timezone
      : "America/Chicago";
  const shown = pacific
    ? "Pacific time"
    : ({ "America/Boise": "Mountain time", "America/Chicago": "Central time (Chicago)" }[zone] ??
      zone);
  const start = since && since.getTime() <= now.getTime() ? since : now;
  const spread = (Math.max(count, 1) - 1) * gap * 60_000;
  const done = new Date(start.getTime() + PICKUP_MINUTES * 60_000 + spread);
  const overdue = done.getTime() < now.getTime();
  const at = (date: Date) => {
    const { minutes } = wallClock(date, zone);
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  };
  // A bare clock time gets a day guessed for it; the date keeps it on the right one.
  const on = (date: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(date);
  let time: string;
  let queuedAt: string;
  try {
    const today = campaign?.sendingToday as SendingToday | undefined;
    if (today && today.left < count) {
      const reset = new Date(today.resetsAt);
      const hours = Math.max(1, Math.round((reset.getTime() - now.getTime()) / 3_600_000));
      return `held by the sending mailbox's daily limit, not failed: it has sent ${today.sent} of its ${today.limit} emails for today${today.left ? `, so ${today.left} of these go out today and the other ${count - today.left}` : ", so these"} go out after the limit resets at 00:00 UTC (about ${hours} hours from now; ${at(reset)} ${shown} on ${on(reset)}); sending now or changing the hours cannot get them out sooner today`;
    }
    const end = overdue ? new Date(now.getTime() + spread) : done;
    // UTC and the time left beside it: agents read the conversation's clock in UTC, so a bare
    // local time still ahead was taken as one already passed.
    const left = Math.max(1, Math.round((end.getTime() - now.getTime()) / 60_000));
    // Minutes from now only: the schedule's zone is the role's, not the recruiter's, so a clock
    // time there alone (05:23 in Seattle) read as "not tonight" and the send was paused, and
    // agents converted it wrongly (gate b2005684: 01:10 UTC told as 17:10 Seattle the next day).
    // No clock at all: agents added minutes to one ("06:62 UTC") or moved it into another zone
    // (send-at-night 11-21), so the end stays fixed and only the minutes left are given.
    time = `about ${left} minutes from now`;
    queuedAt = at(start);
  } catch {
    return `not sent yet and not held for a later time: it goes out by itself; the first email can take up to ${PICKUP_MINUTES} minutes to leave, then about one every ${gap} minutes from the mailbox`;
  }
  if (overdue)
    return `handed to the mail service since ${queuedAt} ${shown}, longer than its usual ${PICKUP_MINUTES} minutes; nothing failed, it is still sending about one every ${gap} minutes, so ${count > 1 ? `all ${count} should be` : "it should be"} out by about ${time}`;
  return `not sent yet and not held for a later time: it goes out by itself; the first email usually leaves within a few minutes and at most ${PICKUP_MINUTES}, because the mail service starts each new send on its own schedule, so asking again does not make that first one sooner; then about one every ${gap} minutes from the mailbox, so ${count > 1 ? `all ${count} should be` : "it should be"} out within ${time} at the latest`;
}
/** One role's campaign record is changed by one call at a time: saves, adds and sends. */
const roleLock = (context: AdapterContext, serverId: string, roleId: string) => [
  "instantly-role-campaign",
  context.spaceId,
  serverId,
  roleId,
];
/** Role-campaign binding for a role, read without a run (approval cards, API). */
/** What one connection owns on the shared mail account: its roles' campaigns and senders. */
export type OwnedInstantly = {
  campaigns: ReadonlySet<string>;
  mailboxes: ReadonlySet<string>;
  /** Reads the campaigns again: a call running beside this one may have bound a new one since. */
  campaignsNow?: () => Promise<Iterable<string>>;
  /** Reads the senders again: a send that ran short of room today may have taken pool addresses. */
  mailboxesNow?: () => Promise<Iterable<string>>;
  enableReplyPush?: (campaignId: string) => Promise<void>;
};

const mailboxKey = (email: string) => email.trim().toLowerCase();

/**
 * This connection's bound campaigns and explicitly confirmed account senders.
 * A campaign's existing mailbox authorizes its own reply thread only, not general sender access.
 */
export async function ownedInstantly(
  prisma: Pick<PrismaClient, "$queryRaw" | "recruitingRoleCampaign" | "recruitingSendingMailbox">,
  spaceId: string,
  serverId: string,
  userId: string,
): Promise<{ campaigns: string[]; mailboxes: string[] }> {
  const owned = { spaceId, userId, mcpServerId: serverId };
  const bound = await prisma.recruitingRoleCampaign.findMany({
    where: owned,
    select: { campaignId: true },
  });
  const senders = await prisma.recruitingSendingMailbox.findMany({
    where: owned,
    select: { email: true },
  });
  // Role-less one-offs kept their original, connection-prefixed receipt keys. Limit the
  // legacy lookup to those keys and retain the owning run check for shared connections.
  const receipts = await prisma.$queryRaw<{ result: unknown }[]>`
    SELECT e.result
    FROM runs r
    CROSS JOIN LATERAL (
      SELECT e.result
      FROM external_effects e
      WHERE e."runId" = r.id AND e."spaceId" = ${spaceId}
        AND e.status = 'completed'
        AND e.kind = 'instantly_role_campaign'
        AND starts_with(e."idempotencyKey", ${`instantly-direct-campaign:${serverId}:`})
        AND e.request->>'serverId' = ${serverId}
      OFFSET 0
    ) e
    WHERE r."spaceId" = ${spaceId} AND r."userId" = ${userId}
  `;
  const campaigns = new Set(bound.map((row) => row.campaignId));
  for (const { result } of receipts) {
    const id = (result as { campaignId?: unknown } | null)?.campaignId;
    if (typeof id === "string") campaigns.add(id);
  }
  const mailboxes = new Set(
    senders.flatMap(({ email }) => (email.includes("@") ? [mailboxKey(email)] : [])),
  );
  return { campaigns: [...campaigns].sort(), mailboxes: [...mailboxes].sort() };
}

const CAMPAIGN_PATH = /^\/campaigns\/([0-9a-f-]{36})(?:\/(?:activate|pause|sending-status))?$/i;

/**
 * The shared account's REST boundary: only this connection's own campaigns (and one it creates in
 * this call) can be read or changed, only its own sending mailboxes are listed or used, and
 * nothing searches or deduplicates across the account.
 */
export function ownedInstantlyRest(rest: InstantlyRest, owned: OwnedInstantly): InstantlyRest {
  const mine = new Set(owned.campaigns);
  const refuse = (what = "campaign") => {
    throw new IsolationError(`That ${what} does not belong to this account`);
  };
  const own = async (id: unknown) => {
    if (typeof id !== "string") return refuse();
    if (!mine.has(id) && owned.campaignsNow)
      for (const campaign of await owned.campaignsNow()) mine.add(campaign);
    if (!mine.has(id)) refuse();
  };
  const mailboxes = new Set(owned.mailboxes);
  const sender = (email: unknown) =>
    typeof email === "string" && mailboxes.has(mailboxKey(email));
  const senders = (list: unknown) => {
    if (list !== undefined && (!Array.isArray(list) || !list.every(sender))) refuse("mailbox");
  };
  return async (method, path, body) => {
    const [route, query = ""] = path.split("?");
    const fields = (body ?? {}) as Record<string, unknown>;
    const named = [
      ...(Array.isArray(fields.email_list) ? fields.email_list : []),
      fields.eaccount,
      route!.startsWith("/accounts/") ? decodeURIComponent(route!.slice("/accounts/".length)) : undefined,
    ].filter((email) => typeof email === "string" && email.includes("@"));
    if (!named.every(sender) && owned.mailboxesNow)
      for (const email of await owned.mailboxesNow()) mailboxes.add(mailboxKey(email));
    if (route === "/campaigns" && method === "GET") return { items: [] };
    if (route === "/accounts" && method === "GET") {
      const listed = await rest(method, path, body);
      const items = Array.isArray(listed.items) ? (listed.items as { email?: unknown }[]) : [];
      return { items: items.filter((item) => sender(item.email)) };
    }
    if (route === "/accounts/analytics/daily" && method === "GET") {
      const listed = await rest(method, path, body);
      const items = Array.isArray(listed.items)
        ? (listed.items as { email_account?: unknown }[])
        : [];
      return { items: items.filter((item) => sender(item.email_account)) };
    }
    if (route!.startsWith("/accounts/")) {
      if (method !== "GET" || !sender(decodeURIComponent(route!.slice("/accounts/".length))))
        refuse("mailbox");
      return rest(method, path, body);
    }
    if (route === "/campaigns" && method === "POST") {
      senders(fields.email_list);
      const created = await rest(method, path, body);
      if (typeof created.id === "string") mine.add(created.id);
      return created;
    }
    const campaign = CAMPAIGN_PATH.exec(route!);
    if (campaign) {
      await own(campaign[1]);
      senders(fields.email_list);
    } else if (route === "/campaigns/analytics/overview")
      await own(new URLSearchParams(query).get("id"));
    else if (route === "/leads/list") await own(fields.campaign);
    else if (route === "/leads/add") {
      await own(fields.campaign_id);
      // Skipping people already in the shared account would reveal other accounts' leads.
      if (fields.skip_if_in_workspace)
        return rest(method, path, { ...fields, skip_if_in_workspace: false });
    } else if (route === "/leads/update-interest-status") await own(fields.campaign_id);
    else if (route === "/emails/reply" || route === "/emails/forward" || route === "/emails/test") {
      if (!sender(fields.eaccount)) refuse("mailbox");
    } else if (!route!.startsWith("/emails") && !/^\/leads\/[0-9a-f-]{36}$/i.test(route!)) refuse();
    return rest(method, path, body);
  };
}

export async function readRoleCampaignBinding(
  prisma: Pick<PrismaClient, "recruitingRoleCampaign">,
  spaceId: string,
  serverId: string,
  roleId: string,
) {
  const found = await findRoleCampaign(prisma, bindingKey(serverId, roleId));
  return found && found.row.spaceId === spaceId ? (found.binding as unknown as RoleBinding) : null;
}

/** The campaigns a role's mail is read from: its own, then the one its imported history used. */
export async function roleCampaignIds(
  prisma: Pick<PrismaClient, "recruitingRoleCampaign">,
  spaceId: string,
  serverId: string,
  roleId: string,
) {
  const rows = await prisma.recruitingRoleCampaign.findMany({
    where: { key: { in: [bindingKey(serverId, roleId), historyKey(serverId, roleId)] }, spaceId },
    select: { key: true, campaignId: true },
  });
  return rows.toSorted((a, b) => a.key.length - b.key.length).map((row) => row.campaignId);
}
/**
 * Links each role of an onboarded account to the one campaign its imported mail history came
 * from, once every mailbox that history used is assigned to (or already sends for) the account,
 * so the role's Inbox reads new replies from that campaign and the account can reply in it.
 * The link is the role's history, not its own campaign: the other tool keeps the people it holds,
 * and people this product adds go to a campaign of its own. A link made before that, which nobody
 * was added through yet, becomes history. A campaign any role already uses is left alone.
 * Returns the number of roles linked.
 */
export async function bindImportedCampaigns(prisma: PrismaClient, userId: string) {
  const imports = await prisma.externalEffect.findMany({
    where: { kind: "recruiting_history_import", status: "completed", run: { userId } },
    select: { id: true, runId: true, spaceId: true, result: true },
    orderBy: { createdAt: "asc" },
  });
  const roles = new Map<
    string,
    { runId: string; spaceId: string; campaigns: Set<string>; mailboxes: Map<string, number> }
  >();
  for (const receipt of imports) {
    const result = (receipt.result ?? {}) as { roleId?: unknown; emails?: unknown };
    if (typeof result.roleId !== "string" || !Array.isArray(result.emails)) continue;
    const role = roles.get(result.roleId) ?? {
      runId: receipt.runId,
      spaceId: receipt.spaceId,
      campaigns: new Set<string>(),
      mailboxes: new Map<string, number>(),
    };
    if (role.spaceId !== receipt.spaceId) continue;
    for (const email of result.emails as { campaignId?: unknown; eaccount?: unknown }[]) {
      if (typeof email?.campaignId === "string") role.campaigns.add(email.campaignId);
      if (typeof email?.eaccount === "string" && email.eaccount.includes("@")) {
        const mailbox = email.eaccount.trim().toLowerCase();
        role.mailboxes.set(mailbox, (role.mailboxes.get(mailbox) ?? 0) + 1);
      }
    }
    roles.set(result.roleId, role);
  }
  if (!roles.size) return 0;
  const assigned = await prisma.sendingMailboxAssignment.findMany({
    where: { userId },
    select: { email: true },
  });
  const senders = await prisma.recruitingSendingMailbox.findMany({
    where: { userId },
    select: { email: true },
  });
  const mine = new Set([
    ...assigned.map((row) => row.email.toLowerCase()),
    ...senders.map(({ email }) => email.toLowerCase()),
  ]);
  let linked = 0;
  for (const [roleId, history] of roles) {
    const [campaignId, ...others] = [...history.campaigns];
    if (!campaignId || others.length || !history.mailboxes.size) continue;
    if (![...history.mailboxes.keys()].every((mailbox) => mine.has(mailbox))) continue;
    const role = await prisma.recruitingRole.findFirst({
      where: { id: roleId, userId, spaceId: history.spaceId, archivedAt: null },
      select: { title: true },
    });
    const servers = await prisma.mcpServer.findMany({
      where: { userId, spaceId: history.spaceId, endpoint: INSTANTLY_MCP_ENDPOINT, enabled: true },
      select: { id: true },
    });
    if (!role || servers.length !== 1) continue;
    const serverId = servers[0]!.id;
    const key = historyKey(serverId, roleId);
    const earlier = await findRoleCampaign(prisma, bindingKey(serverId, roleId));
    const earlierResult = (earlier?.binding ?? {}) as Partial<RoleBinding> & {
      importedHistory?: unknown;
    };
    if (
      earlier &&
      earlierResult.importedHistory === true &&
      earlierResult.campaignId === campaignId &&
      !Object.keys(earlierResult.leads ?? {}).length &&
      !Object.keys(earlierResult.staged ?? {}).length
    ) {
      await prisma.recruitingRoleCampaign.update({
        where: { id: earlier.row.id },
        data: { key, link: "history" },
      });
      linked++;
      continue;
    }
    const taken = await prisma.recruitingRoleCampaign.findFirst({
      where: { OR: [{ key }, { campaignId }] },
      select: { id: true },
    });
    if (
      taken ||
      (await campaignsBoundElsewhere(prisma, [campaignId], { userId, spaceId: history.spaceId }))
        .length
    )
      continue;
    const eaccount = [...history.mailboxes].sort((a, b) => b[1] - a[1])[0]![0];
    const binding = {
      campaignId,
      campaignName: role.title,
      eaccount,
      leads: {},
      created: false,
      importedHistory: true,
    };
    await createRoleCampaign(
      prisma,
      {
        key,
        spaceId: history.spaceId,
        userId,
        roleId,
        mcpServerId: serverId,
        runId: history.runId,
        link: "history",
      },
      binding,
    );
    linked++;
  }
  return linked;
}

/** A campaign lead or a staged person, as one send would address them. */
export type Person = StagedLead & {
  id?: string;
  /** The first email this lead's variables hold (subject and body HTML), when it has them. */
  saved?: Record<typeof OWN_SUBJECT | typeof OWN_BODY, string>;
  /** The provider has emailed this lead (Lead.timestamp_last_contact). */
  contacted?: boolean;
  /** When the provider last emailed this lead, as it said. */
  contactedAt?: string;
  /** When this lead joined the campaign (Lead.timestamp_created). */
  queuedAt?: string;
  /** The provider will email this lead no more: Lead.status Completed (3), Bounced (-1),
   * Unsubscribed (-2) or Skipped (-3) (https://developer.instantly.ai/api-reference/lead/get-lead). */
  done?: boolean;
};
type SendPlan =
  /** Activate the campaign once `remove` (never-emailed people nobody named) are taken out. */
  | { send: "activate"; recipients: Person[]; remove: Person[] }
  /** Add these staged people to the already sending campaign: only they are newly emailed. */
  | { send: "enroll"; recipients: Person[] }
  /** Open the sending hours so the people already queued in the campaign are emailed now. */
  | { send: "now"; recipients: Person[] }
  | { refusal: string };

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
const fullName = (person: Person) =>
  [person.first_name, person.last_name].filter((part) => text(part)).join(" ");
export const label = (people: Person[]) =>
  people.map((person) => fullName(person) || person.email).join(", ");

export function asPerson(lead: Record<string, unknown>): Person[] {
  if (typeof lead.email !== "string") return [];
  const fields = ["first_name", "last_name", "company_name"] as const;
  const payload = (lead.payload ?? {}) as Record<string, unknown>;
  const subject = payload[OWN_SUBJECT];
  const body = payload[OWN_BODY];
  return [
    {
      email: lead.email,
      ...(typeof lead.id === "string" ? { id: lead.id } : {}),
      ...Object.fromEntries(
        fields.flatMap((key) => (text(lead[key]) ? [[key, text(lead[key])]] : [])),
      ),
      ...(text(subject) && text(body)
        ? { saved: { [OWN_SUBJECT]: String(subject), [OWN_BODY]: String(body) } }
        : {}),
      ...(lead.timestamp_last_contact ? { contacted: true } : {}),
      ...(typeof lead.timestamp_last_contact === "string"
        ? { contactedAt: lead.timestamp_last_contact }
        : {}),
      ...(typeof lead.timestamp_created === "string" ? { queuedAt: lead.timestamp_created } : {}),
      ...(typeof lead.status === "number" && LEAD_DONE.has(lead.status) ? { done: true } : {}),
    },
  ];
}
/** When the earliest of these people joined the campaign, if the provider said. */
function firstQueued(people: Person[]): Date | undefined {
  const times = people
    .map((person) => Date.parse(person.queuedAt ?? ""))
    .filter((time) => Number.isFinite(time));
  return times.length ? new Date(Math.min(...times)) : undefined;
}

/** One requested recipient: an exact email, else the one person with that full or first name. */
/** A name written beside a person's address fills the names their lead does not have yet. */
export function nameFrom(person: Person, name: string | undefined) {
  const [first, ...last] = (name ?? "").split(/\s+/).filter(Boolean);
  if (first && !text(person.first_name)) person.first_name = first;
  if (last.length && !text(person.last_name)) person.last_name = last.join(" ");
}

export function matchRecipient(people: Person[], wanted: string) {
  const value = recipientParts(wanted).value;
  for (const pick of [
    (person: Person) => person.email.toLowerCase() === value,
    (person: Person) =>
      fullName(person).toLowerCase() === value || person.first_name?.toLowerCase() === value,
  ]) {
    const hits = people.filter(pick);
    if (hits.length) return hits.length === 1 ? hits[0] : undefined;
  }
  return undefined;
}

/**
 * Who one activate_campaign call emails, decided the same way for the card and for the send.
 * A draft or a paused campaign has the unnamed people it never emailed taken out (a paused one's
 * card lists them); a campaign that emailed someone else keeps everyone and is resumed only when
 * nobody else would be emailed.
 */
function planSend(
  campaign: Record<string, unknown> | undefined,
  leads: Person[],
  staged: Person[],
  wanted?: string[],
  templated = false,
  copy: Copy = null,
  sendNow = false,
  adding: Person[] = [],
): SendPlan {
  // A send-now on a role not sending yet is its first send, at once instead of at the hours.
  const plan =
    sendNow && campaign?.status === ACTIVE
      ? planSendNow(campaign, leads)
      : planRecipients(campaign, leads, staged, wanted, adding);
  if ("refusal" in plan) return plan;
  // A templated first email is in each person's variables: nobody goes out without one.
  const blank = templated
    ? plan.recipients.filter((person) =>
        leads.includes(person)
          ? !person.saved && !savedVariables(copy, person)
          : !emailFor(copy, person),
      )
    : [];
  if (blank.length)
    return { refusal: `No first email is saved for ${label(blank)}, so nothing was sent.` };
  // An email that names a field this person has no value for would go out with a blank where
  // their name belongs ("Hi ,"): nobody gets one (user 12-19: first contact must not go wrong).
  const later = followUps(campaign);
  const first = templated ? undefined : (firstEmail(campaign) ?? undefined);
  const missing = plan.recipients.flatMap((person) => {
    const own = templated && copy?.drafts?.[person.email.toLowerCase()];
    const role = templated ? (own ? undefined : copy?.roleEmail) : first;
    const used = [role, ...followUpsAs(later, copy, person)].flatMap((email) =>
      email ? missingFields(email, person) : [],
    );
    const fields = [...new Set(used)];
    return fields.length ? [{ person, fields }] : [];
  });
  if (!missing.length) return plan;
  const names = [...new Set(missing.flatMap((entry) => entry.fields))];
  return {
    refusal: `Nothing was sent: the emails use ${names.map((name) => `{{${name}}}`).join(", ")}, and no value is known for ${label(missing.map((entry) => entry.person))}, so their emails would have a blank there.`,
  };
}
/**
 * Who a send-now emails: everyone in the sending campaign it has not emailed yet. They wait for
 * its sending hours or for the gap between emails; once neither holds them back there is nothing
 * left to speed up.
 */
function planSendNow(campaign: Record<string, unknown> | undefined, leads: Person[]): SendPlan {
  const queued = leads.filter((lead) => !lead.contacted);
  if (campaign?.status !== ACTIVE)
    return {
      refusal: "This role is not sending, so nobody is waiting to be emailed; nothing was sent.",
    };
  if (!queued.length)
    return { refusal: "Everyone this role sends to has already been emailed; nothing was sent." };
  const window = nextSendWindow(campaign);
  return (!window || window.now) && emailGap(campaign) <= FASTEST_GAP
    ? {
        refusal: `Already sending as fast as the mail service allows: ${label(queued)} ${queuePace(campaign, queued.length, firstQueued(queued))}. This is the fastest the mail service sends. Nothing failed, nothing was changed and nobody is emailed twice.`,
      }
    : { send: "now", recipients: queued };
}
/** When people queued in a sending campaign get their first email. */
function queuedWhen(campaign: Record<string, unknown> | undefined, queued: Person[]) {
  const window = nextSendWindow(campaign);
  return window && !window.now
    ? `Their first email goes out ${window.local}.`
    : `They are ${queuePace(campaign, queued.length, firstQueued(queued))}.`;
}
function planRecipients(
  campaign: Record<string, unknown> | undefined,
  leads: Person[],
  staged: Person[],
  wanted?: string[],
  /** People this send's card adds once it is confirmed (send_email), whatever the campaign's state. */
  adding: Person[] = [],
): SendPlan {
  const status = campaign?.status;
  const pending = [...staged, ...adding].filter(
    (s, index, all) =>
      !leads.some((l) => sameAddress(l.email, s.email)) &&
      all.findIndex((other) => sameAddress(other.email, s.email)) === index,
  );
  if (!wanted)
    return pending.length && status === ACTIVE
      ? { send: "enroll", recipients: pending }
      : { send: "activate", recipients: [...leads, ...pending], remove: [] };
  const chosen: Person[] = [];
  const unmatched: string[] = [];
  for (const entry of wanted) {
    const hit = matchRecipient([...leads, ...pending], entry);
    if (!hit) unmatched.push(entry);
    else if (!chosen.includes(hit)) chosen.push(hit);
  }
  if (unmatched.length)
    return {
      refusal: `Not among the people this role emails, or more than one person matches: ${unmatched.join(", ")}. Nothing was sent.`,
    };
  // Resuming emails only people with a step left: not those a one-email campaign already emailed.
  const single = stepCount(campaign) <= 1;
  const others = leads.filter(
    (lead) =>
      !chosen.includes(lead) && !lead.done && !(status !== DRAFT && single && lead.contacted),
  );
  if (status === DRAFT) return { send: "activate", recipients: chosen, remove: others };
  if (status === ACTIVE) {
    const sending = chosen.filter((person) => leads.includes(person));
    if (!sending.length) return { send: "enroll", recipients: chosen };
    const emailed = sending.filter((person) => person.contacted);
    const queued = sending.filter((person) => !person.contacted);
    return {
      refusal: [
        emailed.length ? `Already emailed from this role: ${label(emailed)}.` : "",
        queued.length
          ? `Already waiting to be emailed from this role: ${label(queued)}. ${queuedWhen(campaign, queued)} Nothing failed. send_now sends everyone queued one a minute instead of one every ten.`
          : "",
        "Nobody new was added, so nothing else was sent.",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  // A paused campaign's people it never emailed are taken out like a draft's; the card lists
  // them, so the recruiter approves leaving them out (sim 11-14: a mistyped address in a paused
  // campaign blocked every send to the people the recruiter named).
  const emailed = others.filter((lead) => lead.contacted);
  if (status === PAUSED && !emailed.length)
    return { send: "activate", recipients: chosen, remove: others };
  // Resuming also continues the follow-ups of people already emailed who have steps left: they are
  // on the card with the people named, and the recruiter decides there (user 12-19: no refusal of a
  // send to people the recruiter names; the one confirmation is the send card).
  return {
    send: "activate",
    recipients: [...chosen, ...emailed],
    remove: others.filter((lead) => !lead.contacted),
  };
}

/** A lead as /leads/add takes it; a templated campaign also gets its first email's variables. */
const newLead = (person: Person, copy: Copy | false) => ({
  email: person.email,
  ...(person.first_name ? { first_name: person.first_name } : {}),
  ...(person.last_name ? { last_name: person.last_name } : {}),
  ...(person.company_name ? { company_name: person.company_name } : {}),
  ...(copy === false ? {} : variablesFor(copy, person)),
});
export const stagedPeople = (binding: Pick<RoleBinding, "staged"> | null | undefined): Person[] =>
  Object.values(binding?.staged ?? {});

/**
 * What the activate_campaign approval card shows: live name, status, the people this call would
 * email and sending mailbox, read through the read-only native tools. Reads
 * that fail leave fields null; a send to named people that cannot be read or made exact is refused.
 */
export async function describeCampaignActivation(
  read: (
    tool: "native_instantly_get_campaign" | "native_instantly_list_leads",
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | undefined>,
  campaignId: string,
  fallbackMailbox: string | null = null,
  binding: Pick<
    RoleBinding,
    "leads" | "staged" | "roleEmail" | "drafts" | "sendHours" | "roleSteps" | "ownSteps"
  > | null = null,
  wanted?: string[],
  sendNow = false,
  adding: Person[] = [],
): Promise<InstantlyActivationDisplay> {
  const [campaign, leads] = await Promise.all([
    read("native_instantly_get_campaign", { campaign_id: campaignId }).catch(() => undefined),
    readCampaignPeople((paging) =>
      read("native_instantly_list_leads", { campaign_id: campaignId, ...paging }),
    ).catch(() => undefined),
  ]);
  return activationDisplay(campaign, leads?.people, fallbackMailbox, binding, wanted, sendNow, adding);
}

function activationDisplay(
  campaign: Record<string, unknown> | undefined,
  leads: Person[] | undefined,
  fallbackMailbox: string | null,
  binding: Pick<RoleBinding, "leads" | "staged" | "roleEmail" | "drafts" | "sendHours" | "roleSteps" | "ownSteps"> | null,
  wanted: string[] | undefined,
  sendNow: boolean,
  adding: Person[],
): InstantlyActivationDisplay {
  if (sendNow && Array.isArray(campaign?.sequences)) {
    const [first, ...rest] = liveSteps(campaign);
    const enabled = first?.variants.filter((variant) => !variant.v_disabled);
    if (campaign.sequences.length > 1 || (enabled && enabled.length !== 1))
      return {
        ...EMPTY_ACTIVATION_DISPLAY,
        refusal: "The provider has not identified a single first email for each queued recipient.",
      };
    if (first && enabled?.length === 1 && first.variants.length > 1)
      campaign = {
        ...campaign,
        sequences: [{ steps: [{ ...first, variants: enabled }, ...rest] }],
      };
  }
  const types = new Map(
    [...Object.values(binding?.leads ?? {}), ...stagedPeople(binding), ...adding].flatMap((lead) =>
      lead.emailType ? [[lead.email.toLowerCase(), lead.emailType] as const] : [],
    ),
  );
  // get_campaign names the sending mailbox sendingMailbox; the raw provider read calls it email_list.
  const emails = Array.isArray(campaign?.sendingMailbox)
    ? campaign.sendingMailbox
    : Array.isArray(campaign?.email_list)
      ? campaign.email_list
      : [];
  const templated = isTemplated(campaign);
  const people = leads ?? [];
  const plan =
    campaign && leads
      ? planSend(campaign, people, stagedPeople(binding), wanted, templated, binding, sendNow, adding)
      : {
          refusal:
            "This campaign's complete recipient list could not be read, so nothing was sent.",
        };
  // The card shows what each person actually gets: an email with variables is shown filled in
  // for each recipient from the lead data the send uses (audit 11-26: raw {{firstName}}).
  const roleEmail = !campaign
    ? undefined
    : !templated
      ? (firstEmail(campaign) ?? undefined)
      : binding?.roleEmail
        ? { subject: binding.roleEmail.subject, body: bodyHtml(binding.roleEmail.body) }
        : undefined;
  const raw = campaign ? followUps(campaign) : [];
  const later = followUpsAs(raw, binding);
  const fillEach = roleEmail ? hasVariables([roleEmail]) : false;
  // Someone with their own follow-ups is shown theirs (campaign-own-follow-ups.ts).
  const fillLater = hasVariables(later) || Object.keys(binding?.ownSteps ?? {}).length > 0;
  let roleCopyShown = false;
  const recipients = ("refusal" in plan ? [] : plan.recipients).map((person) => {
    const emailType = types.get(person.email.toLowerCase());
    // A lead's own variables are what is sent; a person not yet added gets what the send adds.
    const own = !templated
      ? undefined
      : people.includes(person)
        ? (savedVariables(binding, person) ?? person.saved)
        : variablesOf(binding, person);
    const role = binding?.roleEmail && emailVariables(fillFor(binding.roleEmail, person));
    const theirs =
      own?.[OWN_SUBJECT] !== undefined &&
      own[OWN_BODY] !== undefined &&
      (!role || own[OWN_SUBJECT] !== role[OWN_SUBJECT] || own[OWN_BODY] !== role[OWN_BODY])
        ? { subject: own[OWN_SUBJECT], body: own[OWN_BODY] }
        : undefined;
    if (!theirs) roleCopyShown = true;
    const received = theirs ?? (fillEach && roleEmail ? fillFor(roleEmail, person) : undefined);
    return {
      name: fullName(person) || null,
      email: person.email,
      ...(emailType ? { emailType } : {}),
      ...(received ? { firstEmail: received } : {}),
      ...(fillLater
        ? {
            followUps: followUpsAs(raw, binding, person).map((step) => ({
              ...step,
              ...fillFor(step, person),
            })),
          }
        : {}),
    };
  });
  // A templated campaign's own step is variables: the card shows the role's email instead, and
  // only when someone on it gets that email and it reads the same for all of them.
  const shownEmail = !campaign
    ? {}
    : !roleEmail
      ? recipients.length && !roleCopyShown
        ? {}
        : { firstEmail: null }
      : (roleCopyShown || !templated) && !(fillEach && recipients.length)
        ? { firstEmail: roleEmail }
        : {};
  return {
    ...(!campaign || !leads ? { sourceUnavailable: true as const } : {}),
    ...("refusal" in plan ? { refusal: plan.refusal } : {}),
    ...(campaign?.senderState &&
    typeof campaign.senderState === "object" &&
    !Array.isArray(campaign.senderState) &&
    typeof (campaign.senderState as Record<string, unknown>).state === "string" &&
    typeof (campaign.senderState as Record<string, unknown>).warmup === "string"
      ? {
          senderState: {
            state: String((campaign.senderState as Record<string, unknown>).state),
            warmup: String((campaign.senderState as Record<string, unknown>).warmup),
            readyAt: null,
          },
        }
      : {}),
    campaignName: typeof campaign?.name === "string" ? campaign.name : null,
    status:
      typeof campaign?.status === "number"
        ? (INSTANTLY_CAMPAIGN_STATUS[campaign.status] ?? String(campaign.status))
        : null,
    mailbox: typeof emails[0] === "string" ? emails[0] : fallbackMailbox,
    recipients,
    recipientCount: leads ? recipients.length : null,
    stopOnReply: typeof campaign?.stop_on_reply === "boolean" ? campaign.stop_on_reply : null,
    schedule: sendTime(campaign, sendNow),
    ...shownEmail,
    ...(later.length && !(fillLater && recipients.length) ? { followUps: later } : {}),
    ...("remove" in plan && plan.remove.length && campaign?.status !== DRAFT
      ? { takenOut: plan.remove.map((person) => person.email) }
      : {}),
  };
}

/** Snapshot the exact first email already queued at the provider for each person. */
export function queuedEmailPreview(campaignId: string, display: InstantlyActivationDisplay) {
  if (display.refusal) throw new Error(display.refusal);
  if (!display.recipients.length) throw new Error("No queued emails could be read.");
  const emails = display.recipients.map(({ name, email, firstEmail }) => {
    const copy = firstEmail ?? display.firstEmail;
    if (!copy?.subject.trim() || !copy.body.trim())
      throw new Error("The complete queued email could not be read.");
    return { name, email, subject: copy.subject, body: copy.body };
  });
  const revision = campaignSendCardHash({ campaignId, mailbox: display.mailbox, emails });
  return {
    revision,
    emails: emails.map((row) => ({
      ...row,
      body: /<[a-z][^>]*>/i.test(row.body) ? htmlToPlainText(row.body) : row.body,
    })),
  };
}

export type InstantlyReplyDisplay = {
  to: string | null;
  /** Everyone copied on the reply: the card shows every recipient the send reaches. */
  cc?: string[];
  from: string | null;
  subject: string;
  inReplyTo: string | null;
  body: string;
  original?: Record<string, unknown>;
  refusal?: MailReplyErrorCode;
};
/** Vendor-free facts for the reply confirmation card; the original is read with the native get_email tool. */
export async function describeReplyToEmail(
  read: (
    tool: "native_instantly_get_email",
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | undefined>,
  args: Record<string, unknown>,
): Promise<InstantlyReplyDisplay> {
  const parsed = ReplyToEmailInput.safeParse(args);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const wanted = parsed.data;
  const original = await read("native_instantly_get_email", {
    id: wanted.reply_to_uuid,
    check_sender: true,
  }).catch(() => undefined);
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
  const originalSubject = text(original?.subject);
  const cc = wanted.cc_address_email_list
    ? addressparser(wanted.cc_address_email_list, { flatten: true }).flatMap((entry) =>
        entry.address ? [entry.address] : [],
      )
    : [];
  return {
    to: original ? instantlyThreadCorrespondent(original) : null,
    ...(cc.length ? { cc } : {}),
    from: text(wanted.eaccount) ?? text(original?.eaccount),
    subject:
      text(wanted.subject) ??
      (originalSubject ? `Re: ${originalSubject.replace(/^(re:\s*)+/iu, "")}` : "unknown"),
    inReplyTo: original
      ? [originalSubject ?? "(no subject)", text(original.timestamp_email)]
          .filter(Boolean)
          .join(", ")
      : null,
    body: wanted.body.text,
    original,
    ...((original?.replySenderCheck as { ready?: boolean } | undefined)?.ready === true
      ? {}
      : {
          refusal:
            MailReplyErrorCodeSchema.safeParse(
              (original?.replySenderCheck as { error?: unknown } | undefined)?.error,
            ).data ?? "sender_unavailable",
        }),
  };
}

async function readEmail(rest: InstantlyRest, id: string) {
  const email = await rest("GET", `/emails/${id}`);
  if (email.id !== id)
    throw new Error(
      `The email service did not return email ${id}. Its answer: ${providerAnswer(email)}`,
    );
  return email;
}

export class MailReplySendingError extends Error {
  constructor(readonly code: MailReplyErrorCode) {
    super(code);
  }
}

/** An existing campaign authorizes only replying to its own email, never claiming a default sender. */
export async function requireReplySendingMailboxReady(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  original: Record<string, unknown>,
  email: string,
) {
  if (typeof original.eaccount !== "string" || !sameAddress(original.eaccount, email))
    throw new MailReplySendingError("sender_unavailable");
  if (await confirmedSendingMailbox(prisma, context, email)) {
    try {
      return await requireSendingMailboxReady(prisma, rest, context, email);
    } catch (error) {
      throw new MailReplySendingError(
        error instanceof SendingMailboxError ? error.code : "sender_unavailable",
      );
    }
  }
  const roleId = await activeRoleId(prisma, context);
  if (
    typeof original.campaign_id !== "string" ||
    !original.campaign_id.trim() ||
    typeof original.thread_id !== "string" ||
    !original.thread_id.trim()
  )
    throw new MailReplySendingError("sender_unavailable");
  const campaignId = original.campaign_id;
  const key = roleId ? bindingKey(serverId, roleId) : null;
  // Older records only: a one-off campaign made before every email belonged to a role was
  // recorded under its own key with no role, so a reply to its email is still proven by it.
  let owned: { eaccount?: unknown } | null = null;
  // Existing native associations have unique keys; never scan unrelated history for proof.
  for (const k of key && roleId
    ? [key, historyKey(serverId, roleId), roleSequenceKey(serverId, roleId, campaignId)]
    : []) {
    owned = await prisma.recruitingRoleCampaign.findUnique({
      where: {
        key: k,
        spaceId: context.spaceId,
        userId: context.userId,
        roleId: roleId ?? undefined,
        mcpServerId: serverId,
        campaignId,
      },
      select: { eaccount: true },
    });
    if (typeof owned?.eaccount === "string" && sameAddress(owned.eaccount, email)) break;
  }
  if (typeof owned?.eaccount !== "string" || !sameAddress(owned.eaccount, email)) {
    const direct = await prisma.externalEffect.findUnique({
      where: {
        idempotencyKey: `instantly-direct-campaign:${serverId}:${campaignId}`,
        spaceId: context.spaceId,
        run: { userId: context.userId, spaceId: context.spaceId },
        kind: "instantly_role_campaign",
        status: "completed",
        AND: [
          { request: { path: ["serverId"], equals: serverId } },
          { result: { path: ["campaignId"], equals: campaignId } },
          { request: { path: ["direct"], equals: true } },
        ],
      },
      select: { result: true },
    });
    owned = direct?.result as { eaccount?: unknown } | null;
  }
  if (typeof owned?.eaccount !== "string" || !sameAddress(owned.eaccount, email))
    throw new MailReplySendingError("sender_unavailable");
  let state: Awaited<ReturnType<typeof sendingMailboxState>>;
  try {
    state = await sendingMailboxState(rest, email);
  } catch {
    throw new MailReplySendingError("sender_unavailable");
  }
  if (!state.usable) throw new MailReplySendingError("sender_not_ready");
  await context.reauthorize?.();
  return state;
}

async function replyToEmail(
  rest: InstantlyRest,
  input: z.output<typeof ReplyToEmailInput>,
  ready?: (email: string, original: Record<string, unknown>) => Promise<unknown>,
) {
  const original = await readEmail(rest, input.reply_to_uuid);
  const correspondent = instantlyThreadCorrespondent(original);
  if (!correspondent)
    throw new Error(
      "Select the provider ID of the latest email in this person's thread: one they sent, or one this mailbox sent only to them. No reply was sent.",
    );
  const eaccount =
    input.eaccount ?? (typeof original.eaccount === "string" ? original.eaccount : "");
  if (!eaccount) throw new Error("The original email names no mailbox; pass eaccount");
  await requireOwnMailbox(rest, eaccount);
  await ready?.(eaccount, original);
  if (typeof original.eaccount === "string" && !sameAddress(original.eaccount, eaccount))
    throw new Error(`${input.reply_to_uuid} is not in the ${eaccount} mailbox`);
  const subject =
    input.subject ??
    (typeof original.subject === "string" && original.subject.trim()
      ? `Re: ${original.subject.replace(/^(re:\s*)+/iu, "")}`
      : "Re:");
  const text = input.body.text.replace(/\r\n?/g, "\n");
  const html = `<p>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br />")}</p>`;
  // A reply goes to the sender of the email replied to (provider docs, POST /emails/reply), which
  // for the mailbox's own email is the mailbox itself. A follow-up on it is sent with
  // POST /emails/forward instead: an explicit recipient, only the given body, the thread's subject.
  const followUp = !receivedInstantlyAnchor(original);
  const sent = await rest("POST", followUp ? "/emails/forward" : "/emails/reply", {
    reply_to_uuid: input.reply_to_uuid,
    eaccount,
    subject,
    body: { text, html },
    ...(followUp ? { to_address_email_list: correspondent, include_original_body: false } : {}),
    ...(input.cc_address_email_list !== undefined
      ? { cc_address_email_list: input.cc_address_email_list }
      : {}),
  });
  // The provider's own record shows whether the person was actually reached.
  const recorded = sent.to_address_email_list;
  if (
    followUp &&
    typeof recorded === "string" &&
    !recorded.split(",").some((address) => address.trim().toLowerCase() === correspondent)
  )
    throw new Error(
      `The mail service addressed this follow-up to ${recorded}, not ${correspondent}; ${correspondent} did not get it.`,
    );
  return sent;
}

async function readBinding(prisma: PrismaClient, context: AdapterContext, key: string) {
  const found = await findRoleCampaign(prisma, key);
  if (!found) return undefined;
  if (found.row.spaceId !== context.spaceId) throw new IsolationError();
  return { row: found.row, binding: found.binding as unknown as RoleBinding };
}
export const saveBinding = (prisma: PrismaClient, id: string, binding: RoleBinding) =>
  saveRoleCampaign(prisma, id, binding);

/** Apply a requested schedule to the bound campaign, read it back, and restore its active state. */
async function saveCampaignHours(
  rest: InstantlyRest,
  campaign: Record<string, unknown>,
  hours: SendHours,
  timezone?: string,
  changes: Record<string, unknown> = {},
  sentNow?: string[],
) {
  const first = (
    campaign.campaign_schedule as { schedules?: { name?: string; timezone?: string }[] } | undefined
  )?.schedules?.[0];
  const pacific = [PACIFIC_WEEKDAYS, PACIFIC_ANY_TIME, PACIFIC_CUSTOM].some(
    (name) => name === first?.name,
  );
  const zone =
    timezone ??
    (pacific ? "America/Los_Angeles" : first?.timezone) ??
    (typeof hours === "string" ? "America/Chicago" : undefined);
  if (!zone) throw new Error("Specify the timezone for the sending hours.");
  const requested = { campaign_schedule: campaignSchedule(hours, zone) };
  // First emails the recruiter sent now keep the open schedule until they have gone out.
  const waiting = stillWaiting(sentNow, sentNow?.length ? await allLeads(rest, String(campaign.id)) : []);
  if (waiting.length) {
    if (Object.keys(changes).length) await rest("PATCH", `/campaigns/${String(campaign.id)}`, changes);
    return {
      sendHours: hours,
      schedule: describeSchedule(requested),
      hoursStartAfterSentNow: waiting,
      held: { hours, timezone: zone } as HeldHours<SendHours>,
    };
  }
  const changed = !isDeepStrictEqual(campaign.campaign_schedule, requested.campaign_schedule);
  const active = campaign.status === ACTIVE;
  if (changed || Object.keys(changes).length) {
    const path = `/campaigns/${String(campaign.id)}`;
    if (active) await rest("POST", `${path}/pause`);
    // Resume only after verification; a failed write cannot authorize sending outside the request.
    await rest("PATCH", path, { ...changes, ...(changed ? requested : {}) });
    requireSavedConfiguration(await rest("GET", path), requested);
    if (active) await rest("POST", `${path}/activate`);
  }
  return {
    sendHours: hours,
    schedule: describeSchedule(requested),
    ...(active ? { resumed: "Still sending in the requested hours" } : {}),
  };
}

/**
 * "Stop their follow-ups" for a person whose first email has not gone out yet: the first email
 * keeps its place and the stop is recorded on the role (stopAfterFirst). The outreach sync applies
 * it once the mail service reports that email sent (outreach-people-sync.ts). Stage 12-20: the
 * stop removed the person at once, so the first email never went out either.
 */
async function stopAfterFirstEmail(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  roleId: string,
  email: string,
) {
  const bound = await readBinding(prisma, context, bindingKey(serverId, roleId));
  if (!bound) return undefined;
  const target = email.trim().toLowerCase();
  const staged = Object.values(bound.binding.staged ?? {}).some(
    (lead) => lead.email.trim().toLowerCase() === target,
  );
  const person = (await allLeads(rest, bound.binding.campaignId)).find(
    (lead) => lead.email.trim().toLowerCase() === target,
  );
  if (person ? person.contacted : !staged) return undefined;
  bound.binding = { ...bound.binding, stopAfterFirst: withSentNow(bound.binding.stopAfterFirst ?? [], [target]) };
  await saveBinding(prisma, bound.row.id, bound.binding);
  return {
    email: target,
    roleId,
    firstEmailStillQueued: true,
    state: "This person's first email has not gone out yet. It goes out as already planned, and their follow-ups in this role stop as soon as it has gone out.",
  };
}

async function forgetStopAfterFirst(prisma: PrismaClient, context: AdapterContext, key: string, email: string) {
  const bound = await readBinding(prisma, context, key);
  const left = bound?.binding.stopAfterFirst?.filter((entry) => entry !== email.trim().toLowerCase());
  if (!bound || !bound.binding.stopAfterFirst) return;
  const { stopAfterFirst: _all, ...rest_ } = bound.binding;
  await saveBinding(prisma, bound.row.id, left?.length ? { ...rest_, stopAfterFirst: left } : rest_);
}

/** Hours held behind a send-now, applied once its first emails have gone out. True if applied. */
async function applyHeldHours(
  prisma: PrismaClient,
  rest: InstantlyRest,
  bound: { row: { id: string }; binding: RoleBinding },
  campaign: Record<string, unknown>,
) {
  const held = bound.binding.heldHours;
  if (!held) return false;
  const saved = await saveCampaignHours(rest, campaign, held.hours, held.timezone, {}, bound.binding.sentNow);
  if ("held" in saved) return false;
  const { heldHours: _held, sentNow: _sentNow, ...rest_ } = bound.binding;
  bound.binding = rest_;
  await saveBinding(prisma, bound.row.id, bound.binding);
  return true;
}

async function ensureRoleCampaign(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  input: z.output<typeof EnsureRoleCampaignInput>,
  /** People this call already added for its recipients; set only on the retry after adding. */
  added?: string[],
  /** change_role_emails after its card: the new copy goes onto the campaign whatever its state. */
  live = false,
): Promise<{ campaignId?: string } & Record<string, unknown>> {
  const role = await requireRole(prisma, context, input.role_id);
  const key = bindingKey(serverId, role.id);
  // Named recipients who are this role's saved candidates are added first, as add_shortlist_leads
  // would, and the email is then saved for them; only people who cannot be told apart stop it.
  const addThenSave = async (unmatched: string[]) => {
    if (added) throw new Error(notFound(unmatched));
    const people = await addSavedRecipients(prisma, rest, context, serverId, role.id, unmatched);
    return ensureRoleCampaign(prisma, rest, context, serverId, input, people, live);
  };
  const existing = await readBinding(prisma, context, key);
  let stale: string | null = null;
  if (existing) {
    const mappedId = existing.binding.campaignId;
    let campaign: Record<string, unknown> | null = null;
    try {
      campaign = await rest("GET", `/campaigns/${mappedId}`);
    } catch (error) {
      if (!(error instanceof InstantlyRestError && error.status === 404)) throw error;
    }
    // Repair: a deleted mapping, or an empty one beside a same-title campaign that has the leads.
    const better =
      campaign && (await hasLeads(rest, mappedId))
        ? undefined
        : (await sameTitleCampaigns(prisma, context, rest, role)).find(
            (entry) => entry.campaign.id !== mappedId && (!campaign || entry.leads),
          );
    if (campaign && !better && (await applyHeldHours(prisma, rest, existing, campaign)))
      campaign = await rest("GET", `/campaigns/${mappedId}`);
    if (campaign && !better) {
      // One step per named person is each one's own email, saved in turn (gate 426d09b9: the
      // pair was refused, only Noah's was saved and the card left Ada out).
      const steps = input.steps ?? [];
      if (input.recipients && input.step_number) {
        const saved = await saveOwnFollowUp(prisma, rest, existing, campaign, { ...input, recipients: input.recipients, step_number: input.step_number }, live);
        return saved.unmatched ? addThenSave(saved.unmatched) : saved;
      }
      if (input.recipients) {
        const each = [];
        const separate = input.recipients.length > 1 && steps.length === input.recipients.length;
        const groups = separate ? input.recipients.map((person) => [person]) : [input.recipients];
        for (const [index, recipients] of groups.entries()) {
          const current = index
            ? ((await readBinding(prisma, context, key)) ?? existing)
            : existing;
          const live = index ? await rest("GET", `/campaigns/${mappedId}`) : campaign;
          const saved = await saveOwnEmail(prisma, rest, current, live, {
            ...input,
            recipients,
            steps: separate ? [steps[index]!] : input.steps,
          });
          if (saved.unmatched) return addThenSave(saved.unmatched);
          each.push(saved);
        }
        const result = separate
          ? {
              campaignId: mappedId,
              ownEmailSavedFor: each.flatMap((saved) => saved.ownEmailSavedFor ?? []),
              ...(each.every((saved) => saved.unchanged) ? { unchanged: true } : {}),
              state: each.at(-1)?.state,
            }
          : each[0]!;
        const hours =
          input.send_hours &&
          (await saveCampaignHours(rest, campaign, input.send_hours, input.timezone, {}, existing.binding.sentNow));
        if (hours) {
          // saveOwnEmail has just updated these people's drafts. Preserve that saved binding.
          const current = await readBinding(prisma, context, key);
          if (!current || current.binding.campaignId !== mappedId)
            throw new Error("The role's campaign changed while saving the draft.");
          const { heldHours: _held, ...binding } = current.binding;
          await saveBinding(prisma, current.row.id, {
            ...binding,
            sendHours: hours.sendHours,
            ...("held" in hours ? { heldHours: hours.held } : {}),
          });
        }
        return { ...result, ...hours, ...(added?.length ? { keptForSendCard: added } : {}) };
      }
      const patched = campaign.stop_on_reply !== true;
      const current = firstEmail(campaign);
      const templated = isTemplated(campaign);
      // Copy goes only onto a campaign this product created: a draft (nothing sent yet) takes
      // replacement copy, a paused one only its first; an active one keeps what is sending, and an
      // adopted one keeps the copy someone else wrote.
      if (live && existing.binding.created !== true)
        throw new Error(
          "These emails were written outside this product, so they were not changed. Nothing was saved.",
        );
      const writeSteps =
        Boolean(input.steps) &&
        existing.binding.created === true &&
        (live ||
          campaign.status === DRAFT ||
          (ENROLLABLE.has(campaign.status as number) && current === null));
      // Follow-ups some people have their own of keep reading their lead variables.
      const ownLater = writeSteps && followUpPositions(existing.binding).length > 0;
      if (ownLater)
        existing.binding = { ...existing.binding, roleSteps: roleStepsFrom(existing.binding, input.steps!) };
      const changes = {
        ...(patched ? { stop_on_reply: true } : {}),
        ...(writeSteps
          ? {
              sequences: withFollowUpTemplates(
                templated ? withTemplate(sequences(input.steps!)[0]!.steps) : sequences(input.steps!),
                existing.binding,
              ),
            }
          : {}),
      };
      const hours =
        input.send_hours &&
        (await saveCampaignHours(rest, campaign, input.send_hours, input.timezone, changes, existing.binding.sentNow));
      if (!hours && (patched || writeSteps)) await rest("PATCH", `/campaigns/${mappedId}`, changes);
      if (writeSteps) await requireSavedEmail(rest, mappedId);
      if (input.send_hours || (writeSteps && (templated || ownLater))) {
        const { heldHours: _held, ...binding } = existing.binding;
        existing.binding = {
          ...(input.send_hours ? binding : existing.binding),
          ...(input.send_hours ? { sendHours: input.send_hours } : {}),
          ...(hours && "held" in hours ? { heldHours: hours.held } : {}),
          ...(writeSteps && templated
            ? { roleEmail: { subject: input.steps![0]!.subject, body: input.steps![0]!.body } }
            : {}),
        };
        await saveBinding(prisma, existing.row.id, existing.binding);
      }
      if (writeSteps && (templated || ownLater)) {
        for (const lead of await allLeads(rest, mappedId))
          if (lead.id && (ownLater || !existing.binding.drafts?.[lead.email.toLowerCase()]))
            await rest("PATCH", `/leads/${lead.id}`, {
              custom_variables: variablesOf(existing.binding, lead),
            });
      }
      const shown = templated ? (existing.binding.roleEmail ?? null) : current;
      return {
        ...existing.binding,
        created: false,
        stopOnReplyPatched: patched,
        stepsSaved: writeSteps,
        ...(input.send_hours ? { sendHours: input.send_hours } : {}),
        ...hours,
        hasEmail: writeSteps || shown !== null,
        ...(input.steps ? {} : { emails: savedRoleEmails(campaign, existing.binding) }),
        ...(input.steps && !writeSteps
          ? {
              currentEmail: shown,
              stepsNotSaved:
                existing.binding.created === true
                  ? "Not changed: the role's emails are sending. change_role_emails replaces them after the recruiter confirms the new emails on its card."
                  : "Not changed: these emails were written outside this product.",
            }
          : {}),
      };
    }
    stale = existing.row.id;
    getLogger().info("instantly.role_campaign.repaired", {
      roleId: role.id,
      from: mappedId,
      reason: campaign ? "empty_mapped_campaign" : "mapped_campaign_missing",
      to: better ? String(better.campaign.id) : null,
    });
  }
  if (typeof input.send_hours === "object" && !input.timezone)
    throw new Error("Specify the timezone for the new campaign's exact sending hours.");
  if (input.recipients) return addThenSave(input.recipients);
  if (!context.runId) throw new IsolationError("A run is required to bind a role campaign");
  const emailKey = `${key}:email`;
  let eaccount: string;
  try {
    eaccount =
      input.eaccount ??
      (stale ? existing!.binding.eaccount : await defaultMailbox(prisma, rest, context, serverId));
  } catch (error) {
    // Saving the role's email needs no mailbox: it waits on the role until a campaign exists.
    if (!input.steps || !(error instanceof NoMailboxError)) throw error;
    if (!input.timezone) throw new Error(NO_TIMEZONE);
    return saveRoleEmail(prisma, context, emailKey, role, serverId, input.steps, input.timezone);
  }
  const steps = input.steps ?? (await savedRoleEmail(prisma, context, emailKey));
  const timezone =
    input.timezone ?? (input.steps ? undefined : await savedRoleTimezone(prisma, emailKey));
  // The user-visible name is the role title; the role id lives in the stored mapping's request.
  const name = role.title;
  const adopt = (await sameTitleCampaigns(prisma, context, rest, role)).find(
    (entry) => entry.campaign.id !== existing?.binding.campaignId,
  )?.campaign;
  const pendingAllowed = (await confirmedSendingMailboxes(prisma, context)).some(
    (sender) => sender.email === eaccount.toLowerCase(),
  );
  if (!adopt && input.steps && !input.timezone) throw new Error(NO_TIMEZONE);
  const campaign =
    adopt ??
    (await createCampaign(
      rest,
      { ...input, timezone: timezone ?? "America/Chicago", steps, eaccount, name },
      pendingAllowed,
    ));
  if (adopt && input.send_hours)
    await saveCampaignHours(rest, adopt, input.send_hours, input.timezone);
  if (adopt && adopt.stop_on_reply !== true)
    await rest("PATCH", `/campaigns/${String(adopt.id)}`, { stop_on_reply: true });
  if (typeof campaign.id !== "string")
    throw new Error(
      `The email service returned no campaign id. Its answer: ${providerAnswer(campaign)}`,
    );
  const binding: RoleBinding = {
    campaignId: campaign.id,
    campaignName: typeof campaign.name === "string" ? campaign.name : name,
    eaccount,
    leads: {},
    created: !adopt,
    ...(input.send_hours ? { sendHours: input.send_hours } : {}),
  };
  if (stale) await saveBinding(prisma, stale, binding);
  else await recordBinding(prisma, context, key, role.id, serverId, binding);
  // Checked after binding, so a retry writes onto this campaign instead of adopting it.
  if (!adopt && steps) await requireSavedEmail(rest, campaign.id);
  return {
    created: !adopt,
    adopted: Boolean(adopt),
    ...binding,
  };
}

type Steps = NonNullable<z.output<typeof EnsureRoleCampaignInput>["steps"]>;

/** The role's email saved before any sending mailbox existed. */
// Written emails go out in the candidates' weekday hours, so their time zone comes with them.
const NO_TIMEZONE =
  "Nothing was saved: timezone is needed with steps (the candidates' time zone as an IANA name, e.g. America/Los_Angeles).";

/** The candidates' time zone saved with the role's emails before a mailbox existed. */
async function savedRoleTimezone(prisma: PrismaClient, key: string) {
  const effect = await prisma.externalEffect.findUnique({ where: { idempotencyKey: key } });
  const timezone = (effect?.result as { timezone?: unknown } | null)?.timezone;
  return typeof timezone === "string" ? timezone : undefined;
}

async function savedRoleEmail(prisma: PrismaClient, context: AdapterContext, key: string) {
  const effect = await prisma.externalEffect.findUnique({ where: { idempotencyKey: key } });
  if (!effect) return undefined;
  if (effect.spaceId !== context.spaceId) throw new IsolationError();
  return (effect.result as { steps?: Steps } | null)?.steps;
}

async function saveRoleEmail(
  prisma: PrismaClient,
  context: AdapterContext,
  key: string,
  role: { id: string; title: string },
  serverId: string,
  steps: Steps,
  timezone: string,
) {
  const current = await prisma.externalEffect.findUnique({ where: { idempotencyKey: key } });
  if (current && current.spaceId !== context.spaceId) throw new IsolationError();
  const result = { steps, timezone } as unknown as Prisma.InputJsonValue;
  if (current) await prisma.externalEffect.update({ where: { id: current.id }, data: { result } });
  else
    await prisma.externalEffect.create({
      data: {
        spaceId: context.spaceId,
        runId: context.runId!,
        kind: "instantly_role_email",
        idempotencyKey: key,
        status: "completed",
        request: { roleId: role.id, serverId },
        result,
      },
    });
  return {
    saved: true,
    role: role.title,
    hasEmail: true,
    state: `Saved as the ${role.title} role's email, with no mailbox needed: it is the role's first email for every candidate of this role.`,
  };
}

/** The live sequence's steps as a PATCH sends them back. */
export function liveSteps(campaign: Record<string, unknown>) {
  const list = Array.isArray(campaign.sequences) ? campaign.sequences : [];
  const steps = (list[0] as { steps?: unknown } | undefined)?.steps;
  return (Array.isArray(steps) ? (steps as Record<string, unknown>[]) : []).map((step) => ({
    type: "email",
    delay: typeof step.delay === "number" ? step.delay : 0,
    delay_unit: typeof step.delay_unit === "string" ? step.delay_unit : "days",
    variants: (Array.isArray(step.variants)
      ? (step.variants as Record<string, unknown>[])
      : []
    ).map((variant) => ({
      subject: variant.subject,
      body: variant.body,
      ...(typeof variant.v_disabled === "boolean" ? { v_disabled: variant.v_disabled } : {}),
    })),
  }));
}
/** The sequence with its first step reading lead variables; later steps keep their copy. */
function withTemplate(steps: { delay: unknown; delay_unit?: unknown; variants: unknown[] }[]) {
  const [first, ...later] = steps;
  return [
    {
      steps: [
        {
          type: "email",
          delay: first?.delay ?? 0,
          delay_unit: first?.delay_unit ?? "days",
          variants: [TEMPLATE_VARIANT],
        },
        ...later,
      ],
    },
  ];
}

/** The lead key for an email the recruiter named for someone who is not a saved candidate. */
const NAMED_EMAIL = "email:";
const namedEmailKey = (address: string) => `${NAMED_EMAIL}${address.trim().toLowerCase()}`;
const isNamedEmail = (candidate: { candidate_key: string; email?: string | null }) =>
  candidate.candidate_key.startsWith(NAMED_EMAIL) &&
  Boolean(candidate.email) &&
  namedEmailKey(candidate.email!) === candidate.candidate_key;

const notFound = (people: string[]) =>
  `Nothing was saved: ${people.join(", ")} is not one of this role's candidates with a saved email, or more than one person matches.`;

/**
 * Adds the named people who are this role's saved candidates to its campaign the way
 * add_shortlist_leads does (a sending campaign keeps them ready instead), plus any email the
 * recruiter typed for someone who is not a candidate. A name that matches no candidate, or more
 * than one, is refused with one question for the recruiter.
 */
async function addSavedRecipients(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  roleId: string,
  wanted: string[],
) {
  const rows = await prisma.recruitingCandidate.findMany({
    where: { roleId },
    select: {
      candidateKey: true,
      contactName: true,
      contactEmail: true,
      occurrences: { select: { name: true, company: true, linkedinUrl: true } },
    },
  });
  const found = await lookedUpContactEmails(prisma, context);
  const people = rows.map((row) => {
    const name = row.occurrences.map((o) => text(o.name)).find(Boolean) ?? row.contactName ?? "";
    const profiles = [row.candidateKey, ...row.occurrences.map((o) => o.linkedinUrl)];
    const keys = new Set(profiles.flatMap((value) => [linkedinPersonKey(value), value]));
    const emails: { address: string; type?: FoundEmail["type"] }[] = [...keys]
      .filter((key): key is string => Boolean(key))
      .flatMap((key) => found.get(key) ?? []);
    if (row.contactEmail) emails.push({ address: row.contactEmail });
    return {
      key: row.candidateKey,
      name,
      company: row.occurrences.map((o) => text(o.company)).find(Boolean),
      emails,
      best: bestLookedUpEmail(found, ...profiles) ?? emails[0],
    };
  });
  const unknown: string[] = [];
  const noEmail: string[] = [];
  const candidates: z.output<typeof AddShortlistLeadsInput>["candidates"] = [];
  for (const entry of wanted) {
    const { value, name } = recipientParts(entry);
    const byEmail = people.filter((p) => p.emails.some((e) => sameAddress(e.address, value)));
    const byName = people.filter((p) => p.name.toLowerCase() === value);
    const byFirst = people.filter((p) => p.name.toLowerCase().split(/\s+/)[0] === value);
    const hits = value.includes("@") ? byEmail : byName.length ? byName : byFirst;
    const person = hits.length === 1 ? hits[0]! : undefined;
    const email = value.includes("@")
      ? person?.emails.find((e) => sameAddress(e.address, value))
      : person?.best;
    if (!person && !byEmail.length && Email.safeParse(value).success) {
      // An address the recruiter typed for someone not in Results is theirs to send to; the send
      // card still lists it before anything goes out.
      const key = namedEmailKey(value);
      const [first, ...last] = (name ?? "").split(/\s+/).filter(Boolean);
      if (!candidates.some((c) => c.candidate_key === key))
        candidates.push({
          candidate_key: key,
          email: value,
          ...(first ? { first_name: first } : {}),
          ...(last.length ? { last_name: last.join(" ") } : {}),
        });
    } else if (!person) unknown.push(entry);
    else if (!email) noEmail.push(person.name || entry);
    else if (!candidates.some((c) => c.candidate_key === person.key)) {
      const [first, ...last] = person.name.split(/\s+/).filter(Boolean);
      candidates.push({
        candidate_key: person.key,
        email: email.address,
        email_type: email.type,
        ...(first ? { first_name: first } : {}),
        ...(last.length ? { last_name: last.join(" ") } : {}),
        ...(person.company ? { company_name: person.company } : {}),
      });
    }
  }
  if (noEmail.length)
    throw new Error(
      `Nothing was saved: ${noEmail.join(", ")} has no saved email yet; find_emails looks emails up.`,
    );
  if (unknown.length) throw new Error(notFound(unknown));
  // Saving their own email keeps them for the send card; only its confirmation adds them.
  const out = await addShortlistLeads(prisma, rest, context, serverId, { role_id: roleId, candidates }, true);
  const stopped = candidates.filter((c) => out.onHoldOrPassed.includes(c.candidate_key));
  if (stopped.length)
    throw new Error(
      `${stopped.map((c) => [c.first_name, c.last_name].filter(Boolean).join(" ") || c.email).join(", ")} was not added: on hold or passed for this role, or the recruiter asked that they not be contacted again (recruiting_feedback resume puts a held or passed person back). ${candidates.length > stopped.length ? "The others named were kept for the send card; " : ""}no own email was saved and nothing was sent.`,
    );
  return candidates.map((c) => c.email!);
}

export const askAbout = (who: string, why: string) =>
  `${who}'s own email was not saved and nothing was sent: ${why}.`;

/**
 * Saves one email as the first email of only the named people. A campaign whose sequence still
 * holds the role's text switches to variables only while it is a draft nobody was emailed from,
 * so nobody already approved or emailed gets different copy; a person already emailed, or in a
 * campaign that is sending, keeps the email they have.
 */
async function saveOwnEmail(
  prisma: PrismaClient,
  rest: InstantlyRest,
  existing: { row: { id: string }; binding: RoleBinding },
  campaign: Record<string, unknown>,
  input: z.output<typeof EnsureRoleCampaignInput>,
) {
  const [own, ...more] = input.steps ?? [];
  if (!own || more.length)
    throw new Error(
      "With recipients, pass one step: one email each of them gets exactly as written (greeting with {{firstName}}), with its subject and full body; or one step per recipient, in the same order, for each one's own email.",
    );
  const { binding } = existing;
  const leads = await allLeads(rest, binding.campaignId);
  const waiting = stagedPeople(binding).filter(
    (person) => !leads.some((lead) => sameAddress(lead.email, person.email)),
  );
  const chosen: Person[] = [];
  const unmatched: string[] = [];
  for (const entry of input.recipients!) {
    const hit = matchRecipient([...leads, ...waiting], entry);
    if (hit) nameFrom(hit, recipientParts(entry).name);
    if (!hit) unmatched.push(entry);
    else if (!chosen.includes(hit)) chosen.push(hit);
  }
  if (unmatched.length) return { unmatched };
  const who = label(chosen);
  // One email saved for several people reaches each of them alone: it greets each one by
  // {{firstName}}, filled in per person below, never by all their names at once.
  const unnamed = chosen.filter((person) => missingFields(own, person).length);
  if (unnamed.length)
    throw new Error(
      `No ${missingFields(own, unnamed[0]!).join(" or ")} is known for ${label(unnamed)}; pass each of them as "Full Name <email>" with the name the recruiter gave, or write their email out in full without it, then save again.`,
    );
  if (binding.created !== true)
    throw new Error(askAbout(who, "this role's emails were set up outside this product"));
  const templated = isTemplated(campaign);
  // Saving the email they already have changes nothing, even once it is sending.
  if (
    chosen.every((person) =>
      isDeepStrictEqual(binding.drafts?.[person.email.toLowerCase()], fillFor(own, person)),
    )
  )
    return {
      campaignId: binding.campaignId,
      ownEmailSavedFor: chosen.map((person) => person.email),
      unchanged: true,
      state: "They already have exactly this email saved, so nothing changed.",
    };
  const emailed = chosen.filter(
    (person) =>
      leads.includes(person) &&
      (person.contacted ||
        campaign.status === ACTIVE ||
        !ENROLLABLE.has(campaign.status as number)),
  );
  if (emailed.length)
    throw new Error(
      askAbout(label(emailed), "they are already getting this role's emails, which stay as sent"),
    );
  const next: RoleBinding = {
    ...binding,
    drafts: {
      ...binding.drafts,
      ...Object.fromEntries(
        chosen.map((person) => [person.email.toLowerCase(), fillFor(own, person)]),
      ),
    },
  };
  const current = firstEmail(campaign);
  if (!templated && current) {
    requireFillable(current);
    next.roleEmail = current;
  }
  // Variables before the sequence: if the switch then fails, the campaign keeps its own copy.
  for (const lead of templated ? chosen.filter((person) => leads.includes(person)) : leads)
    if (lead.id && emailFor(next, lead))
      await rest("PATCH", `/leads/${lead.id}`, { custom_variables: variablesOf(next, lead) });
  await saveBinding(prisma, existing.row.id, next);
  if (!templated) {
    await rest("PATCH", `/campaigns/${binding.campaignId}`, {
      sequences: withTemplate(liveSteps(campaign)),
    });
    if (!isTemplated(await rest("GET", `/campaigns/${binding.campaignId}`)))
      throw new Error("The mail service did not save the email, and nothing was sent.");
    // A sending campaign can gain a lead while it switches: it gets the role's email too.
    for (const lead of await allLeads(rest, binding.campaignId))
      if (lead.id && !leads.some((old) => old.id === lead.id) && emailFor(next, lead))
        await rest("PATCH", `/leads/${lead.id}`, { custom_variables: variablesOf(next, lead) });
  }
  return {
    campaignId: binding.campaignId,
    ownEmailSavedFor: chosen.map((person) => person.email),
    state:
      "Saved as only their first email; everyone else keeps the role's email. Nothing was sent.",
  };
}

async function recordBinding(
  prisma: PrismaClient,
  context: AdapterContext,
  key: string,
  roleId: string,
  serverId: string,
  binding: RoleBinding,
) {
  await createRoleCampaign(
    prisma,
    {
      key,
      spaceId: context.spaceId,
      userId: context.userId,
      roleId,
      mcpServerId: serverId,
      runId: context.runId ?? null,
      link: "own",
    },
    binding,
  );
}

/** An unbound draft/paused campaign already made for this role: named "<title>…" or "…[role <id>]". */
async function hasLeads(rest: InstantlyRest, campaignId: unknown) {
  const leads = await rest("POST", "/leads/list", { campaign: campaignId, limit: 1 });
  return Array.isArray(leads.items) && leads.items.length > 0;
}

/**
 * Draft/paused campaigns titled exactly like the role (case-insensitive; a legacy " [role <id>]"
 * suffix is ignored), ordered best first: with leads, then newest.
 */
/**
 * The campaigns among these that another account's role is bound to. Row-level security hides
 * other accounts' bindings from the restricted role, so a definer function answers (plan 11c).
 */
async function campaignsBoundElsewhere(
  prisma: Pick<PrismaClient, "$queryRaw">,
  campaignIds: string[],
  account: { userId: string; spaceId: string },
): Promise<string[]> {
  if (!campaignIds.length) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>(
    Sql.sql`SELECT "rakazo_campaigns_bound_elsewhere" AS "id" FROM "rakazo_campaigns_bound_elsewhere"(${campaignIds}::text[], ${account.userId}, ${account.spaceId})`,
  );
  return rows.map((row) => row.id);
}

/**
 * Unbound campaigns named like the role, those with leads first. A campaign another role is already
 * bound to stays that role's: a test copy or a second role with the same title must never take over
 * (and add people to) a live campaign.
 */
async function sameTitleCampaigns(
  prisma: PrismaClient,
  context: AdapterContext,
  rest: InstantlyRest,
  role: { id: string; title: string },
) {
  const found = await rest("GET", `/campaigns?search=${encodeURIComponent(role.title)}&limit=100`);
  const title = role.title.trim().toLowerCase();
  // An imported campaign is the other tool's, even for this role: it is read, never adopted.
  const otherRoles = await prisma.recruitingRoleCampaign.findMany({
    where: {
      spaceId: context.spaceId,
      OR: [
        { NOT: { roleId: role.id } },
        { link: "history" },
        { state: { path: ["importedHistory"], equals: true } },
      ],
    },
    select: { campaignId: true },
  });
  const items = Array.isArray(found.items) ? (found.items as Record<string, unknown>[]) : [];
  const boundElsewhere = new Set<unknown>([
    ...otherRoles.map((row) => row.campaignId),
    ...(await campaignsBoundElsewhere(
      prisma,
      items.flatMap((campaign) => (typeof campaign.id === "string" ? [campaign.id] : [])),
      context,
    )),
  ]);
  const matches = items
    .filter(
      (campaign) =>
        typeof campaign.id === "string" &&
        !boundElsewhere.has(campaign.id) &&
        (campaign.status === 0 || campaign.status === 2) &&
        typeof campaign.name === "string" &&
        campaign.name.replace(` [role ${role.id}]`, "").trim().toLowerCase() === title,
    )
    .toSorted((a, b) =>
      String(b.timestamp_created ?? "").localeCompare(String(a.timestamp_created ?? "")),
    );
  const ranked = [];
  for (const campaign of matches)
    ranked.push({ campaign, leads: await hasLeads(rest, campaign.id) });
  return ranked.toSorted((a, b) => Number(b.leads) - Number(a.leads));
}

/** A campaign created inside a role conversation becomes that role's campaign if it has none. */
async function bindCreatedCampaign(
  prisma: PrismaClient,
  context: AdapterContext,
  serverId: string,
  campaign: Record<string, unknown>,
  eaccount: string,
) {
  if (!context.runId || typeof campaign.id !== "string") return;
  const roleId = await activeRoleId(prisma, context);
  if (!roleId) return;
  const key = bindingKey(serverId, roleId);
  if (await readBinding(prisma, context, key)) return;
  await recordBinding(prisma, context, key, roleId, serverId, {
    campaignId: campaign.id,
    campaignName: String(campaign.name ?? ""),
    eaccount,
    leads: {},
  });
}

async function addShortlistLeads(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  input: z.output<typeof AddShortlistLeadsInput>,
  /** Keep them staged for the send card even when the campaign is not sending (own emails). */
  stage = false,
) {
  const role = await requireRole(prisma, context, input.role_id);
  // Out of the box: a role without a campaign gets one here instead of failing.
  if (!(await readBinding(prisma, context, bindingKey(serverId, role.id)))) {
    if (input.dry_run) return { dryRun: true, wouldAdd: [], noCampaign: true, onHoldOrPassed: [] as string[] };
    await ensureRoleCampaign(prisma, rest, context, serverId, {
      role_id: role.id,
      timezone: "America/Chicago",
    });
  }
  const existing = await readBinding(prisma, context, bindingKey(serverId, role.id));
  if (!existing) throw new IsolationError("Role campaign binding missing after ensure");
  const { binding } = existing;
  // The send card is where the recruiter approves the recipients; the role's own people who are
  // not on hold or passed can be added without a shortlist bookmark first.
  const saved = await prisma.recruitingCandidate.findMany({
    where: {
      roleId: role.id,
      candidateKey: { in: input.candidates.map((candidate) => candidate.candidate_key) },
    },
    select: {
      candidateKey: true,
      consideration: true,
      contactEmail: true,
      occurrences: { select: { linkedinUrl: true } },
    },
  });
  // A person passed without an email gets the one this account's contact lookup already saved.
  const found = input.candidates.some((c) => !c.email)
    ? await lookedUpContactEmails(prisma, context)
    : new Map<string, FoundEmail[]>();
  const candidates = input.candidates.map((candidate) => {
    const row = saved.find((entry) => entry.candidateKey === candidate.candidate_key);
    if (row?.contactEmail) {
      if (candidate.email && !sameAddress(row.contactEmail, candidate.email))
        throw new IsolationError("The requested address does not match the selected role contact.");
      return { ...candidate, email: row.contactEmail };
    }
    if (candidate.email) return candidate;
    const best = bestLookedUpEmail(
      found,
      candidate.candidate_key,
      ...(row?.occurrences ?? []).map((o) => o.linkedinUrl),
    );
    return best
      ? { ...candidate, email: best.address, email_type: candidate.email_type ?? best.type }
      : candidate;
  });
  const stopped = new Set(
    saved
      .filter((candidate) => {
        const operation = (candidate.consideration as { operation?: unknown } | null)?.operation;
        return operation === "hold" || operation === "pass";
      })
      .map((candidate) => candidate.candidateKey),
  );
  // People the recruiter asked never to contact again are not added either.
  const doNotContact = await outreachStops(
    prisma,
    context,
    null,
    candidates.flatMap((c) => (c.email ? [c.email] : [])),
  );
  for (const c of candidates)
    if (c.email && doNotContact.has(c.email.toLowerCase())) stopped.add(c.candidate_key);
  const named = candidates.filter(isNamedEmail);
  if (named.length) {
    const known = [
      ...[...(await lookedUpContactEmails(prisma, context)).values()].flatMap((emails) =>
        emails.map((email) => email.address),
      ),
      ...Object.values(binding.leads ?? {}).map((lead) => lead.email),
    ];
    for (const candidate of named) {
      const refusal = await untypedAddressRefusal(prisma, context.runId, candidate.email!, known);
      if (refusal) throw new Error(refusal);
    }
  }
  const inRole = new Set([
    ...saved.map((candidate) => candidate.candidateKey),
    ...named.map((candidate) => candidate.candidate_key),
  ]);
  const notInRole = candidates.filter((c) => !inRole.has(c.candidate_key));
  const onHoldOrPassed = candidates.filter((c) => stopped.has(c.candidate_key));
  const eligible = candidates.filter(
    (c) => inRole.has(c.candidate_key) && !stopped.has(c.candidate_key),
  );
  const missingEmail = eligible.filter((c) => !c.email);
  let withEmail = eligible.filter((c): c is typeof c & { email: string } => Boolean(c.email));
  // People the role's imported campaign already holds stay with it: that tool keeps emailing and
  // answering them, so this campaign never emails them as well.
  const history = await readBinding(prisma, context, historyKey(serverId, role.id));
  const earlierCampaign: string[] = [];
  if (withEmail.length && history?.binding.campaignId) {
    const listed = await rest("POST", "/leads/list", {
      campaign: history.binding.campaignId,
      contacts: withEmail.map((c) => c.email),
      limit: 100,
    });
    const held = new Set(
      (Array.isArray(listed.items) ? (listed.items as { email?: string | null }[]) : []).flatMap(
        (lead) => (lead.email ? [lead.email.toLowerCase()] : []),
      ),
    );
    withEmail = withEmail.filter((candidate) => {
      if (!held.has(candidate.email.toLowerCase())) return true;
      earlierCampaign.push(candidate.candidate_key);
      return false;
    });
  }
  const leads = { ...binding.leads };
  const already: string[] = [];
  let pending = withEmail;
  if (withEmail.length) {
    const listed = await rest("POST", "/leads/list", {
      campaign: binding.campaignId,
      contacts: withEmail.map((c) => c.email),
      limit: 100,
    });
    const items = (Array.isArray(listed.items) ? listed.items : []) as {
      id: string;
      email?: string | null;
    }[];
    pending = withEmail.filter((candidate) => {
      // Instantly stores lead emails case-insensitively; dedup the same way.
      const hit = items.find((lead) => lead.email?.toLowerCase() === candidate.email.toLowerCase());
      if (!hit) return true;
      leads[candidate.candidate_key] = {
        leadId: hit.id,
        email: candidate.email,
        ...(candidate.email_type ? { emailType: candidate.email_type } : {}),
      };
      already.push(candidate.candidate_key);
      return false;
    });
  }
  // People past the plan's limit on people contacted are not added; a person this account's
  // outreach already counts takes no more room. Two adds running at once can each see the same
  // room (the check cannot hold a lock across the mail service call), so a limit may be passed by
  // at most one batch.
  const plan = pending.length ? await accountPlan(prisma, context.userId) : null;
  const emailKey = (candidate: { email: string }) => candidate.email.toLowerCase();
  const counted = pending.length
    ? await alreadyContacted(prisma, context.userId, pending.map(emailKey))
    : new Set<string>();
  // Someone this account already has in another of its campaigns is skipped, so one person
  // never gets the same outreach twice; someone waiting here for the send card stays.
  const stagedHere = new Set(
    Object.values(binding.staged ?? {}).map((entry) => entry.email.toLowerCase()),
  );
  // ...unless the recruiter asked to email them for this role too (the send card names the role).
  const alsoHere = new Set(input.also_contacted_by_other_roles ?? []);
  const inOtherCampaign = pending.filter(
    (candidate) =>
      counted.has(emailKey(candidate)) &&
      !stagedHere.has(emailKey(candidate)) &&
      !alsoHere.has(candidate.candidate_key),
  );
  pending = pending.filter((candidate) => !inOtherCampaign.includes(candidate));
  const { kept, over: overPlan } = splitByPlanRoom(
    plan,
    "contactedPeople",
    pending,
    emailKey,
    counted,
  );
  pending = kept;
  // Someone already kept here for the send card stays kept; the send that names them adds them.
  pending = pending.filter((candidate) => {
    if (!stagedHere.has(emailKey(candidate))) return true;
    already.push(candidate.candidate_key);
    return false;
  });
  // A dry run (a send card before its confirmation) reports the same decisions and writes nothing.
  if (input.dry_run) {
    // Each as the card will read them after the add: a campaign not sending holds them as leads,
    // whose address the mail service stores lowercased; a sending one keeps them staged as given.
    const sending = pending.length
      ? (await rest("GET", `/campaigns/${binding.campaignId}`)).status === ACTIVE
      : false;
    return {
      dryRun: true,
      wouldAdd: pending.map(({ candidate_key: _key, email, email_type, ...fields }) => ({
        email: sending ? email : email.trim().toLowerCase(),
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => text(value))),
        ...(email_type ? { emailType: email_type } : {}),
      })),
      alreadyInCampaign: already,
      ...(inOtherCampaign.length ? { alreadyInOtherCampaign: inOtherCampaign.map((c) => c.candidate_key) } : {}),
      ...(earlierCampaign.length ? { inImportedCampaign: earlierCampaign } : {}),
      ...(overPlan.length ? { notAddedPlanLimit: overPlan.map((c) => c.candidate_key) } : {}),
      skippedMissingEmail: missingEmail.map((c) => c.candidate_key),
      notInRole: notInRole.map((c) => c.candidate_key),
      onHoldOrPassed: onHoldOrPassed.map((c) => c.candidate_key),
    };
  }
  const added: string[] = [];
  const staged = { ...binding.staged };
  const ready: string[] = [];
  let report: Record<string, unknown> | undefined;
  // Adding to a sending campaign would email them at once, so they wait for the send card.
  const live = pending.length ? await rest("GET", `/campaigns/${binding.campaignId}`) : undefined;
  const status = live?.status;
  const templated = isTemplated(live);
  if (status === ACTIVE || stage)
    for (const { candidate_key, email, email_type, ...fields } of pending) {
      staged[candidate_key] = {
        email,
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => text(value))),
        ...(email_type ? { emailType: email_type } : {}),
      };
      ready.push(candidate_key);
    }
  else if (pending.length) {
    await reopenFinished(rest, binding.campaignId, status);
    report = await rest("POST", "/leads/add", {
      campaign_id: binding.campaignId,
      skip_if_in_workspace: false,
      leads: pending.map((candidate) => newLead(candidate, (templated || followUpPositions(binding).length > 0) && binding)),
    });
    for (const created of (report.created_leads ?? []) as { index: number; id: string }[]) {
      const candidate = pending[created.index];
      if (!candidate || typeof created.id !== "string") continue;
      leads[candidate.candidate_key] = {
        leadId: created.id,
        email: candidate.email,
        ...(candidate.email_type ? { emailType: candidate.email_type } : {}),
      };
      added.push(candidate.candidate_key);
    }
  }
  await saveBinding(prisma, existing.row.id, {
    ...binding,
    leads,
    ...(Object.keys(staged).length ? { staged } : {}),
  });
  // Everyone now in or waiting for the role's email is on its shortlist, through the same write a
  // recruiter's page action uses; its outcome is a fact and never blocks the add.
  const inEmail = [...added, ...ready, ...already];
  const shortlist =
    inEmail.length && context.runId
      ? await shortlistRolePeopleForEmail(
          prisma,
          { spaceId: context.spaceId, userId: context.userId, email: "", isDeploymentOwner: false },
          { runId: context.runId, roleId: role.id, candidateKeys: inEmail },
        ).catch((error: unknown) => ({
          shortlisted: [] as string[],
          notShortlisted: inEmail,
          reason: error instanceof Error ? error.message : String(error),
        }))
      : undefined;
  return {
    campaignId: binding.campaignId,
    added,
    ...(shortlist ? { shortlist } : {}),
    ...(ready.length
      ? {
          readyToSend: ready,
          state: stage
            ? "Kept for the send card: they join the role's sending when a send that names them is confirmed. Nothing was sent."
            : "The campaign is already sending, so these people were not added and nothing was sent.",
        }
      : {}),
    alreadyInCampaign: already,
    ...(inOtherCampaign.length
      ? { alreadyInOtherCampaign: inOtherCampaign.map((c) => c.candidate_key) }
      : {}),
    ...(earlierCampaign.length
      ? {
          inImportedCampaign: earlierCampaign,
          inImportedCampaignNote:
            "These people are already in the role's imported campaign, which keeps emailing and answering them; they were not added here.",
        }
      : {}),
    ...(overPlan.length && plan
      ? {
          notAddedPlanLimit: overPlan.map((c) => c.candidate_key),
          peopleContactedLimit: planLimitFacts(plan, "contactedPeople"),
        }
      : {}),
    skippedMissingEmail: missingEmail.map((c) => c.candidate_key),
    notInRole: notInRole.map((c) => c.candidate_key),
    onHoldOrPassed: onHoldOrPassed.map((c) => c.candidate_key),
    notCreatedByProvider: pending
      .filter((c) => !added.includes(c.candidate_key) && !ready.includes(c.candidate_key))
      .map((c) => c.candidate_key),
    leads,
    ...(report ? { providerReport: report } : {}),
  };
}

/** Follow the provider's cursor even on short pages. Only reporting can use partial data. */
async function readCampaignPeople(
  read: (paging: {
    limit: number;
    starting_after?: string;
  }) => Promise<Record<string, unknown> | undefined>,
  allowPartial = false,
) {
  const people = new Map<string, Person>();
  const cursors = new Set<string>();
  let after: string | undefined;
  try {
    do {
      const page = await read({ limit: 100, ...(after ? { starting_after: after } : {}) });
      if (!Array.isArray(page?.items))
        throw new Error(
          `The campaign lead page had no items list. Its answer: ${providerAnswer(page)}`,
        );
      for (const row of page.items)
        for (const person of asPerson(row)) {
          const key = person.email.trim().toLowerCase();
          if (!people.get(key)?.contacted || person.contacted) people.set(key, person);
        }
      const next = page.next_starting_after;
      if (next == null || next === "") return { people: [...people.values()], complete: true };
      if (typeof next !== "string" || cursors.has(next))
        throw new Error(
          `The campaign lead page repeated or garbled its next cursor. Its answer: ${providerAnswer(next)}`,
        );
      cursors.add(next);
      after = next;
    } while (after);
  } catch (error) {
    if (!allowPartial || error instanceof IsolationError) throw error;
  }
  return { people: [...people.values()], complete: false };
}

function campaignPeople(rest: InstantlyRest, campaignId: string, allowPartial = false) {
  return readCampaignPeople(
    (paging) => rest("POST", "/leads/list", { campaign: campaignId, ...paging }),
    allowPartial,
  );
}

/** A write needs the whole campaign before deciding whom it affects. */
export async function allLeads(rest: InstantlyRest, campaignId: string) {
  return (await campaignPeople(rest, campaignId)).people;
}

function deliveryReceipt(people: Person[], expected: Iterable<string>) {
  const observed = new Set(people.map((p) => p.email.trim().toLowerCase()));
  return {
    emailed: people.filter((p) => p.contacted).map((p) => p.email),
    emailedAt: Object.fromEntries(
      people.flatMap((p) => (p.contactedAt ? [[p.email, p.contactedAt]] : [])),
    ),
    notEmailedYet: people.filter((p) => !p.contacted).map((p) => p.email),
    unconfirmed: [...expected].filter((email) => !observed.has(email.trim().toLowerCase())),
  };
}

/** The active role's binding when it is bound to this campaign. */
async function bindingOfCampaign(
  prisma: PrismaClient,
  context: AdapterContext,
  serverId: string,
  campaignId: string,
) {
  const roleId = await activeRoleId(prisma, context);
  const existing = roleId ? await readBinding(prisma, context, bindingKey(serverId, roleId)) : null;
  return existing?.binding.campaignId === campaignId ? existing : null;
}

/**
 * Sends exactly the planned recipients (see planSend): a draft loses the never-emailed people
 * nobody named, and is activated only after a re-read shows exactly the named people remain; a
 * sending campaign gets only the named staged people added. Nobody else is emailed by this call.
 */
/** A campaign paused here to be edited for a send is sent again when any later step fails. */
async function activateCampaign(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  input: z.output<typeof ActivateCampaignInput>,
  confirmedSenderRequired = false,
) {
  let paused: string | undefined;
  const tracked: InstantlyRest = async (method, path, body) => {
    const result = await rest(method, path, body);
    if (method === "POST" && path.endsWith("/pause")) paused = path.slice(0, -"/pause".length);
    if (method === "POST" && path.endsWith("/activate")) paused = undefined;
    return result;
  };
  // People the approved card showed as already getting a first email from another role.
  const repeats = new Map<string, string>();
  try {
    const result = await sendCampaign(
      prisma,
      tracked,
      context,
      serverId,
      input,
      confirmedSenderRequired,
      repeats,
    );
    return repeats.size
      ? { ...result, alreadyGetsFirstEmailFrom: Object.fromEntries(repeats) }
      : result;
  } catch (error) {
    if (paused) await rest("POST", `${paused}/activate`);
    throw error;
  }
}

async function sendCampaign(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  input: z.output<typeof ActivateCampaignInput>,
  confirmedSenderRequired: boolean,
  repeats: Map<string, string>,
) {
  if (!input.campaign_id && !(await activeRoleId(prisma, context)))
    throw new Error("This conversation has no linked role and no campaign_id was given.");
  const campaignId =
    input.campaign_id ??
    (await ensureRoleCampaign(prisma, rest, context, serverId, {}))
      .campaignId!;
  let campaign = await rest("GET", `/campaigns/${campaignId}`);
  const bound = await bindingOfCampaign(prisma, context, serverId, campaignId);
  if (bound && (await applyHeldHours(prisma, rest, bound, campaign)))
    campaign = await rest("GET", `/campaigns/${campaignId}`);
  if (confirmedSenderRequired) {
    let senders = Array.isArray(campaign.email_list) ? campaign.email_list : [];
    if (!senders.length && bound?.binding.eaccount) {
      await requireSendingMailboxReady(prisma, rest, context, bound.binding.eaccount);
      await rest("PATCH", `/campaigns/${campaignId}`, { email_list: [bound.binding.eaccount] });
      campaign = await rest("GET", `/campaigns/${campaignId}`);
      senders = Array.isArray(campaign.email_list) ? campaign.email_list : [];
      if (senders.length !== 1 || senders[0] !== bound.binding.eaccount)
        throw new Error("The confirmed sending address was not saved for this role.");
    }
    if (!senders.length) {
      // No role address yet: any ready address of the account carries the approved send.
      campaign = await spreadOverAccountSenders(prisma, rest, context, campaign);
      senders = Array.isArray(campaign.email_list) ? campaign.email_list : [];
    }
    if (!senders.length || senders.some((email) => typeof email !== "string"))
      throw new Error("Choose this account's confirmed sending address before sending.");
    for (const email of senders)
      await requireSendingMailboxReady(prisma, rest, context, String(email));
  }
  // The mail service holds a campaign with no mailbox as "no sending accounts available" forever.
  if (!Array.isArray(campaign.email_list) || !campaign.email_list.length)
    throw new Error(
      "Nothing was sent: this campaign has no sending mailbox, so the mail service would hold it.",
    );
  if (!firstEmail(campaign))
    throw new Error("Nothing was sent: this role has no email saved yet.");
  const leads = await allLeads(rest, campaignId);
  const templated = isTemplated(campaign);
  campaign = { ...campaign, sendingToday: await sendingToday(rest, campaign.email_list) };
  if (context.sendNowRevision) {
    // A change made while the dialog was open cannot pass the same lock as a sequence edit.
    const display = activationDisplay(campaign, leads, null, null, undefined, true, []);
    if (queuedEmailPreview(campaignId, display).revision !== context.sendNowRevision)
      throw new Error("The queued emails changed. Review them again before sending.");
  }
  if (confirmedSenderRequired) {
    // Approval covers people, emails and timing; which of the account's addresses carry them is ours.
    const spread = await spreadOverAccountSenders(prisma, rest, context, campaign);
    if (spread !== campaign)
      campaign = { ...spread, sendingToday: await sendingToday(rest, spread.email_list) };
  }
  const plan = planSend(
    campaign,
    leads,
    stagedPeople(bound?.binding),
    input.recipients,
    templated,
    bound?.binding,
    input.send_now === true,
  );
  if ("refusal" in plan) throw new Error(plan.refusal);
  if (confirmedSenderRequired)
    campaign = await addSendersForToday(prisma, rest, context, serverId, campaign, plan.recipients.length);
  // Nobody stopped, on hold or passed is emailed, whatever the card said when it was shown.
  const stops = await outreachStops(
    prisma,
    context,
    await activeRoleId(prisma, context),
    plan.recipients.map((person) => person.email),
  );
  if (stops.size) throw new Error(outreachStopRefusal(stops, true));
  const elsewhere = await sendingElsewhere(prisma, (id) => rest("GET", `/campaigns/${id}`), {
    spaceId: context.spaceId,
    serverId,
    campaignId,
    emails: plan.recipients.map((person) => person.email),
  });
  // allowed-gate: send-confirmation — the send card lists them and its confirmation sets resend.
  if (elsewhere.size && input.resend !== true)
    throw new Error(
      `Nothing was sent: ${[...elsewhere].map(([email, name]) => `${email} already gets a first email from ${name}`).join("; ")}, another of this account's roles, which is sending or has sent.`,
    );
  for (const [email, name] of elsewhere) repeats.set(email, name);
  // The approved card showed each lead's saved email: the mail service holds exactly that first.
  if (templated && plan.send === "activate")
    for (const person of plan.recipients) {
      const saved = savedVariables(bound?.binding, person);
      if (person.id && saved && !isDeepStrictEqual(person.saved, saved))
        await rest("PATCH", `/leads/${person.id}`, { custom_variables: saved });
    }
  // An ordinary confirmation authorizes sending within the saved provider schedule. Old
  // bindings did not distinguish a chosen weekday window from the previous default.
  let resume = false;
  const window = nextSendWindow(campaign);
  const widen = (plan.send === "now" || input.send_now === true) && window && !window.now;
  // A send-now, or starting a campaign for a few people, shortens the gap between emails to a
  // minute so they go out together instead of one every ten minutes. A campaign already sending
  // is not paused just for that: pausing can restart the provider's pickup for everyone queued.
  const hurry =
    emailGap(campaign) > FASTEST_GAP &&
    (plan.send === "now" ||
      (campaign.status !== ACTIVE && plan.recipients.length <= FEW_RECIPIENTS));
  if (widen || hurry) {
    const zone = (
      campaign.campaign_schedule as { schedules?: { timezone?: unknown }[] } | undefined
    )?.schedules?.[0]?.timezone;
    if (campaign.status === ACTIVE) {
      await rest("POST", `/campaigns/${campaignId}/pause`);
      resume = true;
    }
    try {
      await rest("PATCH", `/campaigns/${campaignId}`, {
        ...(widen
          ? {
              campaign_schedule: campaignSchedule(
                "any_time",
                typeof zone === "string" ? zone : "America/Chicago",
              ),
            }
          : {}),
        ...(hurry ? { email_gap: FASTEST_GAP, random_wait_max: FASTEST_GAP } : {}),
      });
    } catch (error) {
      if (resume) await rest("POST", `/campaigns/${campaignId}/activate`);
      throw error;
    }
    campaign = {
      ...(await rest("GET", `/campaigns/${campaignId}`)),
      sendingToday: campaign.sendingToday,
    };
    if (widen && bound) {
      // The role's hours come back once these emails have gone out, so follow-ups keep them
      // (maintainer 12-20 01:16: the hours hold what nobody timed; op-set 12-20: they stayed open).
      const hours = bound.binding.sendHours ?? CANDIDATE_WEEKDAYS;
      bound.binding = {
        ...bound.binding,
        sentNow: withSentNow(bound.binding.sentNow ?? [], plan.recipients.map((person) => person.email)),
        ...(!bound.binding.heldHours && hours !== "any_time"
          ? { heldHours: { hours, ...(typeof zone === "string" ? { timezone: zone } : {}) } }
          : {}),
      };
      await saveBinding(prisma, bound.row.id, bound.binding);
    }
  }
  const sendingMailbox = Array.isArray(campaign.email_list) ? campaign.email_list : [];
  const delivery = async (recipients: string[]) => {
    // Activation/enrollment can send immediately. Read exactly the approved people after the
    // write; an unavailable receipt cannot undo the write or safely authorize another send.
    const { people: leads } = await campaignPeople(rest, campaignId, true);
    const matches = leads.filter((lead) =>
      recipients.some((email) => sameAddress(email, lead.email)),
    );
    const waiting = matches.filter((person) => !person.contacted);
    const receipt = deliveryReceipt(matches, recipients);
    const { notEmailedYet: pending, unconfirmed: missing } = receipt;
    const deliveryState = (remaining: string) =>
      receipt.emailed.length
        ? { delivery: "partially_sent", remainingDelivery: remaining }
        : { delivery: remaining };
    if (!pending.length)
      return {
        ...receipt,
        ...(missing.length || !matches.length
          ? deliveryState("unconfirmed")
          : { delivery: "sent" }),
      };
    const later = nextSendWindow(campaign);
    if (later && !later.now)
      return {
        ...receipt,
        ...deliveryState("scheduled"),
        firstEmailAt: later.at,
        state: `The recipients in notEmailedYet are waiting for the sending hours the recruiter chose (${describeSchedule(campaign)}); their first email goes out ${later.local}.`,
      };
    const held = await sendingHeld(rest, campaignId);
    const mailbox = sendingMailbox.join(", ");
    return held
      ? {
          ...receipt,
          ...deliveryState("held"),
          mailServiceSays: held,
          state: `The mail service is holding the recipients in notEmailedYet: "${held.message}"${mailbox ? ` (it sends from ${mailbox})` : ""}${held.nextOpenAt ? `, and it next opens at ${held.nextOpenAt}` : ""}${MAILBOX_BLOCKED.has(held.status) ? "; that sending mailbox cannot send until it is fixed" : ""}.`,
        }
      : {
          ...receipt,
          ...deliveryState("on_its_way"),
          state: `The recipients in notEmailedYet are ${queuePace(campaign, pending.length, firstQueued(waiting))}.`,
        };
  };
  const recipients = plan.recipients.map((person) => person.email);
  if (plan.send === "now") {
    if (resume) await rest("POST", `/campaigns/${campaignId}/activate`);
    return { sendingNow: true, campaignId, recipients, ...(await delivery(recipients)) };
  }
  const save = async (binding: RoleBinding) => {
    if (bound) await saveBinding(prisma, bound.row.id, binding);
  };
  if (plan.send === "enroll") {
    // Adding a lead to a sending campaign sends to that lead; nobody else is touched.
    let report: Record<string, unknown>;
    try {
      report = await rest("POST", "/leads/add", {
        campaign_id: campaignId,
        skip_if_in_workspace: false,
        leads: plan.recipients.map((person) =>
          newLead(person, (templated || followUpPositions(bound?.binding).length > 0) && bound?.binding),
        ),
      });
    } finally {
      if (resume) await rest("POST", `/campaigns/${campaignId}/activate`);
    }
    const sent: string[] = [];
    if (bound) {
      const binding = { ...bound.binding, leads: { ...bound.binding.leads } };
      const staged = { ...binding.staged };
      for (const created of (report.created_leads ?? []) as { index: number; id: string }[]) {
        const person = plan.recipients[created.index];
        if (!person || typeof created.id !== "string") continue;
        sent.push(person.email);
        for (const [key, entry] of Object.entries(staged))
          if (sameAddress(entry.email, person.email)) {
            binding.leads[key] = {
              leadId: created.id,
              email: entry.email,
              ...(entry.emailType ? { emailType: entry.emailType } : {}),
            };
            delete staged[key];
          }
      }
      await save({ ...binding, staged });
    } else
      for (const created of (report.created_leads ?? []) as { index: number }[])
        if (plan.recipients[created.index]) sent.push(plan.recipients[created.index]!.email);
    const receipt = await delivery(sent);
    return {
      queued: receipt.notEmailedYet.length > 0,
      campaignId,
      sendingMailbox,
      recipients: sent,
      ...receipt,
      notCreatedByProvider: plan.recipients
        .filter((person) => !sent.includes(person.email))
        .map((person) => person.email),
    };
  }
  // People kept for this send (staged, or added on this card's confirmation) join it now.
  const joining = plan.recipients.filter((person) => !leads.includes(person));
  if (joining.length) {
    const report = await rest("POST", "/leads/add", {
      campaign_id: campaignId,
      skip_if_in_workspace: false,
      leads: joining.map((person) =>
        newLead(person, (templated || followUpPositions(bound?.binding).length > 0) && bound?.binding),
      ),
    });
    if (bound) {
      const binding = { ...bound.binding, leads: { ...bound.binding.leads } };
      const staged = { ...binding.staged };
      for (const created of (report.created_leads ?? []) as { index: number; id: string }[]) {
        const person = joining[created.index];
        if (!person || typeof created.id !== "string") continue;
        for (const [key, entry] of Object.entries(staged))
          if (sameAddress(entry.email, person.email)) {
            binding.leads[key] = { leadId: created.id, email: entry.email, ...(entry.emailType ? { emailType: entry.emailType } : {}) };
            delete staged[key];
          }
      }
      bound.binding = { ...binding, staged };
      await save(bound.binding);
    }
  }
  if (plan.remove.length) {
    const removed: string[] = [];
    try {
      for (const lead of plan.remove) {
        if (!lead.id) throw new Error(`No lead id for ${lead.email}; nothing was sent`);
        await rest("DELETE", `/leads/${lead.id}`);
        removed.push(lead.email);
      }
    } finally {
      // Taken out of the campaign and the role's lead map, so a later send adds them again.
      if (bound && removed.length)
        await save({
          ...bound.binding,
          leads: Object.fromEntries(
            Object.entries(bound.binding.leads).filter(
              ([, lead]) => !removed.some((email) => sameAddress(email, lead.email)),
            ),
          ),
        });
    }
    const remaining = await allLeads(rest, campaignId);
    const exact =
      remaining.length === plan.recipients.length &&
      remaining.every((lead) => plan.recipients.some((p) => sameAddress(p.email, lead.email)));
    if (!exact)
      throw new Error(
        "The campaign's people changed while preparing the send, so nothing was sent",
      );
  }
  const activated = await rest("POST", `/campaigns/${campaignId}/activate`);
  // The provider echoes the campaign, whose email_list is the sending mailbox, not recipients.
  return {
    activated: true,
    campaignId,
    sendingMailbox: Array.isArray(activated.email_list) ? activated.email_list : sendingMailbox,
    recipients,
    ...(await delivery(recipients)),
  };
}

/** A paused campaign emails nobody until it is activated again. */
const PAUSED_STATE =
  "Paused: nobody still waiting is emailed while it stays paused; anyone not emailed yet did not get it.";
async function leadDelivery(
  rest: InstantlyRest,
  campaign: Record<string, unknown>,
  approved: Iterable<string>,
) {
  const mailbox = Array.isArray(campaign.email_list) ? campaign.email_list.join(", ") : "";
  const { people, complete } = await campaignPeople(rest, String(campaign.id), true);
  const receipt = deliveryReceipt(people, approved);
  const waiting = people.filter((person) => !person.contacted);
  const queued = receipt.notEmailedYet;
  const window = campaign.status === ACTIVE && queued.length ? nextSendWindow(campaign) : null;
  const status = window?.now ? await sendingHeld(rest, String(campaign.id)) : null;
  const held = status ? { ...status, ...(mailbox ? { mailbox } : {}) } : null;
  return {
    recipients: [...people.map((p) => p.email), ...receipt.unconfirmed],
    ...receipt,
    deliveryReadComplete: complete,
    ...(isTemplated(campaign) ? { firstEmails: ownFirstEmails(people) } : {}),
    ...(window ? { firstEmailGoesOut: window.now ? "now" : window.local } : {}),
    ...(held ? { mailServiceSays: held } : {}),
    ...(held
      ? {
          state: `The people not emailed yet are not being sent right now: the mail service says "${held.message}"${held.mailbox ? ` (it sends from ${held.mailbox})` : ""}${held.nextOpenAt ? `, and it next opens at ${held.nextOpenAt}` : ""}.`,
        }
      : window && !window.now
        ? {
            state: `The people not emailed yet are waiting for the sending hours, not failed; their first email goes out ${window.local}.`,
          }
        : window
          ? {
              state: `The people not emailed yet are going out now, not failed: they are ${queuePace(campaign, queued.length, firstQueued(waiting))}.${receipt.emailed.length || receipt.unconfirmed.length || !complete ? "" : " None of them has been emailed yet."}`,
            }
          : campaign.status === PAUSED && queued.length
            ? { state: PAUSED_STATE }
            : {}),
  };
}

/**
 * Why the mail service is not sending an active campaign, from its own sending-status read, or
 * null when it says it is sending or cannot say. Staging 11-20: three confirmed one-person sends
 * sat unsent for over two hours while the reply promised an hour.
 */
async function sendingHeld(rest: InstantlyRest, campaignId: string) {
  const read = await rest("GET", `/campaigns/${campaignId}/sending-status`).catch(() => null);
  const summary = read?.summary as Record<string, unknown> | null | undefined;
  const diagnostics = read?.diagnostics as Record<string, unknown> | null | undefined;
  const status = typeof summary?.status === "string" ? summary.status : diagnostics?.status;
  // Normal moments of a sending campaign, not holds: just after people are added it reports
  // no leads ready until it picks them up (staging 11-21, read two minutes after a send).
  if (typeof status !== "string" || STILL_SENDING.has(status)) return null;
  // Which mailboxes cannot send and why, so "no sending accounts available" names the cause.
  const accounts = diagnostics?.accounts_summary as Record<string, unknown> | undefined;
  const unavailable = Object.entries(
    (accounts?.unavailable as Record<string, unknown> | undefined) ?? {},
  ).flatMap(([why, count]) =>
    typeof count === "number" && count > 0 ? [`${count} ${why.replaceAll("_", " ")}`] : [],
  );
  const said =
    typeof summary?.status_message === "string"
      ? summary.status_message
      : status.replaceAll("_", " ");
  return {
    status,
    message:
      typeof accounts?.total_connected === "number"
        ? `${said} (${accounts.available ?? 0} of ${accounts.total_connected} sending mailboxes available${unavailable.length ? `; ${unavailable.join(", ")}` : ""})`
        : said,
    ...(typeof diagnostics?.next_open_at === "string"
      ? { nextOpenAt: diagnostics.next_open_at }
      : {}),
  };
}

const STILL_SENDING = new Set([
  "healthy",
  "waiting_for_leads",
  "follow_up_delay_not_met",
  "campaign_running_subsequences",
]);
/** Statuses that mean the campaign's mailbox cannot send, whatever the schedule says. */
const MAILBOX_BLOCKED = new Set([
  "no_accounts_available",
  "all_accounts_unhealthy",
  "campaign_accounts_unhealthy",
  "campaign_account_suspended",
]);

/**
 * A draft whose people another of this account's campaigns is sending: the send went out from
 * that one, so this draft says nothing about it. Staging 11-21: a denied one-off draft was read
 * after the role's campaign sent, and Kruit told the recruiter the email was still a draft.
 */
async function sentFromAnotherCampaign(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  campaign: Record<string, unknown>,
  delivery: { notEmailedYet: string[] },
) {
  if (campaign.status !== DRAFT || !delivery.notEmailedYet.length) return {};
  const elsewhere = await sendingElsewhere(prisma, (id) => rest("GET", `/campaigns/${id}`), {
    spaceId: context.spaceId,
    serverId,
    campaignId: String(campaign.id),
    emails: delivery.notEmailedYet,
  }).catch(() => new Map<string, string>());
  if (!elsewhere.size) return {};
  return {
    sentFrom: Object.fromEntries(elsewhere),
    state: `This role's email is an unsent draft, not the send: ${[...elsewhere].map(([email, name]) => `${email} is emailed from "${name}"`).join("; ")}.`,
  };
}

function draftDelivery(campaign: Record<string, unknown>) {
  const schedules = (
    campaign.campaign_schedule as { schedules?: Record<string, unknown>[] } | undefined
  )?.schedules;
  const schedule = schedules?.length === 1 ? schedules[0] : undefined;
  const timezone = typeof schedule?.timezone === "string" ? schedule.timezone : null;
  const hours = timezone
    ? ((["weekdays_9_to_5", "any_time"] as const).find(
        (hours) =>
          isDeepStrictEqual(
            schedule?.timing,
            campaignSchedule(hours, timezone).schedules[0]!.timing,
          ) &&
          isDeepStrictEqual(schedule?.days, campaignSchedule(hours, timezone).schedules[0]!.days),
      ) ?? null)
    : null;
  return { timezone, hours };
}

/** An unsent email this writer cannot edit in place; saving the whole email replaces it. */
const RESAVE_DRAFT =
  "This writer cannot edit this unsent email in place; saving the whole new email as steps replaces the draft.";

function editableDraft(campaign: Record<string, unknown>) {
  const list = campaign.sequences;
  if (list == null || (Array.isArray(list) && list.length === 0)) return true;
  if (!Array.isArray(list) || list.length !== 1 || isTemplated(campaign)) return false;
  const steps = (list[0] as { steps?: unknown })?.steps;
  return (
    Array.isArray(steps) &&
    steps.every(
      (step) =>
        step?.type === "email" &&
        step.delay_unit === "days" &&
        Number.isInteger(step.delay) &&
        step.delay >= 0 &&
        step.delay <= 366 &&
        Array.isArray(step.variants) &&
        step.variants.length === 1 &&
        typeof step.variants[0]?.subject === "string" &&
        typeof step.variants[0]?.body === "string" &&
        // Only the plain paragraphs this writer can reproduce are editable; preserve rich drafts.
        bodyHtml(htmlToPlainText(step.variants[0].body)) === step.variants[0].body,
    )
  );
}

/** Verify only supplied configuration; provider metadata is not part of the write. */
function requireSavedConfiguration(
  campaign: Record<string, unknown>,
  expected: Record<string, unknown>,
) {
  if (Object.entries(expected).some(([key, value]) => !isDeepStrictEqual(campaign[key], value)))
    throw new Error(
      "The saved configuration does not match the requested changes. Reopen the emails to review them.",
    );
}

/** Hash only editable configuration, not telemetry or provider timestamps. */
export function sequenceConfigurationRevision(campaign: Record<string, unknown>) {
  return createHash("sha256")
    .update(
      stableJsonValue(
        Object.fromEntries(
          ["name", "sequences", "campaign_schedule", "email_list", "stop_on_reply"].map((key) => [
            key,
            campaign[key] ?? null,
          ]),
        ),
      ),
    )
    .digest("hex");
}

/** The role's one bound campaign (maintainer 12-18: one set of emails per role). */
async function roleDraftBinding(
  prisma: PrismaClient,
  context: AdapterContext,
  serverId: string,
  roleId: string,
) {
  return readBinding(prisma, context, bindingKey(serverId, roleId));
}

async function roleDraft(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  args: z.output<typeof ReadRoleDraftInput>,
) {
  const role = await requireRole(prisma, context, args.role_id);
  const existing = await roleDraftBinding(prisma, context, serverId, role.id);
  if (args.campaign_id && args.campaign_id !== existing?.binding.campaignId)
    throw new IsolationError();
  const observedAt = new Date().toISOString();
  if (existing)
    context.onRecruitingCampaignRead?.({
      roleId: role.id,
      campaignId: existing.binding.campaignId,
      observedAt,
    });
  // All reads at once: the drafts page waited for one after the other (stage 12-18). The person
  // the page fills the emails in for is a side read: when it fails the emails show as written.
  const [campaign, accounts, example] = await Promise.all([
    existing ? rest("GET", `/campaigns/${existing.binding.campaignId}`) : null,
    rest("GET", "/accounts?limit=100"),
    existing
      ? rolePreviewPerson(rest, existing.binding.campaignId, existing.binding).catch(() => undefined)
      : undefined,
  ]);
  const mailboxes = (Array.isArray(accounts.items) ? accounts.items : []).flatMap((item) =>
    typeof item?.email === "string" ? [item.email as string] : [],
  );
  for (const sender of await confirmedSendingMailboxes(prisma, context))
    if (!mailboxes.includes(sender.email)) mailboxes.push(sender.email);
  // The role's one set of emails (maintainer 12-18: one set per role, no picking among others).
  const campaigns =
    existing && campaign
      ? [
          {
            id: existing.binding.campaignId,
            name: typeof campaign.name === "string" ? campaign.name : role.title,
          },
        ]
      : [];
  if (!campaign) {
    // The email ensure_role_campaign saved for the role before a mailbox existed: staging 11-14,
    // it was saved three times while this read kept saying nothing was saved.
    const savedEmail = await savedRoleEmail(
      prisma,
      context,
      `${bindingKey(serverId, role.id)}:email`,
    );
    return {
      roleId: role.id,
      roleTitle: role.title,
      mailboxes,
      campaigns,
      campaign: null,
      ...(savedEmail?.length ? { savedEmail } : {}),
    };
  }
  const { timezone, hours } = draftDelivery(campaign);
  const raw = Array.isArray(campaign.sequences) ? campaign.sequences : [];
  // The page reads the role's emails the way the agent reads them back (savedRoleEmails): a first
  // step that reads each person's own email shows the role's saved one (stage 12-18: the page was
  // read-only and showed the provider's fields instead).
  const templated = isTemplated(campaign);
  const rawSteps = (raw[0]?.steps ?? []) as { variants: { subject: string; body: string }[]; delay: number }[];
  const waits = daysBeforeSteps(rawSteps);
  const steps = editableDraft(campaign)
    ? rawSteps.map((step, index) => ({
        subject: step.variants[0]!.subject,
        body: htmlToPlainText(step.variants[0]!.body),
        delay_days: waits[index]!,
      }))
    : templated
      ? savedRoleEmails(campaign, existing!.binding).map((email) => ({
          subject: email.subject,
          body: email.body,
          delay_days: email.daysAfter ?? 0,
        }))
      : [];
  return {
    roleId: role.id,
    roleTitle: role.title,
    sourceRevision: context.recruitingCampaignSourceRevision,
    observedAt,
    mailboxes,
    campaigns,
    ...(example ? { example } : {}),
    campaign: {
      id: existing!.binding.campaignId,
      ...(existing!.binding.drafts && {
        recipientEmails: Object.entries(existing!.binding.drafts).flatMap(([email, draft]) =>
          typeof draft?.subject === "string" && typeof draft.body === "string" && z.email().safeParse(email).success
            ? [{ email, subject: draft.subject, body: draft.body }] : [],
        ),
      }),
      name: String(campaign.name ?? role.title),
      status: campaign.status,
      revision: sequenceConfigurationRevision(campaign),
      observedDetails: campaignObservedDetails(campaign),
      stopOnReply: typeof campaign.stop_on_reply === "boolean" ? campaign.stop_on_reply : null,
      // The role's one set of emails, edited on the page in any state: once sending, the page's
      // save is change_role_emails after the recruiter confirms (recruiting-sequences.ts).
      // The page edits only the emails: the sending schedule and mailbox stay as saved.
      editable: editableDraft(campaign) || (templated && steps.length > 0),
      eaccount:
        Array.isArray(campaign.email_list) && campaign.email_list.length === 1
          ? campaign.email_list[0]
          : null,
      steps,
      timezone,
      send_hours: hours,
    },
    // Deny play 11-21: a per-person draft read as not editable, so a new subject was put on the
    // role's title and the recruiter was told the email's subject cannot change.
    ...(campaign.status === DRAFT && !editableDraft(campaign) ? { state: RESAVE_DRAFT } : {}),
  };
}

export async function runInstantlyWrite(
  prisma: PrismaClient,
  accountRest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  toolName: string,
  args: unknown,
  /** Set on the shared account: the campaigns and senders this connection owns. */
  owned?: OwnedInstantly,
  afterSenderSetup?: () => void,
): Promise<unknown> {
  // On the shared account a role's campaign comes only from ensure_role_campaign.
  if (owned && toolName === "native_instantly_create_campaign")
    throw new Error("Not created: a role's campaign comes only from ensure_role_campaign");
  // Mailboxes the owner assigned become this account's on its first mail call of any kind, so a
  // reply in a thread one of them already holds works as well as a new send.
  if (owned && toolName !== "native_instantly_ensure_sender") {
    const adopted = await adoptAssignedSenders(prisma, accountRest, context, serverId);
    if (adopted.length)
      owned = { ...owned, mailboxes: new Set([...owned.mailboxes, ...adopted.map(mailboxKey)]) };
  }
  if (
    owned &&
    !owned.mailboxes.size &&
    (toolName === "native_instantly_ensure_role_campaign" ||
      toolName === "native_instantly_add_shortlist_leads")
  ) {
    const adopted = await adoptLegacySender(prisma, accountRest, context, serverId);
    if (adopted) owned = { ...owned, mailboxes: new Set([mailboxKey(adopted)]) };
  }
  afterSenderSetup?.();
  const rest = owned ? ownedInstantlyRest(accountRest, owned) : accountRest;
  switch (toolName) {
    case "native_instantly_ensure_sender":
      return ensureSendingIdentity(prisma, accountRest, context, serverId, args);
    case "native_instantly_get_role_draft":
      return roleDraft(prisma, rest, context, serverId, ReadRoleDraftInput.parse(args));
    case "native_instantly_create_campaign": {
      const input = CreateCampaignInput.parse(args);
      const campaign = await createCampaign(rest, input);
      await bindCreatedCampaign(prisma, context, serverId, campaign, input.eaccount);
      return campaign;
    }
    case "native_instantly_add_leads": {
      const input = AddLeadsInput.parse(args);
      await requireEnrollable(rest, input.campaign_id);
      return rest("POST", "/leads/add", input);
    }
    case "native_instantly_list_leads": {
      const input = ListLeadsInput.parse(args);
      if (!input.campaign_id && !input.email) throw new Error("Pass campaign_id and/or email");
      return rest("POST", "/leads/list", {
        ...(input.campaign_id ? { campaign: input.campaign_id } : {}),
        ...(input.email ? { contacts: [input.email] } : {}),
        limit: input.limit,
        ...(input.starting_after ? { starting_after: input.starting_after } : {}),
      });
    }
    case "native_instantly_get_campaign_analytics": {
      const observedAt = new Date().toISOString();
      return {
        ...(await rest(
          "GET",
          `/campaigns/analytics/overview?id=${CampaignIdInput.parse(args).campaign_id}`,
        )),
        observedAt,
      };
    }
    case "native_instantly_get_campaign": {
      const observedAt = new Date().toISOString();
      const read = await rest("GET", `/campaigns/${CampaignIdInput.parse(args).campaign_id}`);
      const senders = Array.isArray(read.email_list) ? read.email_list : [];
      const today = read.status === ACTIVE ? await sendingToday(rest, senders) : null;
      const campaign = today ? { ...read, sendingToday: today } : read;
      const binding =
        owned && !senders.length
          ? await bindingOfCampaign(prisma, context, serverId, String(campaign.id))
          : null;
      const mailbox = typeof senders[0] === "string" ? senders[0] : binding?.binding.eaccount;
      const copy = (binding ?? (await bindingOfCampaign(prisma, context, serverId, String(campaign.id))))?.binding;
      const senderState =
        owned && mailbox ? await sendingMailboxState(accountRest, mailbox) : undefined;
      const approved = owned ? await confirmedRecipients(prisma, context, String(campaign.id)) : [];
      const delivery = await leadDelivery(rest, campaign, approved);
      return {
        id: campaign.id,
        observedAt,
        name: campaign.name,
        status: campaign.status,
        stop_on_reply: campaign.stop_on_reply,
        email_gap: campaign.email_gap,
        // email_list is the sending mailbox; recipients are the leads.
        sendingMailbox: campaign.email_list,
        ...(senderState ? { senderState } : {}),
        ...(today ? { sendingToday: today } : {}),
        ...delivery,
        ...(owned
          ? await confirmedSends(prisma, context, String(campaign.id)).catch(() => ({}))
          : {}),
        ...(await sentFromAnotherCampaign(prisma, rest, context, serverId, campaign, delivery)),
        campaign_schedule: campaign.campaign_schedule,
        sendSchedule: describeSchedule(campaign),
        ...(copy?.heldHours
          ? {
              sendScheduleOnceSentNowHaveGone: describeSchedule({
                campaign_schedule: campaignSchedule(
                  copy.heldHours.hours,
                  copy.heldHours.timezone ?? "America/Chicago",
                ),
              }),
            }
          : {}),
        ...namedFollowUpSteps(
          isTemplated(campaign) ? ownEmailSequences(campaign.sequences) : campaign.sequences,
          copy,
        ),
      };
    }
    case "native_instantly_update_lead_interest":
      return rest("POST", "/leads/update-interest-status", UpdateLeadInterestInput.parse(args));
    case "native_instantly_activate_campaign": {
      // A send and a save to the same role's campaign never interleave (sim 11-14: an email saved
      // while the card waited went out 0.25 s later in place of the one the card showed).
      const input = ActivateCampaignInput.parse(args);
      const lock = roleLock(context, serverId, (await activeRoleId(prisma, context)) ?? "");
      if (owned?.enableReplyPush) {
        // Subscription registration takes its own cross-process lock. Complete it before reserving a send lock.
        const campaignId =
          input.campaign_id ??
          (
            await oneAtATime(prisma, lock, () =>
              ensureRoleCampaign(prisma, rest, context, serverId, { timezone: "America/Chicago" }),
            )
          ).campaignId;
        if (!campaignId) throw new Error("This role has no email set up for sending yet.");
        // Verify ownership with the same scoped read used by the actual send before registering any callback.
        await rest("GET", `/campaigns/${campaignId}`);
        await owned.enableReplyPush(campaignId);
        input.campaign_id = campaignId;
      }
      // Sends of different roles one at a time too, so each sees what the other already sent.
      return oneAtATime(prisma, [lock, ["instantly-send", context.spaceId, serverId]], () =>
        activateCampaign(prisma, rest, context, serverId, input, Boolean(owned)),
      );
    }
    case "native_instantly_pause_campaign": {
      const input = PauseCampaignInput.parse(args);
      const { email } = input;
      if (email) {
        const roleId = input.scope === "role" ? (await requireRole(prisma, context, input.role_id)).id : undefined;
        if (roleId && input.follow_ups_only && !input.allow_again) {
          const queued = await stopAfterFirstEmail(prisma, rest, context, serverId, roleId, email);
          if (queued) return queued;
        }
        const { role_id: _role, follow_ups_only: _followUps, ...stop } = input;
        const stopped = await stopContact(prisma, rest, context, serverId, { ...stop, email }, owned?.campaigns, roleId);
        if (roleId) await forgetStopAfterFirst(prisma, context, bindingKey(serverId, roleId), email);
        return stopped;
      }
      return {
        ...(await rest("POST", `/campaigns/${input.campaign_id}/pause`)),
        state: PAUSED_STATE,
      };
    }
    case "native_instantly_get_email": {
      const input = EmailIdInput.parse(args);
      const original = await readEmail(rest, input.id);
      if (!input.check_sender) return original;
      let error: MailReplyErrorCode | undefined;
      if (owned) {
        try {
          await requireReplySendingMailboxReady(
            prisma,
            accountRest,
            context,
            serverId,
            original,
            String(original.eaccount ?? ""),
          );
        } catch (cause) {
          error = cause instanceof MailReplySendingError ? cause.code : "sender_unavailable";
        }
      }
      return { ...original, replySenderCheck: { ready: !error, ...(error ? { error } : {}) } };
    }
    case "native_instantly_reply_to_email": {
      const input = ReplyToEmailInput.parse(args);
      if (!owned) return replyToEmail(rest, input);
      const original = await readEmail(rest, input.reply_to_uuid);
      const mailbox = input.eaccount ?? String(original.eaccount ?? "");
      await requireReplySendingMailboxReady(
        prisma,
        accountRest,
        context,
        serverId,
        original,
        mailbox,
      );
      const scopedReply = ownedInstantlyRest(accountRest, {
        campaigns: owned.campaigns,
        mailboxes: new Set([...owned.mailboxes, mailboxKey(mailbox)]),
      });
      return replyToEmail(scopedReply, input, (email, currentOriginal) =>
        requireReplySendingMailboxReady(
          prisma,
          accountRest,
          context,
          serverId,
          currentOriginal,
          email,
        ),
      );
    }
    case "native_instantly_send_test_email":
      return sendTestEmails(rest, args);
    case "native_instantly_email_interview_guests":
      return sendInterviewGuestEmail(prisma, rest, context, args, {
        ready: (from) => requireOwnMailbox(rest, from),
        html: bodyHtml,
      });
    case "native_instantly_change_role_emails": {
      const input = ChangeRoleEmailsInput.parse(args);
      const lock = roleLock(
        context,
        serverId,
        input.role_id ?? (await activeRoleId(prisma, context)) ?? "",
      );
      return oneAtATime(prisma, lock, () =>
        ensureRoleCampaign(
          prisma,
          rest,
          context,
          serverId,
          EnsureRoleCampaignInput.parse({
            role_id: input.role_id,
            steps: input.steps,
            ...(input.recipients ? { recipients: input.recipients, step_number: input.step_number } : {}),
          }),
          undefined,
          true,
        ),
      );
    }
    case "native_instantly_ensure_role_campaign": {
      const input = EnsureRoleCampaignInput.parse(args);
      // Agents call this in parallel (sim 11-14: three at once); the role's campaign is made and
      // bound by one call at a time, and the others then find it.
      const lock = roleLock(
        context,
        serverId,
        input.role_id ?? (await activeRoleId(prisma, context)) ?? "",
      );
      const ensure = () => ensureRoleCampaign(prisma, rest, context, serverId, input);
      return oneAtATime(prisma, lock, ensure).catch(async (error: unknown) => {
        // No mailbox yet: the role's saved email is still there to show.
        if (!(error instanceof NoMailboxError)) throw error;
        const roleId = input.role_id ?? (await activeRoleId(prisma, context));
        const steps =
          roleId &&
          (await savedRoleEmail(prisma, context, `${bindingKey(serverId, roleId)}:email`));
        if (!steps) throw error;
        return { campaign: null, savedEmail: steps, hasEmail: true, sending: error.message };
      });
    }
    case "native_instantly_add_shortlist_leads": {
      const input = AddShortlistLeadsInput.parse(args);
      const lock = roleLock(
        context,
        serverId,
        input.role_id ?? (await activeRoleId(prisma, context)) ?? "",
      );
      return oneAtATime(prisma, lock, () =>
        addShortlistLeads(prisma, rest, context, serverId, input),
      ).catch(async (error: unknown) => {
        // No mailbox yet: the people still go on the role's shortlist, which needs none (Noah
        // story 12-20, empty stage pool: "nobody can be added" left the shortlist empty).
        if (!(error instanceof NoMailboxError) || !context.runId || input.dry_run) throw error;
        const role = await requireRole(prisma, context, input.role_id);
        const keys = input.candidates.map((candidate) => candidate.candidate_key);
        const shortlist = await shortlistRolePeopleForEmail(
          prisma,
          { spaceId: context.spaceId, userId: context.userId, email: "", isDeploymentOwner: false },
          { runId: context.runId, roleId: role.id, candidateKeys: keys },
        ).catch((failed: unknown) => ({
          shortlisted: [] as string[],
          notShortlisted: keys,
          reason: failed instanceof Error ? failed.message : String(failed),
        }));
        return { campaignId: null, added: [], shortlist, sending: error.message };
      });
    }
    default:
      throw new IsolationError();
  }
}

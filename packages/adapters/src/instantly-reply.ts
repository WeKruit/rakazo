import addressparser from "nodemailer/lib/addressparser";
import { z } from "zod";
import type { InstantlySentNotice } from "@rakazo/adapter-kit";

const Nonblank = z.string().refine((value) => value.trim().length > 0);
const Header = Nonblank.refine((value) => !/[\r\n\0]/.test(value));
const EmailAddress = z.email();
const Timestamp = z.iso.datetime({ offset: true });

// RFC 5321 §2.4 lets a host treat the local part as case-sensitive, but mail providers do not, so
// "Candidate@Example.com" and "candidate@example.com" are one mailbox.
const canonicalAddress = (address: string): string => address.trim().toLowerCase();

function addresses(value: string | null | undefined): string[] | null {
  if (value && /[\r\n\0]/.test(value)) return null;
  if (!value?.trim()) return [];
  const parsed = addressparser(value);
  if (!parsed.length || parsed.some((entry) => !EmailAddress.safeParse(entry.address).success))
    return null;
  return [...new Set(parsed.map((entry) => canonicalAddress(entry.address!)))].sort();
}

function sameAddresses(
  actual: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  const left = addresses(actual);
  const right = addresses(expected);
  return left !== null && right !== null && left.join("\n") === right.join("\n");
}

export { sameAddresses as sameInstantlyAddresses };

const AddressList = z.string().refine((value) => addresses(value) !== null);

// The existing MCP reply tool uses flat body fields, not the REST body envelope.
// Explicit recipient validation is required here even though MCP makes it optional.
const ReplyRequest = z
  .strictObject({
    reply_to_uuid: z.uuid(),
    eaccount: EmailAddress,
    to: EmailAddress,
    subject: Header,
    body_text: z.string().optional(),
    body_html: z.string().optional(),
    cc_address_email_list: AddressList.optional(),
    bcc_address_email_list: AddressList.optional(),
    reminder_ts: Timestamp.optional(),
    assigned_to: z.uuid().optional(),
    skip_validation: z.literal(false),
  })
  .refine((request) => !!(request.body_text?.trim() || request.body_html?.trim()));

// Canonical documented API payload. Native MCP envelope handling belongs to the connector; do
// not guess a .data or .result wrapper or infer fields from text. Unknown provider keys are
// ignored (the remote MCP adds fields the REST docs do not list) and flag counters may be booleans.
const Flag = z.union([z.number(), z.boolean()]).nullish();
const Email = z.looseObject({
  id: z.uuid(),
  timestamp_created: Timestamp,
  timestamp_email: Timestamp,
  message_id: Header,
  subject: z.string(),
  from_address_email: EmailAddress.nullish(),
  to_address_email_list: AddressList,
  cc_address_email_list: AddressList.nullish(),
  bcc_address_email_list: AddressList.nullish(),
  reply_to: z.string().nullish(),
  body: z.strictObject({ text: z.string().optional(), html: z.string().optional() }),
  organization_id: z.uuid(),
  campaign_id: z.uuid().nullish(),
  subsequence_id: z.uuid().nullish(),
  list_id: z.uuid().nullish(),
  lead: z.string().nullish(),
  lead_id: z.uuid().nullish(),
  eaccount: Nonblank,
  ue_type: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullish(),
  step: z.string().nullish(),
  is_unread: Flag,
  is_auto_reply: Flag,
  reminder_ts: Timestamp.nullish(),
  ai_interest_value: z.number().nullish(),
  ai_assisted: Flag,
  is_focused: Flag,
  i_status: z.number().nullish(),
  thread_id: Nonblank.nullish(),
  content_preview: z.string().nullish(),
  body_fallback_reason: z.enum(["too_large", "unavailable"]).nullish(),
  attachment_json: z
    .strictObject({
      files: z.array(
        z.strictObject({
          filename: z.string(),
          size: z.number().optional(),
          type: z.string().optional(),
          url: z.url().optional(),
          error: z.string().nullish(),
        }),
      ),
    })
    .nullish(),
  from_address_json: z.array(z.unknown()).nullish(),
  to_address_json: z.array(z.unknown()).nullish(),
  cc_address_json: z.array(z.unknown()).nullish(),
  ai_agent_id: z.uuid().nullish(),
  // A connector error envelope is never an email.
  error: z.never().optional(),
  isError: z.never().optional(),
});

const EmailPage = z.strictObject({
  items: z.array(Email),
  next_starting_after: Nonblank.optional(),
});

export type InstantlyReplyRequest = z.infer<typeof ReplyRequest>;
export type InstantlyEmail = z.infer<typeof Email>;
export type InstantlyEmailPage = z.infer<typeof EmailPage>;
export type InstantlyReplyReceipt = {
  emailId: string;
  messageId: string;
  threadId: string;
  organizationId: string;
  replyToEmailId: string;
  timestampCreated: string;
  timestampEmail: string;
};
export type InstantlyReplyOutcome =
  | { status: "unknown" }
  | { status: "sent_recorded" | "scheduled"; receipt: InstantlyReplyReceipt };

export function readInstantlyReplyRequest(args: unknown): InstantlyReplyRequest | null {
  const parsed = ReplyRequest.safeParse(args);
  return parsed.success ? parsed.data : null;
}

export function readInstantlyEmail(payload: unknown): InstantlyEmail | null {
  const parsed = Email.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

/**
 * The sent email an `email_sent` webhook delivery carried, as the email the per-email read
 * returns. The delivery has no Message-ID header or provider thread; a later read of the
 * campaign fills those in on the same stored row.
 */
export function instantlySentNoticeEmail(
  notice: InstantlySentNotice,
  emailId: string,
  campaignId: string,
): InstantlyEmail {
  return {
    id: emailId,
    timestamp_created: notice.sentAt,
    timestamp_email: notice.sentAt,
    message_id: "",
    subject: notice.subject,
    from_address_email: notice.eaccount,
    to_address_email_list: notice.to,
    body: {
      ...(notice.text ? { text: notice.text } : {}),
      ...(notice.html ? { html: notice.html } : {}),
    },
    organization_id: notice.workspace,
    campaign_id: campaignId,
    eaccount: notice.eaccount,
    ue_type: 1,
  };
}

export function readInstantlyEmailPage(payload: unknown): InstantlyEmailPage | null {
  const parsed = EmailPage.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

/** What an account owns in its sending mailboxes: its own campaigns, and mail outside any
 * campaign in its mailboxes. A mailbox taken from the shared pool (`since`: when the account took
 * it) carried earlier users' mail, so its untagged mail counts only from then. */
export type AccountMail = {
  campaignIds: readonly string[];
  mailboxes?: readonly string[];
  mailboxSince?: Readonly<Record<string, string>>;
};

export function accountOwnsEmail(
  email: Pick<InstantlyEmail, "campaign_id" | "eaccount" | "timestamp_created">,
  scope: AccountMail,
): boolean {
  if (email.campaign_id) return scope.campaignIds.includes(email.campaign_id);
  const mailbox = scope.mailboxes?.find((address) => sameAddresses(address, email.eaccount));
  if (!mailbox) return false;
  const since = scope.mailboxSince?.[mailbox.trim().toLowerCase()];
  return !since || Date.parse(email.timestamp_created) >= Date.parse(since);
}

/**
 * A sending mailbox can also carry other accounts' campaigns (one mailbox, several workspaces'
 * sends, or an earlier user of a pool mailbox). Drop mail the account does not own from a mailbox
 * page, in place, so it stays unseen without refusing the account's own mail.
 */
export function keepOwnCampaignEmails(
  page: InstantlyEmailPage,
  raw: { items: unknown[] },
  scope: AccountMail,
): void {
  const kept = page.items.map((email) => accountOwnsEmail(email, scope));
  page.items = page.items.filter((_, i) => kept[i]);
  raw.items = raw.items.filter((_, i) => kept[i]);
}

/** The reply endpoint addresses the sender of the selected message. Old records can omit ue_type. */
export function receivedInstantlyAnchor(email: {
  ue_type?: unknown;
  eaccount?: unknown;
  from_address_email?: unknown;
}): boolean {
  return (
    (email.ue_type == null || email.ue_type === 2) &&
    typeof email.eaccount === "string" &&
    typeof email.from_address_email === "string" &&
    EmailAddress.safeParse(email.from_address_email.trim()).success &&
    canonicalAddress(email.from_address_email) !== canonicalAddress(email.eaccount)
  );
}

/**
 * Whom a reply in this email's thread reaches: the person who wrote a received email, or the one
 * person this mailbox alone sent it to (a first email or an earlier follow-up), so a follow-up to
 * someone who has not answered continues their thread like a reply to someone who has. Null for
 * anything else (no single correspondent, or mail between our own mailboxes).
 */
export function instantlyThreadCorrespondent(email: {
  ue_type?: unknown;
  eaccount?: unknown;
  from_address_email?: unknown;
  to_address_email_list?: unknown;
}): string | null {
  if (receivedInstantlyAnchor(email)) return canonicalAddress(String(email.from_address_email));
  if (
    (email.ue_type !== 1 && email.ue_type !== 3) ||
    typeof email.eaccount !== "string" ||
    (email.from_address_email != null &&
      (typeof email.from_address_email !== "string" ||
        canonicalAddress(email.from_address_email) !== canonicalAddress(email.eaccount))) ||
    typeof email.to_address_email_list !== "string"
  )
    return null;
  const to = addresses(email.to_address_email_list);
  return to?.length === 1 && to[0] !== canonicalAddress(email.eaccount) ? to[0]! : null;
}

export function instantReplyAnchorMatches(request: unknown, anchorEmail: unknown): boolean {
  const args = readInstantlyReplyRequest(request);
  const anchor = readInstantlyEmail(anchorEmail);
  return !!(
    args &&
    anchor &&
    anchor.ue_type === 2 &&
    receivedInstantlyAnchor(anchor) &&
    anchor.id === args.reply_to_uuid &&
    anchor.thread_id &&
    anchor.from_address_email &&
    sameAddresses(anchor.eaccount, args.eaccount) &&
    addresses(anchor.to_address_email_list)?.includes(canonicalAddress(args.eaccount)) &&
    sameAddresses(anchor.reply_to ?? anchor.from_address_email, args.to)
  );
}

export function classifyInstantlyReplyReceipt(
  request: unknown,
  anchorEmail: unknown,
  payload: unknown,
): InstantlyReplyOutcome {
  const args = readInstantlyReplyRequest(request);
  const anchor = readInstantlyEmail(anchorEmail);
  const email = readInstantlyEmail(payload);
  if (
    !args ||
    !anchor ||
    !email ||
    !instantReplyAnchorMatches(args, anchor) ||
    !email.thread_id ||
    email.id === anchor.id ||
    email.organization_id !== anchor.organization_id ||
    email.thread_id !== anchor.thread_id ||
    !email.from_address_email ||
    !sameAddresses(email.eaccount, args.eaccount) ||
    !sameAddresses(email.from_address_email, args.eaccount) ||
    !sameAddresses(email.to_address_email_list, args.to) ||
    !sameAddresses(email.cc_address_email_list, args.cc_address_email_list) ||
    !sameAddresses(email.bcc_address_email_list, args.bcc_address_email_list) ||
    email.body_fallback_reason != null ||
    email.subject !== args.subject ||
    (args.body_text !== undefined && email.body.text !== args.body_text) ||
    (args.body_html !== undefined && email.body.html !== args.body_html) ||
    (email.ue_type !== 3 && email.ue_type !== 4)
  )
    return { status: "unknown" };

  // This proves an API message record, never delivery or ancillary reminder/assignment changes.
  return {
    status: email.ue_type === 3 ? "sent_recorded" : "scheduled",
    receipt: {
      emailId: email.id,
      messageId: email.message_id,
      threadId: email.thread_id,
      organizationId: email.organization_id,
      replyToEmailId: anchor.id,
      timestampCreated: email.timestamp_created,
      timestampEmail: email.timestamp_email,
    },
  };
}

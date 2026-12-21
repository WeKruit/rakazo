import type { EmailNotice, MessageBlock, RecruitingCrmTarget } from "@rakazo/contracts";
import { RecruitingCrmImportArgsSchema, RecruitingCrmTargetSchema } from "@rakazo/contracts";
import type { ReplyLanguage } from "@rakazo/core";
import { formatCron, humanizeToolName, redactSecrets } from "@rakazo/core";
import { redactToolArgsForReview } from "./approval-args.js";
import { formatCampaignApproval } from "./campaign-approval-detail.js";
import type {
  InstantlyActivationDisplay,
  InstantlyReplyDisplay,
} from "./instantly-native-writes.js";
import type { InstantlyEmailChangeDisplay, InstantlyTestDisplay } from "./instantly-test-email.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";

const MAX_APPROVAL_SUMMARY_LENGTH = 500;
const MAX_APPROVAL_DETAIL_LENGTH = 4_000;
/** The card quotes the first few emails as written; the rest stay in its details. */
export const REVIEWED_EMAIL_BODIES = 3;
type CrmApprovalOperation =
  | "crm_bind_candidate_role"
  | "crm_update_candidate_stage"
  | "crm_append_candidate_note";

/** A send card's structured body: the campaign it sends, the reply, or the sending address. */
export type SendCardDisplay = {
  language?: ReplyLanguage;
  calendar?: Record<string, unknown>;
  gmailMailbox?: string;
  instantlyActivation?: InstantlyActivationDisplay;
  instantlyReply?: InstantlyReplyDisplay;
  instantlySender?: { email: string; displayName: string; select: boolean };
  instantlyTest?: InstantlyTestDisplay;
  instantlyEmailChange?: InstantlyEmailChangeDisplay;
};

export function buildApprovalAskBlock(
  effectId: string,
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  options?: {
    language?: ReplyLanguage;
    reviewReason?: string;
    oneTimeOnly?: boolean;
    /** An email send: confirmed on its card each time. */
    emailSend?: boolean;
    gmailMailbox?: string;
    crmOperation?: CrmApprovalOperation;
    crmImportTarget?: RecruitingCrmTarget;
    instantlyActivation?: InstantlyActivationDisplay;
    instantlyReply?: InstantlyReplyDisplay;
    instantlySender?: { email: string; displayName: string; select: boolean };
    instantlyTest?: InstantlyTestDisplay;
    instantlyEmailChange?: InstantlyEmailChangeDisplay;
  },
): Extract<MessageBlock, { kind: "ask" }> {
  const scheduleUpdate = toolName === "schedule_update";
  if (scheduleUpdate && (typeof args.routineName !== "string" || !args.routineName.trim()))
    throw new Error("Schedule approval requires a verified routine name.");
  const shortlist = toolName === "recruiting_shortlist";
  if (
    shortlist &&
    (typeof args.candidateName !== "string" ||
      !args.candidateName.trim() ||
      typeof args.roleTitle !== "string" ||
      !args.roleTitle.trim() ||
      typeof args.shortlisted !== "boolean")
  )
    throw new Error("Shortlist approval requires a verified candidate, role and action.");
  const considerationOperation =
    toolName === "recruiting_feedback" &&
    (args.operation === "hold" || args.operation === "pass" || args.operation === "resume")
      ? args.operation
      : undefined;
  if (
    considerationOperation &&
    (!Array.isArray(args.candidateNames) ||
      args.candidateNames.length === 0 ||
      args.candidateNames.some((name) => typeof name !== "string" || !name.trim()) ||
      typeof args.roleTitle !== "string" ||
      !args.roleTitle.trim())
  )
    throw new Error("Consideration approval requires verified candidates, role and action.");
  const crmTarget = toolName === "recruiting_crm_target";
  const crmImport = options?.crmImportTarget !== undefined;
  const target = RecruitingCrmTargetSchema.safeParse(
    crmTarget ? args.target : options?.crmImportTarget,
  );
  if (
    crmTarget &&
    (args.operation !== "bind" ||
      typeof args.roleTitle !== "string" ||
      !args.roleTitle.trim() ||
      !target.success)
  )
    throw new Error("CRM connection approval requires a verified role and destination.");
  const importArgs = crmImport ? RecruitingCrmImportArgsSchema.safeParse(args) : undefined;
  if (
    (toolName === "recruiting_crm_import" && !crmImport) ||
    (crmImport &&
      (!target.success ||
        !importArgs?.success ||
        importArgs.data.p_org !== target.data.organizationId ||
        importArgs.data.p_role !== target.data.crmRoleId))
  )
    throw new Error("CRM import approval requires verified candidate facts and destination.");
  const crmOperation = options?.crmOperation;
  const oneTimeOnly = Boolean(crmTarget || crmImport || crmOperation || options?.oneTimeOnly);
  const summary = describeApprovalAction(toolName, args, redactSecrets(toolName, secrets));
  const detail = options?.instantlySender
    ? `${options.instantlySender.displayName} <${options.instantlySender.email}>`
    : options?.instantlyActivation
      ? formatCampaignApproval(options.instantlyActivation, options.language)
      : options?.instantlyReply
        ? formatInstantlyReply(options.instantlyReply)
        : options?.instantlyTest
          ? formatTestEmails(options.instantlyTest)
          : options?.instantlyEmailChange
            ? formatEmailChange(options.instantlyEmailChange)
            : formatApprovalDetail(
            toolName,
            redactToolArgsForReview(args, secrets),
            options?.reviewReason,
            crmOperation,
            considerationOperation,
            options?.crmImportTarget,
            options?.gmailMailbox,
          );
  const safeDetail = detail ? redactSecrets(detail, secrets) : undefined;
  const outboundAction = outboundTitle(toolName);
  const outboundTarget =
    outboundAction && (bookingAttendee(toolName, args)?.name ?? pickScopeLabel(args));
  const activation = options?.instantlyActivation;
  const reply = options?.instantlyReply;
  const test = options?.instantlyTest;
  const change = options?.instantlyEmailChange;
  const reviewedEmails:
    | {
        to: string[];
        subject?: string;
        body?: string;
        notice?: EmailNotice;
        from?: string;
        step?: number;
        daysAfter?: number;
      }[]
    | undefined = activation
    ? activation.recipients.map((person) => {
        const email = person.firstEmail ?? activation.firstEmail;
        return {
          to: [person.email],
          subject: email?.subject,
          body: email?.body ? htmlToPlainText(email.body) : undefined,
          ...(person.addressNotice ? { notice: person.addressNotice } : {}),
        };
      })
    : reply?.to
      ? [{ to: [reply.to], ...(reply.from ? { from: reply.from } : {}), subject: reply.subject, body: reply.body }]
      : test
        ? test.emails.map((email) => ({
            to: test.to,
            from: test.fromName ?? test.from,
            step: email.step,
            subject: email.subject,
            body: email.body,
          }))
        : change
          ? // Changed emails go to everyone in the role they have not reached yet: no address list.
            change.emails.map((email) => ({
              to: [],
              step: email.step,
              ...(email.daysAfter === null ? {} : { daysAfter: email.daysAfter }),
              subject: email.subject,
              body: email.body,
            }))
          : options?.emailSend && gmailSendOperation(toolName) && Array.isArray(args.to)
        ? [
            {
              to: args.to.filter((address): address is string => typeof address === "string"),
              subject: typeof args.subject === "string" ? args.subject : undefined,
              body: gmailBody(args),
            },
          ]
        : undefined;
  const missing = activation && Array.isArray(args.skippedMissingEmail)
    ? args.skippedMissingEmail.length
    : 0;
  const names = Array.isArray(args.missingEmailNames)
    ? args.missingEmailNames.filter((name): name is string => typeof name === "string").join(", ")
    : "";
  const recipients = activation?.recipients.length ?? 0;
  const excluded = options?.language === "zh"
    ? `本次收件人 ${recipients} 人。另有 ${missing} 人缺少邮箱，未列入本次发送${names ? `（${names}）` : ""}。`
    : `${recipients} recipient${recipients === 1 ? "" : "s"}. ${missing} excluded for missing email addresses${names ? ` (${names})` : ""}.`;
  const outbound = outboundTarget ? `${outboundAction} → ${outboundTarget}` : outboundAction;
  return {
    kind: "ask",
    approvalEffectId: effectId,
    ...(missing ? { emailExclusionNote: truncate(redactSecrets(excluded, secrets), MAX_APPROVAL_DETAIL_LENGTH) } : {}),
    ...(reviewedEmails?.length && {
      reviewedEmails: reviewedEmails.map(({ to, subject, body, notice, from, step, daysAfter }, index) => ({
        to: to.map((address) => redactSecrets(address, secrets)),
        ...(notice ? { notice } : {}),
        ...(from ? { from: redactSecrets(from, secrets) } : {}),
        ...(step ? { step } : {}),
        ...(daysAfter === undefined ? {} : { daysAfter }),
        ...(subject ? { subject: redactSecrets(subject, secrets) } : {}),
        ...(body && index < REVIEWED_EMAIL_BODIES
          ? { body: truncate(redactSecrets(body, secrets), MAX_APPROVAL_DETAIL_LENGTH) }
          : {}),
      })),
    }),
    text: truncate(
      redactSecrets(
        scheduleUpdate
          ? "Review routine change"
          : options?.instantlySender
            ? "Use this sending address?"
            : options?.instantlyActivation
              ? "Confirm sending the first email"
              : test && !outbound
                ? "Send this test email?"
                : options?.instantlyEmailChange
                  ? "Change the role's emails?"
              : outbound
                ? outbound
                : crmTarget
                  ? "Review CRM role connection"
                  : crmImport
                    ? "Review CRM import"
                    : shortlist
                      ? "Review shortlist change"
                      : considerationOperation
                        ? "Review consideration change"
                        : crmOperation === "crm_bind_candidate_role"
                          ? "Review CRM role binding"
                          : crmOperation === "crm_update_candidate_stage"
                            ? "Review CRM stage change"
                            : crmOperation === "crm_append_candidate_note"
                              ? "Review CRM note"
                              : toolName === "create_space"
                                ? `${summary}?`
                                : `Review before ${summary}`,
        secrets,
      ),
      MAX_APPROVAL_SUMMARY_LENGTH,
    ),
    detail:
      safeDetail && !scheduleUpdate && !considerationOperation && !oneTimeOnly
        ? truncate(safeDetail, MAX_APPROVAL_DETAIL_LENGTH)
        : safeDetail,
    status: "pending",
    // A real send is confirmed each time and is never "always allowed" for a tool; a recruiting
    // email card may add the recruiter's per-role choice (confirmation.ts, standing-send-approval.ts).
    actions: options?.instantlySender
      ? [
          {
            id: "allow",
            label: "Use this address",
            outcome: "created",
          },
          { id: "deny", label: "Change the address", outcome: "cancelled" },
        ]
      : options?.emailSend || options?.instantlyActivation || options?.instantlyReply
        ? [
            {
              id: "allow",
              // A new event sends its invitation; only an existing event's edit is a change.
              label: /create_event$/i.test(toolName) && calendarEvent(toolName)
                ? "Send invitation"
                : /delete_event$/i.test(toolName) && calendarEvent(toolName)
                  ? "Cancel interview"
                  : calendarEvent(toolName)
                  ? "Confirm calendar change"
                  : options?.instantlyEmailChange
                    ? "Save these emails"
                    : "Confirm and send",
              ...(options?.instantlyActivation ? { outcome: "send_approved" as const } : {}),
            },
            // On a cancellation card "Cancel" would read as the cancellation itself.
            {
              id: "deny",
              label: /delete_event$/i.test(toolName) && calendarEvent(toolName) ? "Keep interview" : "Cancel",
              outcome: "cancelled",
            },
          ]
        : !crmOperation && toolName === "create_space"
          ? [
              { id: "allow", label: "Create space", outcome: "created" },
              { id: "deny", label: "Cancel", outcome: "cancelled" },
            ]
          : [
              { id: "allow", label: "Allow once" },
              ...(oneTimeOnly ? [] : [{ id: "always", label: "Always allow this tool" }]),
              { id: "deny", label: "Deny" },
            ],
  };
}

// Recruiter-facing titles for outbound mail and calendar actions; never the
// provider or tool name.
const OUTBOUND_TITLES: Record<string, string> = {
  activate_campaign: "Confirm sending the first email",
  email_interview_guests: "Confirm sending email",
  reply_to_email: "Confirm reply",
  gmail_reply_to_thread: "Confirm reply",
  gmail_send_email: "Confirm sending email",
  gmail_send_draft: "Confirm sending email",
  gmail_forward_message: "Confirm forwarding email",
  gmail_send_message: "Confirm sending email",
  gmail_reply: "Confirm reply",
  gmail_forward: "Confirm forwarding email",
  create_lead: "Confirm emailing these candidates",
  add_leads_to_campaign_or_list_bulk: "Confirm emailing these candidates",
  googlecalendar_create_event: "Confirm interview booking",
  googlecalendar_quick_add: "Confirm interview booking",
  googlecalendar_events_import: "Confirm interview booking",
  googlecalendar_update_event: "Confirm interview change",
  googlecalendar_patch_event: "Confirm interview change",
  googlecalendar_events_move: "Confirm interview change",
  googlecalendar_delete_event: "Confirm interview cancellation",
  googlecalendar_remove_attendee: "Confirm interview change",
};

function outboundTitle(toolName: string): string | undefined {
  const parts = toolName.toLowerCase().split("__");
  const operation = (parts.at(-1) ?? "").replace(/^(native_)?(instantly_)*/, "");
  // A connected calendar's own tool (mcp__google-calendar__create_event) is named without its app.
  const app = parts.length > 2 ? parts.at(-2)!.replace(/[^a-z]/g, "") : "";
  return OUTBOUND_TITLES[operation] ?? OUTBOUND_TITLES[`${app}_${operation}`];
}

/** The test email card body: who gets it, from which mailbox, and each email in full. */
function formatTestEmails(display: InstantlyTestDisplay) {
  return [
    `To: ${display.to.join(", ")}`,
    `From: ${display.fromName ?? display.from}`,
    ...display.emails.flatMap((email) => ["", `Subject: ${email.subject}`, email.body]),
  ].join("\n");
}

/** The role email change card body: each of the role's new emails, in order, in full. */
function formatEmailChange(display: InstantlyEmailChangeDisplay) {
  return (display.for?.length ? [`For: ${display.for.join(", ")} only`, ""] : [])
    .concat(display.emails.flatMap((email) => [
      `Email ${email.step}${email.daysAfter === null ? "" : ` (${email.daysAfter} day${email.daysAfter === 1 ? "" : "s"} after the email before)`}`,
      `Subject: ${email.subject || "(a reply in the first email's thread)"}`,
      email.body,
      "",
    ]))
    .concat(
      display.for?.length
        ? "Their email goes out in this form if it has not reached them yet; everyone else keeps the role's."
        : "Each email goes out in this form to everyone it has not reached yet.",
    )
    .join("\n");
}

/** The reply confirmation card body: recipient, sender mailbox, subject, original and full text; no vendor, no ids. */
function formatInstantlyReply(display: InstantlyReplyDisplay) {
  return [
    `To: ${display.to ?? "unknown"}`,
    ...(display.cc?.length ? [`Cc: ${display.cc.join(", ")}`] : []),
    `From: ${display.from ?? "unknown"}`,
    `Subject: ${display.subject}`,
    `In reply to: ${display.inReplyTo ?? "unknown"}`,
    "Body:",
    display.body,
    "",
    "Confirm sending this reply",
  ].join("\n");
}

function describeApprovalAction(
  toolName: string,
  args: Record<string, unknown>,
  displayToolName: string,
): string {
  if (toolName === "destination.write") {
    const collection = args.collection ? String(args.collection) : "records";
    const title = args.title ? ` "${String(args.title)}"` : "";
    return `writing${title} to ${collection}`;
  }
  if (toolName === "delete_bot" || toolName === "archive_bot") {
    const name = args.confirm_name ?? args.confirmName;
    return name
      ? `${displayToolName.replace("_", " ")} (${String(name)})`
      : displayToolName.replace("_", " ");
  }
  if (toolName === "allow_computer_site")
    return `Let the computer reach ${String(args.site ?? "")}`;
  if (toolName === "create_space") {
    const name = args.name ? String(args.name) : "Untitled";
    return `Create space “${name}”`;
  }
  const mcp = displayToolName.match(/^mcp__(.+?)__(.+)$/);
  const action = mcp
    ? `${humanizeToolName(mcp[1]!)}: ${humanizeToolName(mcp[2]!.replace(new RegExp(`^${mcp[1]!.replace(/[^\w]/g, "")}_`, "i"), ""))}`
    : humanizeToolName(displayToolName);
  const target = pickScopeLabel(args);
  return target ? `${action} → ${target}` : action;
}

function formatApprovalDetail(
  toolName: string,
  args: Record<string, unknown>,
  reviewReason?: string,
  crmOperation?: CrmApprovalOperation,
  considerationOperation?: "hold" | "pass" | "resume",
  crmImportTarget?: RecruitingCrmTarget,
  gmailMailbox?: string,
): string | undefined {
  const booking = formatCalendarEvent(toolName, args);
  if (booking) return booking;
  const mail = formatGmailSend(toolName, args, gmailMailbox);
  if (mail) return mail;
  if (toolName === "allow_computer_site") return String(args.reason ?? "") || undefined;
  if (toolName === "recruiting_crm_target") {
    const target = args.target as RecruitingCrmTarget;
    return [
      `Role: ${args.roleTitle}`,
      `CRM client: ${target.clientLabel}`,
      `CRM role: ${target.roleLabel}`,
      "",
      "Connect this recruiting role to the CRM role pool",
    ].join("\n");
  }
  if (crmImportTarget)
    return [
      `Candidate: ${args.p_name}`,
      `LinkedIn: ${args.p_linkedin_url}`,
      `CRM client: ${crmImportTarget.clientLabel}`,
      `CRM role: ${crmImportTarget.roleLabel}`,
      "Source: Saved research result",
      ...(args.p_title === undefined ? [] : [`Title: ${args.p_title}`]),
      ...(args.p_company === undefined ? [] : [`Company: ${args.p_company}`]),
      ...(args.p_location === undefined ? [] : [`Location: ${args.p_location}`]),
      "",
      "Save these supplied facts and add this person to the CRM role pool",
    ].join("\n");
  const lines: string[] = [];
  if (reviewReason?.trim()) {
    lines.push(reviewReason.trim().replace(/\u2014|\u2013/g, "-"));
  }
  if (toolName === "schedule_update") {
    lines.push(`Routine: ${args.routineName}`);
    if (args.name !== undefined) lines.push(`Name: ${args.name}`);
    if (args.prompt !== undefined) lines.push(`Prompt:\n${args.prompt}`);
    if (Array.isArray(args.crons))
      lines.push(`Schedules: ${args.crons.map(formatCron).join("; ") || "None"}`);
    if (args.timezone !== undefined) lines.push(`Timezone: ${args.timezone}`);
    if (args.active !== undefined) lines.push(`Status: ${args.active ? "Active" : "Paused"}`);
    if (args.notify !== undefined) lines.push(`Notifications: ${args.notify ? "On" : "Off"}`);
    if (args.runAt !== undefined) lines.push(`Run at: ${args.runAt}`);
    if (args.runNow === true) lines.push("Run now: Yes");
    return lines.join("\n");
  }
  if (toolName === "recruiting_shortlist")
    return [
      `Candidate: ${args.candidateName}`,
      `Role: ${args.roleTitle}`,
      "",
      args.shortlisted ? "Add to shortlist" : "Remove from shortlist",
    ].join("\n");
  if (considerationOperation)
    return [
      `Candidates: ${(args.candidateNames as string[]).join(", ")}`,
      `Role: ${args.roleTitle}`,
      "",
      {
        hold: "Pause consideration",
        pass: "Stop considering",
        resume: "Resume consideration",
      }[considerationOperation],
    ].join("\n");
  if (crmOperation) {
    return [
      `Candidate: ${args.candidateName}`,
      `Role: ${args.roleTitle}`,
      ...(crmOperation === "crm_bind_candidate_role" ? [`Client: ${args.clientName}`] : []),
      "",
      crmOperation === "crm_bind_candidate_role"
        ? "Bind candidate to this role"
        : crmOperation === "crm_append_candidate_note"
          ? `Visible to organization members.\nNote to append:\n${args.note}`
          : `Stage: ${args.currentStage ?? "None"} → ${args.newStage ?? "None"}`,
    ].join("\n");
  }
  if (toolName === "create_space") {
    lines.push(
      "Bots, groups, chats, files, memory, and integrations in this space stay separate from other spaces.",
    );
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    lines.push(
      `${key}: ${typeof value === "string" && value ? value : JSON.stringify(value, null, 2)}`,
    );
  }
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}

/** A send from the recruiter's own Gmail, written out as the email itself: who, subject, body. */
function gmailSendOperation(toolName: string) {
  const operation = toolName.split("__").at(-1);
  if (!toolName.toLowerCase().includes("gmail") || !operation) return undefined;
  if (!["send_message", "reply", "forward"].includes(operation)) return undefined;
  return operation;
}

function formatGmailSend(toolName: string, args: Record<string, unknown>, mailbox?: string) {
  const operation = gmailSendOperation(toolName);
  if (!operation) return undefined;
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item) => typeof item === "string").join(", ") : "";
  const body = gmailBody(args) ?? "";
  return [
    ...(mailbox ? [`From: ${mailbox}`] : []),
    ...(operation === "send_message" || list(args.to) ? [`To: ${list(args.to) || "unknown"}`] : []),
    ...(list(args.cc) ? [`Cc: ${list(args.cc)}`] : []),
    ...(list(args.bcc) ? [`Bcc: ${list(args.bcc)}`] : []),
    ...(typeof args.subject === "string" ? [`Subject: ${args.subject}`] : []),
    ...(operation === "send_message" ? [] : ["In reply to the earlier email in this thread"]),
    ...(Array.isArray(args.attachments) && args.attachments.length
      ? [`Attachments: ${args.attachments.length}`]
      : []),
    "Body:",
    body || "no email content",
    "",
    "Sends from your connected email account. Google may limit or suspend accounts that send bulk outreach; that risk is yours.",
  ].join("\n");
}

type BookingAttendee = { name?: string; email?: string; timeZone?: string };

/** The invitee of a calendar event, or of the event a change or cancellation targets. */
function bookingAttendee(
  toolName: string,
  args: Record<string, unknown>,
): BookingAttendee | undefined {
  if (!calendarEvent(toolName)) return undefined;
  // A move or cancellation names the event's own guests before any it adds.
  const guests = calendarGuests(
    args.attendees,
    args.attendeeEmails,
    (args.originalEvent as { attendees?: unknown } | null | undefined)?.attendees,
    args.addedAttendees,
  );
  return guests.find((guest) => guest.name) ?? guests[0];
}

export function bookingTime(value: string, zone: string) {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return value;
  try {
    return `${new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: zone,
      timeZoneName: "short",
    }).format(time)} (${zone})`;
  } catch {
    return value;
  }
}

/** A calendar app's own event create, update or delete tool. */
function calendarEvent(toolName: string) {
  return /calendar.*__(create|update|patch|delete)_event$|^googlecalendar_(create|update|patch|delete)_event$/i.test(
    toolName,
  );
}

export function eventTime(
  value: unknown,
  fallbackZone?: string,
): { at: string; zone?: string } | undefined {
  const time = typeof value === "string" ? { dateTime: value } : (value as Record<string, unknown>);
  const at = time?.dateTime ?? time?.date;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
  const zone = typeof time.timeZone === "string" ? time.timeZone : fallbackZone;
  // A calendar reads a time without an offset as wall time in the event's zone, not UTC.
  const instant =
    zone && /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(at) ? wallTimeIn(at, zone) : undefined;
  return { at: instant ?? at, ...(zone ? { zone } : {}) };
}

/** The instant a wall-clock time ("2026-11-04T14:00:00") names in a time zone. */
function wallTimeIn(wall: string, zone: string): string | undefined {
  try {
    const asUtc = Date.parse(`${wall}Z`);
    const offset = (instant: number) => {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          hourCycle: "h23",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
          .formatToParts(instant)
          .map((part) => [part.type, part.value]),
      );
      return (
        Date.UTC(
          Number(parts.year),
          Number(parts.month) - 1,
          Number(parts.day),
          Number(parts.hour),
          Number(parts.minute),
          Number(parts.second),
        ) - instant
      );
    };
    const first = asUtc - offset(asUtc);
    return new Date(asUtc - offset(first)).toISOString();
  } catch {
    return undefined;
  }
}

type CalendarGuest = { email: string; name?: string };

/** The guests of a calendar request or event: plain addresses or attendee rows, organizer left out. */
export function calendarGuests(...values: unknown[]): CalendarGuest[] {
  return values.flatMap((value) =>
    Array.isArray(value)
      ? value.flatMap((item): CalendarGuest[] => {
          if (typeof item === "string") return [{ email: item }];
          const guest = item as Record<string, unknown> | null;
          if (!guest || typeof guest.email !== "string" || guest.organizer === true) return [];
          const name = guest.displayName ?? guest.name;
          return [{ email: guest.email, ...(typeof name === "string" && name ? { name } : {}) }];
        })
      : [],
  );
}

const guestLabel = (guest: CalendarGuest) =>
  guest.name ? `${guest.name} <${guest.email}>` : guest.email;

/**
 * A calendar event the recruiter confirms, without the calendar's name or ids: the listed guests, the time (a move shows the current time and the new one, a cancellation
 * what is cancelled), what the invite says and what the calendar already holds then.
 */
function formatCalendarEvent(toolName: string, args: Record<string, unknown>) {
  if (!calendarEvent(toolName)) return undefined;
  const operation = /delete_event$/i.test(toolName)
    ? "delete"
    : /(update|patch)_event$/i.test(toolName)
      ? "update"
      : "create";
  // The current event, read before the card; null when it could not be read.
  const original =
    args.originalEvent && typeof args.originalEvent === "object"
      ? (args.originalEvent as {
          summary?: unknown;
          start?: unknown;
          end?: unknown;
          timeZone?: unknown;
          attendees?: unknown;
        })
      : undefined;
  const originalZone = typeof original?.timeZone === "string" ? original.timeZone : undefined;
  const argZone = typeof args.timeZone === "string" ? args.timeZone : originalZone;
  const start = eventTime(args.start ?? args.startTime, argZone);
  if (operation === "create" && !start) return undefined;
  const end = eventTime(args.end ?? args.endTime, start?.zone ?? argZone);
  // Times read in the recruiter's own zone (their device's, from their messages) when known;
  // the event's and the calendar's zones only interpret the times.
  const shown = typeof args.recruiterTimeZone === "string" ? args.recruiterTimeZone : undefined;
  const zone = shown ?? start?.zone ?? argZone ?? "UTC";
  const wasZone = shown ?? originalZone;
  const was = eventTime(original?.start, originalZone);
  const removed = new Set(
    (Array.isArray(args.removedAttendeeEmails) ? args.removedAttendeeEmails : []).map((email) =>
      String(email).toLowerCase(),
    ),
  );
  const added =
    operation === "create"
      ? calendarGuests(args.attendees, args.attendeeEmails)
      : calendarGuests(args.addedAttendees, args.addedAttendeeEmails);
  const kept = calendarGuests(original?.attendees).filter(
    (guest) => !removed.has(guest.email.toLowerCase()),
  );
  const guests = [
    ...kept,
    ...added.filter(
      (guest) => !kept.some((known) => known.email.toLowerCase() === guest.email.toLowerCase()),
    ),
  ];
  const title = args.summary ?? args.title ?? original?.summary;
  const length =
    start && end ? Math.round((Date.parse(end.at) - Date.parse(start.at)) / 60_000) : undefined;
  const conflicts = args.calendarConflicts as Array<{ start: string; end: string }> | null;
  const unread = operation !== "create" && !original;
  const busy = (span: { start: string; end: string }) =>
    `${bookingTime(span.start, zone)} – ${bookingTime(span.end, zone)}`;
  return [
    ...(operation === "delete"
      ? [
          unread
            ? "Cancel: this event could not be read; check it in your calendar before you confirm"
            : `Cancel: ${typeof title === "string" && title ? `${title}, ` : ""}${was ? bookingTime(was.at, wasZone ?? "UTC") : "time unknown"}`,
        ]
      : []),
    unread && operation === "update"
      ? "Guests: the current guests could not be read"
      : `Guests: ${guests.map(guestLabel).join(", ") || "none"}`,
    ...(operation === "update" && added.length
      ? [`Adding: ${added.map(guestLabel).join(", ")}`]
      : []),
    ...(operation === "update" && removed.size ? [`Removing: ${[...removed].join(", ")}`] : []),
    ...(operation === "create" && start ? [`When: ${bookingTime(start.at, zone)}`] : []),
    ...(operation === "update"
      ? start
        ? [
            `From: ${was ? bookingTime(was.at, wasZone ?? zone) : "could not be read"}`,
            `To: ${bookingTime(start.at, zone)}`,
          ]
        : [`When: unchanged${was ? `, ${bookingTime(was.at, wasZone ?? zone)}` : ""}`]
      : []),
    ...(length && length > 0 ? [`Length: ${length} min`] : []),
    ...(operation !== "delete" && typeof title === "string" && title ? [`Title: ${title}`] : []),
    ...(typeof args.description === "string" && args.description
      ? [`Notes: ${args.description}`]
      : []),
    ...(typeof args.location === "string" && args.location ? [`Where: ${args.location}`] : []),
    ...(args.addGoogleMeetUrl === true ? ["Meeting: Video call"] : []),
    ...(conflicts === null
      ? ["Your calendar could not be checked for other events at this time."]
      : Array.isArray(conflicts)
        ? conflicts.length
          ? [`Already busy then: ${conflicts.map(busy).join("; ")}`]
          : ["Your calendar is free then."]
        : []),
    ...(Array.isArray(args.calendarUncheckedEvents) && args.calendarUncheckedEvents.length
      ? [`Not checked: ${args.calendarUncheckedEvents.length} event(s) without a set time, such as all-day events`]
      : []),
    ...(args.calendarMoreEvents === true ? ["Not checked: more events than one calendar page"] : []),
    "",
    args.notificationLevel === "ALL"
      ? "Ask the calendar to notify all guests."
      : args.notificationLevel === "EXTERNAL_ONLY"
        ? "Ask the calendar to notify external guests only."
        : args.notificationLevel === "NONE"
          ? "Guest notifications are turned off for this change."
          : "Use the calendar’s default guest notification setting.",
  ].join("\n");
}

function pickScopeLabel(args: Record<string, unknown>): string | undefined {
  for (const key of ["to", "title", "collection", "subject", "amount"]) {
    const value = args[key];
    if (value != null && value !== "") return String(value);
  }
  return undefined;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/** A Gmail send's text as the recipient reads it. */
function gmailBody(args: Record<string, unknown>): string | undefined {
  if (typeof args.body === "string" && args.body.trim()) return args.body;
  return typeof args.htmlBody === "string" ? htmlToPlainText(args.htmlBody) : undefined;
}

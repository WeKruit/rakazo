import type {
  MessageBlock,
  RecruitingCrmTarget,
  RecruitingPreferenceFeedbackInput,
} from "@rakazo/contracts";
import {
  RecruitingCrmImportArgsSchema,
  RecruitingCrmTargetSchema,
  RecruitingPreferenceFeedbackSchema,
} from "@rakazo/contracts";
import { formatCron, humanizeToolName, redactSecrets } from "@rakazo/core";
import { redactToolArgsForReview } from "./auto-review.js";
import { sharedMemorySaveError } from "./builtin-tools.js";
import type {
  InstantlyActivationDisplay,
  InstantlyReplyDisplay,
} from "./instantly-native-writes.js";
import { htmlToPlainText } from "./keyless-http-web.js";
import { nativeMemorySaveError } from "./memory-tools.js";

const MAX_APPROVAL_SUMMARY_LENGTH = 500;
const MAX_APPROVAL_DETAIL_LENGTH = 4_000;
type CrmApprovalOperation =
  | "crm_bind_candidate_role"
  | "crm_update_candidate_stage"
  | "crm_append_candidate_note";

export function buildApprovalAskBlock(
  effectId: string,
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  options?: {
    reviewReason?: string;
    oneTimeOnly?: boolean;
    /** An email send: confirmed on its card each time. */
    emailSend?: boolean;
    crmOperation?: CrmApprovalOperation;
    crmImportTarget?: RecruitingCrmTarget;
    instantlyActivation?: InstantlyActivationDisplay;
    instantlyReply?: InstantlyReplyDisplay;
    instantlySender?: { email: string; displayName: string; select: boolean };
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
  const parsedPreference = RecruitingPreferenceFeedbackSchema.safeParse(
    toolName === "recruiting_feedback"
      ? args
      : ["remember", "save_memory", "save_shared_memory"].includes(toolName)
        ? args.recruitingFeedback
        : undefined,
  );
  const preference = parsedPreference.success ? parsedPreference.data : undefined;
  const nativeMemory =
    args.recruitingFeedback === undefined &&
    ["remember", "save_shared_memory", "save_group_memory"].includes(toolName) &&
    !nativeMemorySaveError(args) &&
    (toolName === "remember" || !sharedMemorySaveError(args));
  const summary = preference
    ? `${{ add: "saving", replace: "updating", revoke: "removing" }[preference.operation]} a recruiting preference`
    : nativeMemory
      ? `saving ${{ save_shared_memory: "shared", save_group_memory: "group" }[toolName] ?? "private"} memory`
      : describeApprovalAction(toolName, args, redactSecrets(toolName, secrets));
  const detail = options?.instantlySender
    ? `${options.instantlySender.displayName} <${options.instantlySender.email}>`
    : options?.instantlyActivation
      ? formatInstantlyActivation(options.instantlyActivation)
      : options?.instantlyReply
        ? formatInstantlyReply(options.instantlyReply)
        : formatApprovalDetail(
            toolName,
            redactToolArgsForReview(args, secrets),
            options?.reviewReason,
            preference,
            nativeMemory,
            crmOperation,
            considerationOperation,
            options?.crmImportTarget,
          );
  const safeDetail = detail ? redactSecrets(detail, secrets) : undefined;
  const outboundAction = outboundTitle(toolName);
  const outboundTarget =
    outboundAction && (bookingAttendee(toolName, args)?.name ?? pickScopeLabel(args));
  const outbound = outboundTarget ? `${outboundAction} → ${outboundTarget}` : outboundAction;
  // Opening a role is confirmed on its own card, with the role's title and nothing else.
  const openRole = toolName === "delegate_work" && typeof args.new_role === "string";
  return {
    kind: "ask",
    approvalEffectId: effectId,
    text: truncate(
      redactSecrets(
        scheduleUpdate
          ? "Review routine change"
          : options?.instantlySender
            ? "Use this sending address?"
            : options?.instantlyActivation
              ? "Confirm sending the first email"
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
                              : openRole
                                ? `Open the role “${String(args.new_role).trim()}”?`
                                : toolName === "create_space"
                                  ? `${summary}?`
                                  : `Review before ${summary}`,
        secrets,
      ),
      MAX_APPROVAL_SUMMARY_LENGTH,
    ),
    detail: openRole
      ? undefined
      : safeDetail &&
          !scheduleUpdate &&
          !considerationOperation &&
          !preference &&
          !nativeMemory &&
          !oneTimeOnly
        ? truncate(safeDetail, MAX_APPROVAL_DETAIL_LENGTH)
        : safeDetail,
    status: "pending",
    // A real send is confirmed each time; it is never "always allowed".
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
            { id: "allow", label: "Confirm and send" },
            { id: "deny", label: "Cancel" },
          ]
        : openRole
          ? [
              { id: "allow", label: "Open role", outcome: "created" },
              { id: "deny", label: "Not now", outcome: "cancelled" },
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

const MAX_RECIPIENT_LINES = 20;
/** Plain words for the sending address, the campaign and its warmup, never the stored states. */
const SENDER_WORDS: Record<string, string> = {
  active: "ready to send",
  provisioning: "still being set up, cannot send yet",
  setup_pending: "still being set up, cannot send yet",
  unavailable: "cannot send right now",
};
const WARMUP_WORDS: Record<string, string> = {
  active: "warming up",
  starting: "starting to warm up",
  paused: "not warming up",
};
const CAMPAIGN_WORDS: Record<string, string> = {
  Active: "already sending to others",
  Paused: "paused; this send resumes it",
  Completed: "finished earlier; this send starts it again",
};
/** One email as the card shows it: subject (or the thread it replies in) and full body. */
function emailLines(
  email: { subject: string; body: string },
  indent: string,
  heading?: string,
): string[] {
  return [
    ...(heading ? [`${indent}${heading}`] : []),
    `${indent}Subject: ${email.subject || "(a reply in the same thread)"}`,
    `${indent}Body:`,
    ...htmlToPlainText(email.body)
      .split("\n")
      .map((line) => (line && indent ? `${indent}${line}` : line)),
  ];
}
const followUpLines = (
  followUps: readonly { after: string; subject: string; body: string }[],
  indent: string,
) =>
  followUps.flatMap((step, index) =>
    emailLines(step, indent, `Follow-up ${index + 1}, ${step.after}:`),
  );
/** The send-confirmation card body: no ids, only what the human is approving. */
function formatInstantlyActivation(display: InstantlyActivationDisplay) {
  const unknown = (value: string | number | null) => (value === null ? "unknown" : String(value));
  const count =
    display.recipientCount === null
      ? "unknown"
      : display.recipientCount >= 100
        ? "100+"
        : String(display.recipientCount);
  const shown = display.recipients.slice(0, MAX_RECIPIENT_LINES);
  return [
    `Role: ${display.campaignName ?? "this role"}`,
    `From: ${unknown(display.mailbox)}`,
    ...(display.senderState
      ? [
          `Sending address: ${SENDER_WORDS[display.senderState.state] ?? "not known"}`,
          `Warmup: ${WARMUP_WORDS[display.senderState.warmup] ?? "not known"}`,
        ]
      : []),
    `To (${count}):`,
    ...shown.flatMap((r) => [
      `- ${r.name ? `${r.name} <${r.email}>` : r.email}${r.emailType ? ` (${r.emailType} email)` : ""}`,
      ...(r.personalization ? [`  Opening: ${r.personalization}`] : []),
      ...(r.alreadyEmailedAt
        ? [
            `  First email already confirmed: ${r.alreadyEmailedAt.slice(0, 16).replace("T", " ")} UTC`,
          ]
        : []),
      ...(r.firstEmail ? emailLines(r.firstEmail, "  ") : []),
      ...(r.followUps ? followUpLines(r.followUps, "  ") : []),
    ]),
    ...(display.recipients.length > shown.length
      ? [`- and ${display.recipients.length - shown.length} more`]
      : []),
    ...(display.takenOut?.length
      ? [`Taken out of the queue, not emailed: ${display.takenOut.join(", ")}`]
      : []),
    `Send time: ${unknown(display.schedule)}`,
    ...(display.firstEmail === undefined
      ? []
      : display.firstEmail
        ? emailLines(display.firstEmail, "")
        : ["Body: no email content yet"]),
    ...(display.followUps ? followUpLines(display.followUps, "") : []),
    ...(display.status && CAMPAIGN_WORDS[display.status]
      ? [`Campaign: ${CAMPAIGN_WORDS[display.status]}`]
      : []),
    "",
    display.followUps?.length || display.recipients.some((r) => r.followUps?.length)
      ? "Confirm sending these emails to these recipients"
      : "Confirm sending the first email to these recipients",
  ].join("\n");
}

// Recruiter-facing titles for outbound mail and calendar actions; never the
// provider or tool name.
const OUTBOUND_TITLES: Record<string, string> = {
  activate_campaign: "Confirm sending the first email",
  reply_to_email: "Confirm reply",
  gmail_reply_to_thread: "Confirm reply",
  gmail_send_email: "Confirm sending email",
  gmail_send_draft: "Confirm sending email",
  gmail_forward_message: "Confirm forwarding email",
  gmail_send_message: "Confirm sending email",
  gmail_reply: "Confirm reply",
  gmail_forward: "Confirm forwarding email",
  create_lead: "Confirm adding candidates to the campaign",
  add_leads_to_campaign_or_list_bulk: "Confirm adding candidates to the campaign",
  create_booking: "Confirm interview booking",
  reschedule_booking: "Confirm interview change",
  cancel_booking: "Confirm interview cancellation",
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
  preference?: RecruitingPreferenceFeedbackInput,
  nativeMemory = false,
  crmOperation?: CrmApprovalOperation,
  considerationOperation?: "hold" | "pass" | "resume",
  crmImportTarget?: RecruitingCrmTarget,
): string | undefined {
  const booking = formatBooking(toolName, args) ?? formatBookingChange(toolName, args);
  if (booking) return booking;
  const mail = formatGmailSend(toolName, args);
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
  if (preference) {
    lines.push(
      `Applies to: ${preference.scope === "user" ? "your bots in this space" : "this bot"}`,
    );
    if (preference.operation !== "add")
      lines.push(`Current preference:\n${preference.anchor.quote}`);
    if (preference.operation !== "revoke")
      lines.push(
        `${preference.operation === "replace" ? "New preference" : "Preference"}:\n${preference.content}`,
      );
    return lines.join("\n\n");
  }
  if (nativeMemory) {
    lines.push(
      `Memory note: ${typeof args.path === "string" ? args.path.trim() : "MEMORY.md"}`,
      `Applies to: ${{ save_shared_memory: "your bots in this space", save_group_memory: "the assistants in this group" }[toolName] ?? "this bot"}`,
      args.edit !== undefined
        ? `Replace:\n${(args.edit as { find: string }).find}\n\nWith:\n${(args.edit as { replace: string }).replace}`
        : `Content:\n${args.content}`,
    );
    return lines.join("\n\n");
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
function formatGmailSend(toolName: string, args: Record<string, unknown>) {
  const operation = toolName.split("__").at(-1);
  if (!toolName.toLowerCase().includes("gmail") || !operation) return undefined;
  if (!["send_message", "reply", "forward"].includes(operation)) return undefined;
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item) => typeof item === "string").join(", ") : "";
  const body =
    typeof args.body === "string" && args.body.trim()
      ? args.body
      : typeof args.htmlBody === "string"
        ? htmlToPlainText(args.htmlBody)
        : "";
  return [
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

/** The invitee of a calendar booking request, or of the booking a change or cancellation targets. */
function bookingAttendee(
  toolName: string,
  args: Record<string, unknown>,
): BookingAttendee | undefined {
  const original = args.originalBooking as { attendees?: unknown } | undefined;
  // A move or cancellation names the event's own guests before any it adds.
  if (calendarEvent(toolName)) {
    const guests = calendarGuests(
      args.attendees,
      args.attendeeEmails,
      (args.originalEvent as { attendees?: unknown } | null | undefined)?.attendees,
      args.addedAttendees,
    );
    return guests.find((guest) => guest.name) ?? guests[0];
  }
  const attendee = /create_booking$/i.test(toolName)
    ? args.attendee
    : /(reschedule|cancel)_booking$/i.test(toolName) && Array.isArray(original?.attendees)
      ? original.attendees[0]
      : undefined;
  return attendee && typeof attendee === "object" && !Array.isArray(attendee)
    ? (attendee as BookingAttendee)
    : undefined;
}

function bookingTime(value: string, zone: string) {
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

/**
 * A change or cancellation card: who, the current time and the new one in the candidate's zone,
 * then the full original booking the approval is bound to.
 */
function formatBookingChange(toolName: string, args: Record<string, unknown>) {
  const cancel = /cancel_booking$/i.test(toolName);
  if (!cancel && !/reschedule_booking$/i.test(toolName)) return undefined;
  const attendee = bookingAttendee(toolName, args);
  const original = args.originalBooking as { start?: unknown } | undefined;
  if (!attendee || typeof original?.start !== "string") return undefined;
  const zone = attendee.timeZone ?? "UTC";
  const reason = args.cancellationReason ?? args.reschedulingReason;
  const known = new Set([
    "bookingUid",
    "start",
    "originalBooking",
    "cancellationReason",
    "reschedulingReason",
    "lengthInMinutes",
  ]);
  return [
    `Candidate: ${attendee.name ?? "unknown"}${attendee.email ? ` <${attendee.email}>` : ""}`,
    cancel
      ? `Cancel: ${bookingTime(original.start, zone)}`
      : `From: ${bookingTime(original.start, zone)}`,
    ...(!cancel && typeof args.start === "string" ? [`To: ${bookingTime(args.start, zone)}`] : []),
    ...(typeof args.lengthInMinutes === "number" ? [`Length: ${args.lengthInMinutes} min`] : []),
    ...(typeof reason === "string" && reason ? [`Reason: ${reason}`] : []),
    ...Object.entries(args)
      .filter(([key, value]) => !known.has(key) && value !== undefined)
      .map(
        ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
      ),
    "",
    cancel
      ? "The candidate is told the interview is cancelled once you confirm."
      : "The candidate gets the new time once you confirm.",
    "",
    "Original booking:",
    JSON.stringify(args.originalBooking, null, 2),
  ].join("\n");
}

/**
 * A booking card in the recruiter's terms: who is invited, when in their time zone, and what the
 * invite says. Every other field is still listed, so the card shows all that will be sent.
 */
/** A calendar app's own event create, update or delete tool, as opposed to a booking page's. */
function calendarEvent(toolName: string) {
  return /calendar.*__(create|update|patch|delete)_event$|^googlecalendar_(create|update|patch|delete)_event$/i.test(
    toolName,
  );
}

function eventTime(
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
function calendarGuests(...values: unknown[]): CalendarGuest[] {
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
 * A calendar event the recruiter confirms, without the calendar's name or ids: every guest who
 * gets the invitation, the time (a move shows the current time and the new one, a cancellation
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
  const zone = start?.zone ?? argZone ?? "UTC";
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
            : `Cancel: ${typeof title === "string" && title ? `${title}, ` : ""}${was ? bookingTime(was.at, originalZone ?? "UTC") : "time unknown"}`,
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
            `From: ${was ? bookingTime(was.at, originalZone ?? zone) : "could not be read"}`,
            `To: ${bookingTime(start.at, zone)}`,
          ]
        : [`When: unchanged${was ? `, ${bookingTime(was.at, originalZone ?? zone)}` : ""}`]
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
    "",
    args.notificationLevel === "NONE"
      ? "Guests are not notified."
      : operation === "delete"
        ? "Every guest is told it is cancelled once you confirm."
        : operation === "update"
          ? "Every guest gets the change once you confirm."
          : "Every guest gets a calendar invitation once you confirm.",
  ].join("\n");
}

function formatBooking(toolName: string, args: Record<string, unknown>) {
  const event = formatCalendarEvent(toolName, args);
  if (event) return event;
  if (!/create_booking$/i.test(toolName)) return undefined;
  const attendee = bookingAttendee(toolName, args);
  if (!attendee || typeof args.start !== "string") return undefined;
  if (Number.isNaN(Date.parse(args.start))) return undefined;
  const when = bookingTime(args.start, attendee.timeZone ?? "UTC");
  const fields =
    args.bookingFieldsResponses && typeof args.bookingFieldsResponses === "object"
      ? (args.bookingFieldsResponses as Record<string, unknown>)
      : {};
  const location = args.location as { type?: unknown; integration?: unknown } | undefined;
  const meeting =
    location?.type === "integration" || /video/i.test(String(location?.integration ?? ""))
      ? "Video call"
      : location
        ? JSON.stringify(location)
        : undefined;
  const known = new Set([
    "eventTypeId",
    "start",
    "attendee",
    "bookingFieldsResponses",
    "location",
    "lengthInMinutes",
  ]);
  const other = Object.entries(args).filter(([key]) => !known.has(key));
  const otherFields = Object.entries(fields).filter(([key]) => key !== "title" && key !== "notes");
  return [
    `Candidate: ${attendee.name ?? "unknown"}${attendee.email ? ` <${attendee.email}>` : ""}`,
    `When: ${when}`,
    ...(typeof args.lengthInMinutes === "number" ? [`Length: ${args.lengthInMinutes} min`] : []),
    ...(fields.title ? [`Title: ${String(fields.title)}`] : []),
    ...(fields.notes ? [`Notes: ${String(fields.notes)}`] : []),
    ...(meeting ? [`Meeting: ${meeting}`] : []),
    ...[...otherFields, ...other].map(
      ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
    ),
    "",
    "The candidate gets a calendar invitation once you confirm.",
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

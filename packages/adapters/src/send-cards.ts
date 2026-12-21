import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import {
  GMAIL_MCP_ENDPOINT,
  GOOGLE_CALENDAR_ENDPOINT,
  isSenderIdentityTool,
  literalEmailReady,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import { readRoleDecisionPeople } from "@rakazo/domain/roles";
import type { ReviewedCandidateAddress } from "./recruiting/candidates/candidate-contact-address.js";
import type { EmailNotice } from "@rakazo/domain/candidates";
import { campaignSendCardHash, candidateMailSinceApproval, earlierConfirmedSends } from "@rakazo/domain/mail"
import { interviewBookingOwners } from "@rakazo/domain/interviews"
import { emailNotice, readContactLookups } from "@rakazo/domain/candidates";
import { calendarEvidenceHash } from "./calendar-approval.js";
import { calendarGuests, type SendCardDisplay } from "./approval-ask.js";
import { campaignFieldRefusal, connectorRead, describeSend, sendCard } from "./campaign-send-card.js";
import { recruiterScreenLanguage, recruiterTimeZone } from "./recruiter-language.js";
import { sendingElsewhere } from "./campaign-send-record.js";
import { gmailReplyCard, gmailSenderForCard, isGmailReplySend } from "./gmail-reply-approval.js";
import {
  GOOGLE_CALENDAR_EVENT_WRITES,
  googleCalendarApprovalFacts,
} from "./google-calendar-approval.js";
import { type Person, readRoleCampaignBinding, SendTestEmailInput } from "./instantly-native-writes.js";
import {
  InterviewGuestEmailInput,
  interviewGuestEmailDisplay,
  interviewGuestEmailRequest,
} from "./instantly-guest-email.js";
import { defaultSendingMailbox, senderApprovalDisplay } from "./instantly-senders.js";
import {
  composeTestEmails,
  eligiblePreviewPeople,
  roleEmailChangeDisplay,
  sampleTestPerson,
  sendingAddressName,
  testEmailDisplay,
  testEmailRequest,
  testPerson,
} from "./instantly-test-email.js";
import { requireMcpToolAssignment } from "./mcp-connector.js";
import { outreachStopRefusal, outreachStops } from "./outreach-stops.js";

/**
 * What a sending tool's card shows, read live when the card is made: the campaign activation's
 * recipients and emails, the sending address being chosen, a Gmail reply's thread subject. The
 * runner's send definitions call it from `prepareSend` (runner contract, #1955), the way the
 * executor's `requestApproval` built the same cards; a send that would go nowhere is refused
 * here, with no card, and checked again at send time.
 */

const ACTIVATE = "native_instantly_activate_campaign";
const TEST_EMAIL = "native_instantly_send_test_email";
const GUEST_EMAIL = "native_instantly_email_interview_guests";
const CHANGE_EMAILS = "native_instantly_change_role_emails";

export interface SendCardInput {
  prisma: PrismaClient;
  connector: ConnectorProvider;
  context: AdapterContext;
  route: ConnectorRoute | undefined;
  endpoint?: string;
  args: Record<string, unknown>;
  threadId: string;
  roleId: string | null;
  /** The effect key the card's reads run under. */
  executionId: string;
}

/** The card's structured body, the request it confirms and what it saves on its effect. */
export interface PreparedSendCard {
  request: Record<string, unknown>;
  display?: SendCardDisplay;
  evidence?: Record<string, unknown>;
}

export async function requireStandaloneCorrespondence(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<AdapterContext, "userId" | "spaceId">,
  threadId: string,
  guests: string[],
) {
  // A role-bound candidate uses the role's reviewed scheduling plan. The
  // personal conversation can continue its own correspondence without a fictitious role.
  const [ownership] = await prisma.$queryRaw<{ own: boolean; assigned: boolean }[]>`
    SELECT bool_or(m.thread_id=${threadId} AND m.role_id IS NULL) AS own,
           bool_or(m.role_id IS NOT NULL) AS assigned
    FROM recruiting_inbox_messages m
    WHERE m.user_id=${actor.userId} AND m.space_id=${actor.spaceId}
      AND m.direction='received'
      AND lower(trim(COALESCE(substring(m.email->>'sender' from '<([^<>]+)>[[:space:]]*$'),
            m.email->>'sender'))) = ANY(${guests}::text[])`;
  if (!ownership?.own || ownership.assigned)
    throw new Error("Use the candidate’s owning role to prepare the invitation. For an independent conversation, read the guest’s original correspondence in this chat.");
}

/** Repeat the same scoped read before dispatch. Only the actual candidate's private
 * proposal for this exact slot can be replaced by a booking. */
export async function reviewInterviewCalendar(
  input: Pick<SendCardInput, "prisma" | "context" | "args" | "roleId"> & {
    route: ConnectorRoute;
    connector: Pick<ConnectorProvider, "resolveCall" | "execute">;
  },
  candidate?: string,
) {
  const { args, route, roleId, context, prisma } = input;
  if (roleId && route.resourceId && typeof args.eventId === "string") {
    const id = `${route.resourceId}:${args.eventId}`;
    const owner = (await interviewBookingOwners(prisma, context, [id])).get(id);
    if (owner && owner !== roleId) throw new Error("This interview belongs to a different role.");
  }
  const holds = candidate && roleId && route.resourceId
    ? await prisma.recruitingCalendarHold.findMany({
        where: {
          spaceId: context.spaceId, userId: context.userId, roleId, status: "held",
          calendarSourceId: route.resourceId, candidateEmail: candidate.trim().toLowerCase(),
        },
        select: { eventId: true },
      })
    : [];
  const calendar = await googleCalendarApprovalFacts({
    ...input,
    ownHolds: new Set(holds.flatMap((hold) => hold.eventId ? [hold.eventId] : [])),
    authorize: async (read) => {
      await requireMcpToolAssignment(prisma, context, read, read.toolName);
    },
  });
  // A cancelled interview stays cancelled (the provider's own read says so).
  if (calendar.originalCancelled === true)
    throw new Error("This calendar event is cancelled. Nothing was changed.");
  if (route.toolName !== "delete_event" && (route.toolName === "create_event" || args.startTime || args.endTime)) {
    const original = calendar.originalEvent as { start: string; end: string } | undefined;
    const start = String(args.startTime ?? original?.start);
    const end = String(args.endTime ?? original?.end);
    if (![start, end].every((t) => /(?:Z|[+-]\d\d:\d\d)$/i.test(t) && Number.isFinite(Date.parse(t))) ||
        Date.parse(start) <= Date.now() || Date.parse(end) <= Date.parse(start))
      throw new Error("The interval is not a future time with an explicit UTC offset. Nothing was booked.");
    // An unread calendar or event is stated on the card; only a busy slot is refused.
    if (Array.isArray(calendar.calendarConflicts) && calendar.calendarConflicts.length)
      throw new Error("This slot is busy on the connected calendar. Nothing was booked.");
  }
  return calendar;
}

/** The card a sending tool shows for this call, or undefined for a send whose arguments say it. */
export async function prepareSendCard(input: SendCardInput): Promise<PreparedSendCard | undefined> {
  const { route, args } = input;
  if (route?.connectorId !== "mcp") return undefined;
  if (
    input.endpoint === GOOGLE_CALENDAR_ENDPOINT &&
    GOOGLE_CALENDAR_EVENT_WRITES.includes(route.toolName)
  ) {
    const standalone = input.context.accountWideConversation && route.toolName === "create_event";
    const guests = standalone
      ? [...new Set(calendarGuests(args.attendees, args.attendeeEmails).map(({ email }) => email.toLowerCase().trim()))]
      : [];
    if (standalone) {
      if (!guests.length) throw new Error("An interview invitation needs its actual guest email addresses.");
      await requireStandaloneCorrespondence(input.prisma, input.context, input.threadId, guests);
      const stops = await outreachStops(input.prisma, input.context, null, guests);
      if (stops.size) throw new Error(outreachStopRefusal(stops));
    }
    const calendar = await reviewInterviewCalendar({ ...input, route });
    // A time-only change notifies existing guests even without an attendee argument.
    // Keep cancellation available when a candidate asks to stop contact.
    const original = calendar.originalEvent as { attendees?: unknown; organizer?: string } | undefined;
    const updateGuests = route.toolName === "update_event"
      ? calendarGuests(original?.attendees, args.attendees, args.attendeeEmails, args.addedAttendees)
          .map(g => g.email.trim().toLowerCase())
          .filter(email => email && email !== original?.organizer?.toLowerCase())
      : [];
    return {
      request: standalone ? { ...args, notificationLevel: args.notificationLevel ?? "ALL" } : args,
      display: {
        calendar: {
          ...calendar,
          recruiterTimeZone: await recruiterTimeZone(input.prisma, input.context).catch(() => undefined),
        },
      },
      evidence: {
        ...(standalone ? { standaloneCalendarGuests: guests } : {}),
        ...(updateGuests.length ? { calendarUpdateGuests: [...new Set(updateGuests)] } : {}),
        calendarOriginalHash: calendarEvidenceHash(calendar.originalEvent ?? null),
      },
    };
  }
  if (route.toolName === ACTIVATE && route.resourceId)
    return activationCard({ ...input, route: { ...route, resourceId: route.resourceId } });
  if (route.toolName === TEST_EMAIL && route.resourceId)
    return testEmailCard({ ...input, route: { ...route, resourceId: route.resourceId } });
  if (route.toolName === GUEST_EMAIL && route.resourceId)
    return guestEmailCard({ ...input, route: { ...route, resourceId: route.resourceId } });
  if (route.toolName === CHANGE_EMAILS && route.resourceId)
    return changeEmailsCard({ ...input, route: { ...route, resourceId: route.resourceId } });
  if (isSenderIdentityTool(route)) {
    const instantlySender = await senderApprovalDisplay(input.prisma, input.context, args);
    return instantlySender ? { request: args, display: { instantlySender } } : undefined;
  }
  if (isGmailReplySend(route, args)) {
    // The thread's subject, In-Reply-To and References, saved so the send uses what was shown.
    const card = await gmailReplyCard({ ...input, route });
    return {
      request: card.args,
      evidence: card.result,
      display: { gmailMailbox: card.result.gmailReplyHeaders.headers.mailbox },
    };
  }
  if (input.endpoint === GMAIL_MCP_ENDPOINT && route.toolName === "send_message") {
    const gmailMailbox = await gmailSenderForCard({ ...input, route });
    return {
      request: args,
      display: { gmailMailbox },
      evidence: { gmailMailbox, gmailSend: true },
    };
  }
  return undefined;
}

/** A complete draft needs only an existing sender. Nothing on the campaign is saved or changed. */
async function testEmailCard(
  input: SendCardInput & { route: ConnectorRoute & { resourceId: string } },
): Promise<PreparedSendCard> {
  const args = SendTestEmailInput.parse(input.args);
  const roleId = args.role_id ?? input.roleId;
  if (!roleId || (input.roleId && input.roleId !== roleId))
    throw new Error("A test email is sent from its role's conversation. Nothing was sent.");
  const binding = await readRoleCampaignBinding(
    input.prisma,
    input.context.spaceId,
    input.route.resourceId,
    roleId,
  );
  const card = async (from?: string, campaign?: Record<string, unknown>, person?: Person, senderId?: string) => {
    if (!from) throw new Error("This role has no confirmed default sending mailbox. Nothing was sent.");
    const emails = composeTestEmails({ campaign, binding, person, steps: args.steps, drafts: args.drafts });
    const request = testEmailRequest({ ...args, role_id: roleId }, from, emails, senderId);
    const fromName = await sendingAddressName(input.prisma, input.context, from);
    return { request, display: { instantlyTest: testEmailDisplay(request, fromName) } };
  };
  if (
    !args.as_person &&
    args.drafts?.every(({ subject, body }) => literalEmailReady(subject) && literalEmailReady(body))
  ) {
    if (!input.roleId) throw new Error("A test draft needs its role's conversation. Nothing was sent.");
    if (binding) return card(binding.eaccount);
    // Without a role binding only a default or a single confirmed address is unambiguous.
    const senders = await input.prisma.recruitingSendingMailbox.findMany({
      where: {
        userId: input.context.userId,
        spaceId: input.context.spaceId,
        mcpServerId: input.route.resourceId,
      },
      select: { id: true, email: true, defaultAt: true },
      orderBy: { defaultAt: { sort: "desc", nulls: "last" } },
      take: 2,
    });
    const sender = senders.length === 1 ? senders[0] : senders.find((entry) => entry.defaultAt);
    return card(sender?.email, undefined, undefined, sender?.id);
  }
  if (!binding)
    throw new Error("This role has no saved campaign for its emails or sample recipients. Nothing was sent.");
  const read = connectorRead(input.connector, input.route, input.executionId, input.context);
  const campaign = args.drafts
    ? undefined
    : await read("native_instantly_get_campaign", { campaign_id: binding.campaignId });
  if (!args.drafts && !campaign)
    throw new Error("The role's saved emails could not be read. Nothing was sent.");
  const listed = (await read("native_instantly_list_leads", {
    campaign_id: binding.campaignId,
    ...(args.as_person ? { email: args.as_person } : { limit: 10 }),
  }))?.items;
  const leads = Array.isArray(listed) ? (listed as Record<string, unknown>[]) : [];
  const recruiter = args.as_person
    ? undefined
    : await input.prisma.user.findUnique({
        where: { id: input.context.userId },
        select: { name: true },
      });
  const eligible = await eligiblePreviewPeople(input.prisma, input.context, roleId, leads, binding.staged);
  const person = args.as_person
    ? testPerson(args.as_person, eligible.leads, eligible.staged)
    : sampleTestPerson(eligible.leads, eligible.staged, { email: args.to[0]!, name: recruiter?.name });
  return card(binding.eaccount, campaign, person);
}

/** An interviewer email card: the exact email, its guests and the role's sending mailbox. */
async function guestEmailCard(
  input: SendCardInput & { route: ConnectorRoute & { resourceId: string } },
): Promise<PreparedSendCard> {
  const roleId = InterviewGuestEmailInput.parse(input.args).role_id ?? input.roleId;
  if (!roleId) throw new Error("An interviewer email is sent from a role's conversation. Nothing was sent.");
  const binding = await readRoleCampaignBinding(
    input.prisma,
    input.context.spaceId,
    input.route.resourceId,
    roleId,
  );
  // The role's own sending mailbox, or the account's default one before the role has emailed anyone.
  const from = binding?.eaccount ?? (await defaultSendingMailbox(input.prisma, input.context));
  if (!from) throw new Error("This account has no sending mailbox yet. Nothing was sent.");
  const request = await interviewGuestEmailRequest(input.prisma, input.context, input.args, from);
  return { request, display: { instantlyTest: interviewGuestEmailDisplay(request) } };
}

/**
 * The card for changing emails that are already going out. A role whose emails have not started
 * sending takes changes through ensure_role_campaign with no card, so it gets none here either.
 */
async function changeEmailsCard(
  input: SendCardInput & { route: ConnectorRoute & { resourceId: string } },
): Promise<PreparedSendCard> {
  const roleId = (input.args.role_id as string | undefined) ?? input.roleId;
  const binding = roleId
    ? await readRoleCampaignBinding(input.prisma, input.context.spaceId, input.route.resourceId, roleId)
    : undefined;
  const read = connectorRead(input.connector, input.route, input.executionId, input.context);
  const campaign = binding
    ? await read("native_instantly_get_campaign", { campaign_id: binding.campaignId })
    : undefined;
  if (!campaign || campaign.status === 0)
    throw new Error(
      "This role's emails have not started sending, so ensure_role_campaign steps (with recipients and step_number for some people's own email) saves changes to them with no card. Nothing was changed.",
    );
  return { request: input.args, display: { instantlyEmailChange: roleEmailChangeDisplay(input.args) } };
}

async function activationCard(
  input: SendCardInput & { route: ConnectorRoute & { resourceId: string } },
): Promise<PreparedSendCard> {
  const { args } = input;
  const { campaignId, display } = await describeSend({
    prisma: input.prisma,
    connector: input.connector,
    context: input.context,
    route: input.route,
    args,
    threadId: input.threadId,
    spaceId: input.context.spaceId,
    executionId: input.executionId,
  });
  if (!campaignId)
    throw new Error(
      "No campaign_id, and this conversation has no role campaign. Nothing was sent.",
    );
  const emails = display.recipients.map((recipient) => recipient.email);
  // People already emailed a first email (by this role's earlier sends, or by another role's
  // email that is sending or has sent) are shown as such on this one card; confirming it
  // confirms emailing them again (P17: one confirmation per send).
  const { repeats, elsewhere } = await earlierFirstEmails(input, campaignId, emails);
  const notices = await addressNotices(input.prisma, input.context, emails);
  display.recipients = display.recipients.map((recipient) => {
    const at = repeats.get(recipient.email.toLowerCase());
    const from = elsewhere.get(recipient.email.toLowerCase());
    const notice = notices.get(recipient.email.toLowerCase());
    return {
      ...recipient,
      ...(at ? { alreadyEmailedAt: at } : {}),
      ...(from ? { alreadyEmailedFrom: from } : {}),
      ...(notice ? { addressNotice: notice } : {}),
    };
  });
  const stops = emails.length
    ? await outreachStops(input.prisma, input.context, input.roleId, emails)
    : new Map();
  const refusal =
    (stops.size ? outreachStopRefusal(stops) : undefined) ??
    display.refusal ??
    (display.firstEmail === null
      ? "Nothing was sent: this role has no email saved yet."
      : undefined) ??
    campaignFieldRefusal(display) ??
    (display.recipientCount === 0
      ? "Nothing was sent: this role has no recipients yet."
      : undefined);
  if (refusal) throw new Error(refusal);
  const card = sendCard(display, args.send_now === true, args.send_at);
  const repeated = [...new Set([...repeats.keys(), ...elsewhere.keys()])].sort();
  return {
    // The card shows who was already emailed, so its approval is the recruiter's resend.
    request: repeated.length ? { ...args, resend: true } : args,
    display: { instantlyActivation: display, language: await recruiterScreenLanguage(input.prisma, input.context) },
    // The executor's keys: the send checks this hash, and a waiting card is found by it.
    evidence: {
      instantlyActivationCard: campaignSendCardHash(card),
      instantlyActivationShown: card,
      instantlyActivationRepeats: repeated,
      instantlyActivationTarget: {
        campaignId,
        roleId: input.roleId,
        resourceId: input.route.resourceId,
        revision: input.route.resourceRevision ?? null,
        mailbox: display.mailbox,
        status: display.status,
      },
    },
  };
}

/** The contact lookup's doubt about each address it found, by lowercased address. */
async function addressNotices(
  prisma: SendCardInput["prisma"],
  context: SendCardInput["context"],
  emails: string[],
) {
  const notices = new Map<string, EmailNotice>();
  if (!emails.length) return notices;
  const found = await readContactLookups(prisma, context, { addresses: emails });
  for (const saved of found.emails.values())
    for (const email of saved) {
      const notice = emailNotice(email);
      if (notice) notices.set(email.address.trim().toLowerCase(), notice);
    }
  return notices;
}

/** Who of a send already got a first email: when (this role's sends) and from which other role. */
async function earlierFirstEmails(
  input: SendCardInput & { route: ConnectorRoute & { resourceId: string } },
  campaignId: string,
  emails: string[],
): Promise<{ repeats: Map<string, string>; elsewhere: Map<string, string> }> {
  if (!emails.length) return { repeats: new Map(), elsewhere: new Map() };
  const read = connectorRead(input.connector, input.route, input.executionId, input.context);
  const [repeats, elsewhere] = await Promise.all([
    earlierConfirmedSends(input.prisma, input.context.spaceId, campaignId, emails, {
      userId: input.context.userId,
      roleId: input.roleId,
    }),
    sendingElsewhere(
      input.prisma,
      async (id) => {
        const campaign = await read("native_instantly_get_campaign", { campaign_id: id });
        if (!campaign) throw new Error("unread");
        return campaign;
      },
      { spaceId: input.context.spaceId, serverId: input.route.resourceId, campaignId, emails },
    ),
  ]);
  return { repeats, elsewhere };
}

/**
 * Why a confirmed activation must not go out: the emails or people changed after its card was
 * shown, so it no longer shows what would be sent. Undefined when it still matches.
 */
export class ApprovalSourceUnavailable extends Error {
  constructor() {
    super("The approved email has not been dispatched. Its current recipients and content could not be verified.");
  }
}

export async function activationCardChanged(
  input: SendCardInput,
  shown: unknown,
): Promise<string | undefined> {
  const route = input.route;
  const saved = (shown as { instantlyActivationCard?: unknown } | null)?.instantlyActivationCard;
  if (route?.connectorId !== "mcp" || route.toolName !== ACTIVATE || !route.resourceId)
    return undefined;
  if (typeof saved !== "string")
    return "Nothing was sent: this send's card was not recorded, so what it showed is not known.";
  const { campaignId, display } = await describeSend({
    prisma: input.prisma,
    connector: input.connector,
    context: input.context,
    route: { ...route, resourceId: route.resourceId },
    args: input.args,
    threadId: input.threadId,
    spaceId: input.context.spaceId,
    executionId: input.executionId,
  });
  if (display.sourceUnavailable) throw new ApprovalSourceUnavailable();
  const target = (
    shown as {
      instantlyActivationTarget?: {
        campaignId: string;
        roleId: string | null;
        resourceId: string;
        revision: string | number | null;
        mailbox: string | null;
        status: string | null;
      };
    } | null
  )?.instantlyActivationTarget;
  if (
    target &&
    (target.campaignId !== campaignId ||
      target.roleId !== input.roleId ||
      target.resourceId !== route.resourceId ||
      target.revision !== (route.resourceRevision ?? null) ||
      target.mailbox !== display.mailbox ||
      target.status !== display.status)
  )
    return "Nothing was sent: the role's email, sender, connection or sending status changed after approval.";
  const refusal = display.refusal ?? campaignFieldRefusal(display);
  if (refusal) return refusal;
  const shownRepeats = (shown as { instantlyActivationRepeats?: unknown } | null)
    ?.instantlyActivationRepeats;
  if (input.args.resend === true && campaignId) {
    // The approval covers the repeats its card showed; anyone emailed since needs a new card.
    const { repeats, elsewhere } = await earlierFirstEmails(
      { ...input, route: { ...route, resourceId: route.resourceId } },
      campaignId,
      display.recipients.map((recipient) => recipient.email),
    );
    const known = new Set(Array.isArray(shownRepeats) ? shownRepeats : []);
    const fresh = [...new Set([...repeats.keys(), ...elsewhere.keys()])].filter(
      (email) => !known.has(email),
    );
    if (fresh.length)
      return `Nothing was sent: ${fresh.join(", ")} got a first email from another send after this card was shown.`;
  }
  return campaignSendCardHash(sendCard(display, input.args.send_now === true, input.args.send_at)) === saved
    ? undefined
    : "Nothing was sent: the emails or people changed after this card was shown, so it no longer shows what would go out.";
}

/** Check the exact recipients the recruiter saw against the account's accepted inbound mail.
 * The first durable wake records arrival even for a delayed or cross-subject message. The
 * dispatch learns only whether the recipient wrote again, never another role's mail content.
 */
export async function candidateMailCardRefusal(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string; roleId: string | null },
  emails: string[],
  createdAt: Date,
  shown?: unknown,
  candidate?: ReviewedCandidateAddress,
): Promise<string | undefined> {
  if (!emails.length) return undefined;
  // A first private address may exist only on the approved card, before any delivery.
  if (candidate) {
    if (candidate.roleId !== scope.roleId) return "The approved role changed. Nothing was sent.";
    const [person] = await readRoleDecisionPeople(
      prisma, { ...scope, email: "", isDeploymentOwner: false }, candidate.roleId, [candidate.candidateKey],
    );
    if (!person) return "Could not verify the approved candidate in this role. Nothing was sent.";
    if (person.removedAt) return "The approved candidate was removed from this role. Nothing was sent.";
  }
  const stops = await outreachStops(prisma, scope, scope.roleId, emails);
  if (stops.size) return outreachStopRefusal(stops, true);
  const state = await candidateMailSinceApproval(prisma, scope, emails, createdAt, shown);
  if (state === "wait")
    return "Nothing was sent. A recipient has a new message awaiting review. Request a fresh approval once it has been reviewed.";
  if (state === "renew")
    return "Nothing was sent. A recipient sent another message after this card was prepared. Review their latest correspondence and request a new approval for any reply or outreach.";
  return undefined;
}

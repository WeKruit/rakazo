import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import {
  GMAIL_MCP_ENDPOINT,
  GOOGLE_CALENDAR_ENDPOINT,
  PLACEHOLDER_NOTE,
  unfilledPlaceholder,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  campaignSendCardHash,
  candidateMailSinceApproval,
  earlierConfirmedSends,
} from "@rakazo/db";
import type { SendCardDisplay } from "./approval-ask.js";
import { describeSend, sendCard } from "./campaign-send-card.js";
import { recruiterScreenLanguage } from "./recruiter-language.js";
import { repeatedSendRefusal } from "./campaign-send-record.js";
import { gmailReplyCard, gmailSenderForCard, isGmailReplySend } from "./gmail-reply-approval.js";
import {
  GOOGLE_CALENDAR_EVENT_WRITES,
  googleCalendarApprovalFacts,
} from "./google-calendar-approval.js";
import { senderApprovalDisplay } from "./instantly-senders.js";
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
const SENDER = "native_instantly_ensure_sender";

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

/** The card a sending tool shows for this call, or undefined for a send whose arguments say it. */
export async function prepareSendCard(input: SendCardInput): Promise<PreparedSendCard | undefined> {
  const { route, args } = input;
  if (route?.connectorId !== "mcp") return undefined;
  if (
    input.endpoint === GOOGLE_CALENDAR_ENDPOINT &&
    GOOGLE_CALENDAR_EVENT_WRITES.includes(route.toolName)
  ) {
    const calendar = await googleCalendarApprovalFacts({
      connector: input.connector,
      context: input.context,
      route,
      args,
      authorize: async (read) => {
        await requireMcpToolAssignment(input.prisma, input.context, read, read.toolName);
      },
    });
    if (route.toolName !== "create_event" && !calendar.originalEvent)
      throw new Error(
        "The original calendar event could not be read. Open the linked event before changing it.",
      );
    return { request: args, display: { calendar } };
  }
  if (route.toolName === ACTIVATE && route.resourceId)
    return activationCard({ ...input, route: { ...route, resourceId: route.resourceId } });
  if (route.toolName === SENDER) {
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
  // Someone this account already sent a first email from another campaign: refused without
  // resend; with it, the card shows when.
  const repeats = emails.length
    ? await earlierConfirmedSends(input.prisma, input.context.spaceId, campaignId, emails).catch(
        () => new Map<string, string>(),
      )
    : new Map<string, string>();
  display.recipients = display.recipients.map((recipient) => {
    const at = repeats.get(recipient.email.toLowerCase());
    return at ? { ...recipient, alreadyEmailedAt: at } : recipient;
  });
  const stops = emails.length
    ? await outreachStops(input.prisma, input.context, input.roleId, emails)
    : new Map();
  const emailsShown = [
    display.firstEmail,
    ...(display.followUps ?? []),
    ...display.recipients.flatMap((recipient) => [
      recipient.firstEmail,
      ...(recipient.followUps ?? []),
    ]),
  ];
  const refusal =
    (stops.size ? outreachStopRefusal(stops) : undefined) ??
    (repeats.size && args.resend !== true ? repeatedSendRefusal(repeats) : undefined) ??
    display.refusal ??
    (display.firstEmail === null
      ? "Nothing was sent: this campaign has no email saved yet."
      : undefined) ??
    (emailsShown.some((email) => email && unfilledPlaceholder(`${email.subject}\n${email.body}`))
      ? PLACEHOLDER_NOTE
      : undefined) ??
    (display.recipientCount === 0
      ? "Nothing was sent: this campaign has no recipients yet."
      : undefined);
  if (refusal) throw new Error(refusal);
  const card = sendCard(display, args.send_now === true);
  return {
    request: args,
    display: { instantlyActivation: display, language: await recruiterScreenLanguage(input.prisma, input.context) },
    // The executor's keys: the send checks this hash, and a waiting card is found by it.
    evidence: {
      instantlyActivationCard: campaignSendCardHash(card),
      instantlyActivationShown: card,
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
    return "Nothing was sent: the campaign, sender, connection or campaign status changed after approval.";
  if (display.refusal) return display.refusal;
  return campaignSendCardHash(sendCard(display, input.args.send_now === true)) === saved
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
): Promise<string | undefined> {
  if (!emails.length) return undefined;
  const stops = await outreachStops(prisma, scope, scope.roleId, emails);
  if (stops.size) return outreachStopRefusal(stops, true);
  const state = await candidateMailSinceApproval(prisma, scope, emails, createdAt, shown);
  if (state === "wait")
    return "Nothing was sent. A recipient has a new message awaiting review. Request a fresh approval once it has been reviewed.";
  if (state === "renew")
    return "Nothing was sent. A recipient sent another message after this card was prepared. Review their latest correspondence and request a new approval for any reply or outreach.";
  return undefined;
}

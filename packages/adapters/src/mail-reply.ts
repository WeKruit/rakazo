import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import type { MailReply, RecruitingCorrespondence } from "@rakazo/contracts";
import { inboxThreadKey, MailReplySchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import addressparser from "nodemailer/lib/addressparser";
import { instantlyThreadCorrespondent, receivedInstantlyAnchor } from "./instantly-reply.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Mail providers treat a whole address case-insensitively (RFC 5321 §2.4 allows either). */
const sameAddress = (left: unknown, right: unknown): boolean =>
  typeof left === "string" &&
  typeof right === "string" &&
  left.trim().toLowerCase() === right.trim().toLowerCase();
export const replyAddresses = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(replyAddresses)
    : typeof value === "string"
      ? addressparser(value).flatMap((entry) => (entry.address ? [entry.address] : []))
      : [];
/**
 * The reply's original email, or an error naming the id that matched nothing and the emails this
 * role did receive in that mailbox (branch play 11-29, candidate-long-conversation: the agent
 * copied a 36-character id with one character dropped, was told only "unavailable", and retried
 * the same id three times). Anthropic, "Writing effective tools for agents": errors say what
 * went wrong in terms the agent can act on.
 */
export async function mailReplyFromKnownAnchor(
  prisma: Pick<PrismaClient, "recruitingInboxMessage">,
  route: ConnectorRoute,
  args: Record<string, unknown>,
  original: Record<string, unknown>,
  roleId: string | null | undefined,
): Promise<MailReply> {
  const found = route.resourceId && typeof original.id === "string";
  if (found && instantlyThreadCorrespondent(original))
    return mailReplyFromAnchor(route, args, original);
  const threadKey =
    found && typeof original.eaccount === "string" && typeof original.thread_id === "string"
      ? inboxThreadKey({
          sourceId: route.resourceId!,
          organizationId: null,
          mailbox: original.eaccount,
          threadId: original.thread_id,
        })
      : undefined;
  const received =
    roleId && route.resourceId
      ? await prisma.recruitingInboxMessage.findMany({
          where: {
            roleId,
            sourceId: route.resourceId,
            direction: "received",
            ...(threadKey ? { threadKey } : {}),
          },
          orderBy: { messageAt: "desc" },
          take: 10,
          select: { email: true },
        })
      : [];
  const known = received.flatMap(({ email }) => {
    const { id, sender, date } = (email ?? {}) as Record<string, unknown>;
    return typeof id === "string"
      ? [`${id.slice(id.indexOf(":") + 1)} (from ${String(sender)}, ${String(date)})`]
      : [];
  });
  throw new Error(
    [
      found
        ? `The selected email ${String(original.id)} is not one person's thread with this mailbox. Use the provider ID of the latest email in that person's thread.`
        : `No email in this mailbox has the id "${String(args.reply_to_uuid ?? "")}".`,
      known.length ? `Emails this role received there, newest first: ${known.join("; ")}.` : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
}

export function mailReplyFromAnchor(
  route: ConnectorRoute,
  args: Record<string, unknown>,
  original: Record<string, unknown>,
): MailReply {
  if (!route.resourceId || typeof original.id !== "string")
    throw new Error("The original email is unavailable.");
  const correspondent = instantlyThreadCorrespondent(original);
  if (!correspondent)
    throw new Error("Select an email in one person's thread with this mailbox.");
  const body = object(args.body);
  const from =
    typeof args.eaccount === "string"
      ? args.eaccount
      : typeof original.eaccount === "string"
        ? original.eaccount
        : null;
  const to = replyAddresses(args.to ?? correspondent);
  const sourceId = route.resourceId;
  const threadId = typeof original.thread_id === "string" ? original.thread_id : null;
  // The provider workspace is not a CRM organization. Native mail indexes have no CRM org.
  const organizationId = null;
  const indexedMailbox = typeof original.eaccount === "string" ? original.eaccount : null;
  return {
    from: MailReplySchema.shape.from.parse(from),
    to,
    cc: replyAddresses(args.cc_address_email_list),
    bcc: replyAddresses(args.bcc_address_email_list),
    subject:
      typeof args.subject === "string"
        ? args.subject
        : `Re: ${typeof original.subject === "string" ? original.subject.replace(/^(re:\s*)+/iu, "") : ""}`,
    body:
      typeof args.body_text === "string"
        ? args.body_text
        : typeof body?.text === "string"
          ? body.text
          : htmlToPlainText(String(args.body_html ?? body?.html ?? "")),
    inReplyTo: {
      emailId: original.id,
      sourceId,
      threadId,
      subject: typeof original.subject === "string" ? original.subject : null,
      sender: typeof original.from_address_email === "string" ? original.from_address_email : null,
      direction: receivedInstantlyAnchor(original) ? "received" : "sent",
      ...receivedMailContent(
        object(original.body)?.text,
        object(original.body)?.html,
        original.content_preview,
      ),
      ...(indexedMailbox && threadId
        ? {
            inboxKey: inboxThreadKey({
              sourceId,
              organizationId,
              mailbox: indexedMailbox,
              threadId,
            }),
          }
        : {}),
    },
    status: "needs_approval",
    sentAt: null,
  };
}

/** Pin Gmail's existing connector session to the exact owned account, including on replay. */
export function gmailReplyRoute(route: ConnectorRoute, context: AdapterContext): ConnectorRoute {
  const accounts =
    context.connectedConnections?.filter(
      (item) =>
        item.connectorId === "composio" &&
        item.externalId.toLowerCase() === "gmail" &&
        (!route.resourceId || item.id === route.resourceId),
    ) ?? [];
  if (accounts.length !== 1 || !accounts[0]?.providerRef)
    throw new Error("Choose one connected sending mailbox before drafting this reply.");
  if (route.resourceRevision !== undefined && route.resourceRevision !== accounts[0].providerRef)
    throw new Error("This sending mailbox changed. Create a new reply draft.");
  return { ...route, resourceId: accounts[0].id, resourceRevision: accounts[0].providerRef };
}

export async function readGmailReplyCard(
  connector: ConnectorProvider,
  route: ConnectorRoute,
  args: Record<string, unknown>,
  context: AdapterContext,
  expected?: MailReply,
  recordReceived?: (email: RecruitingCorrespondence["emails"][number]) => Promise<void>,
): Promise<MailReply> {
  if (
    typeof args.thread_id !== "string" ||
    typeof args.recipient_email !== "string" ||
    !route.resourceId
  )
    throw new Error("Reply requires the original email thread and recipient.");
  const read = async (tool: string, arguments_: Record<string, unknown>) => {
    for await (const event of connector.execute(
      {
        tool,
        route: { ...route, toolName: tool },
        args: arguments_,
        executionId: `${context.operationId}:${tool}`,
      },
      context,
    )) {
      if (event.type === "error") throw new Error("The original email could not be verified.");
      if (event.type === "result") {
        const result = object(event.data);
        if (result?.successful === false || result?.error)
          throw new Error("The original email could not be verified.");
        const payload = object(result?.data) ?? result;
        if (payload?.successful === false || payload?.error)
          throw new Error("The original email could not be verified.");
        return object(payload?.data) ?? payload;
      }
    }
    throw new Error("The original email could not be verified.");
  };
  const userId = args.user_id ?? "me";
  const profile = await read("GMAIL_GET_PROFILE", { user_id: userId });
  const email =
    typeof profile?.emailAddress === "string"
      ? profile.emailAddress.trim().toLowerCase()
      : typeof profile?.email_address === "string"
        ? profile.email_address.trim().toLowerCase()
        : null;
  const thread = await read("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", {
    thread_id: args.thread_id,
    user_id: userId,
  });
  const returnedThread = thread?.threadId ?? thread?.thread_id ?? thread?.id;
  if (returnedThread !== undefined && returnedThread !== args.thread_id)
    throw new Error("Gmail returned a different email thread.");
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  const anchor = [...messages].reverse().find((value) => {
    const message = object(value);
    return (
      (!expected || (message?.messageId ?? message?.id) === expected.inReplyTo.emailId) &&
      (message?.threadId === undefined || message.threadId === args.thread_id) &&
      (message?.thread_id === undefined || message.thread_id === args.thread_id) &&
      !(Array.isArray(message?.labelIds) && message.labelIds.includes("SENT")) &&
      replyAddresses(message?.sender ?? message?.from).some((address) =>
        sameAddress(address, args.recipient_email),
      )
    );
  });
  const original = object(anchor);
  if (
    !email ||
    !original ||
    !replyAddresses(original.to ?? original.to_address).some((address) =>
      sameAddress(address, email),
    )
  )
    throw new Error("The original email does not match this mailbox and recipient.");
  const emailId = original.messageId ?? original.id;
  if (typeof emailId !== "string" || typeof original.subject !== "string")
    throw new Error("The original email is incomplete.");
  if (
    expected &&
    (expected.inReplyTo.sourceId !== route.resourceId ||
      expected.inReplyTo.threadId !== args.thread_id ||
      email !== expected.from ||
      original.subject !== expected.subject ||
      !sameAddress(args.recipient_email, expected.to[0]))
  )
    throw new Error("The original email or sending mailbox changed. Create a new reply draft.");
  const content = receivedMailContent(
    original.messageText ?? original.plaintextBody,
    original.htmlBody,
    original.snippet,
  );
  const sender = String(original.sender ?? original.from);
  const mailbox = {
    sourceId: route.resourceId,
    organizationId: null,
    mailbox: email,
    threadId: args.thread_id,
  };
  if (recordReceived) {
    const date =
      typeof original.internalDate === "string" && /^\d+$/.test(original.internalDate)
        ? new Date(Number(original.internalDate))
        : new Date(typeof original.date === "string" ? original.date : NaN);
    await recordReceived({
      id: `${route.resourceId}:${emailId}`,
      sourceId: route.resourceId,
      sourceName:
        context.connectedConnections?.find((c) => c.id === route.resourceId)?.displayName ??
        "Gmail",
      providerMessageId: emailId,
      providerThreadId: args.thread_id,
      eaccount: email,
      savedRead: null,
      direction: "received",
      sender,
      recipients: replyAddresses(original.to ?? original.to_address),
      subject: original.subject,
      body: content.receivedContent?.text ?? "",
      snippet: content.receivedContent?.isSnippet ?? true,
      date: Number.isFinite(date.getTime()) ? date.toISOString() : null,
      url: null,
    });
  }
  return {
    from: email,
    to: replyAddresses([
      args.recipient_email,
      ...(Array.isArray(args.extra_recipients) ? args.extra_recipients : []),
    ]),
    cc: replyAddresses(args.cc),
    bcc: replyAddresses(args.bcc),
    subject: original.subject,
    body:
      typeof args.message_body === "string"
        ? args.is_html === true
          ? htmlToPlainText(args.message_body)
          : args.message_body
        : "",
    inReplyTo: {
      emailId,
      sourceId: route.resourceId,
      threadId: args.thread_id,
      subject: original.subject,
      sender,
      ...content,
      ...(recordReceived ? { inboxKey: inboxThreadKey(mailbox) } : {}),
    },
    status: "needs_approval",
    sentAt: null,
  };
}

function receivedMailContent(text: unknown, html: unknown, snippet: unknown) {
  const full =
    typeof text === "string" && text.trim()
      ? text
      : typeof html === "string"
        ? htmlToPlainText(html)
        : "";
  if (full.trim()) return { receivedContent: { text: full, isSnippet: false } };
  return typeof snippet === "string" && snippet.trim()
    ? { receivedContent: { text: snippet, isSnippet: true } }
    : {};
}

/** The recorded card outcome is business state, not an instruction to repeat the original tool. */
export function mailReplyOutcome(reply: Pick<MailReply, "status">) {
  const outcome = {
    not_sent: "This draft closed before dispatch. No email was sent from this card. Other cards have their own receipts.",
    discarded:
      "The reply card was created and the user discarded it. Nothing was sent from this card.",
    failed: "The reply card recorded a definite send failure; it was not sent.",
    unknown: "The reply card has unconfirmed delivery: whether it was sent is not known yet.",
    sent: "The reply card has a verified sent receipt: it was sent.",
    sending: "The reply card is still sending; delivery is not confirmed yet.",
    needs_approval: "The reply card already exists and awaits the user's Send or Discard choice.",
  };
  return outcome[reply.status];
}

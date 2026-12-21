import { randomUUID } from "node:crypto";
import type { AdapterContext, ConnectorProvider } from "@rakazo/adapter-kit";
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import { RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import type { MailHeaders } from "@rakazo/core";
import {
  automaticReplyKind,
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  GMAIL_MCP_ENDPOINT,
  userConnectionAt,
} from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { type PrismaClient } from "@rakazo/db"
import { readRecruitingGmailSends } from "@rakazo/domain/mail";
import { getLogger } from "@rakazo/logging";
import addressparser from "nodemailer/lib/addressparser";
import { GMAIL_THREAD_SIGNALS, gmailThreadSignals } from "./gmail-message.js";
import { readInstantlyEmailPage } from "./instantly-reply.js";
import { instantlyInboxRow } from "./recruiting-live-correspondence.js";
import type { RecruitingRoleReply } from "./recruiting-tools.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";

/**
 * The mail a reply check-in reads besides a role's own mailbox: the one-off campaigns a
 * conversation created outside a role, and the recruiter's own Gmail threads it emailed people
 * from. Each is read with the connector tool the agent uses, by a member it is assigned to.
 */

type Conversation = { id: string; spaceId: string; userId: string };
type InboxRow = RecruitingCorrespondence["emails"][number];
/**
 * Replies to report, and the mail read (sent and received) as rows the account Inbox stores.
 * These reads page to the end, so they always cover the whole window or throw.
 */
export type CheckinReply = RecruitingRoleReply & { original?: InboxRow };
type Reads = { replies: CheckinReply[]; rows: InboxRow[] };
const CATALOG_TOOL = "__rakazoCatalogTool";
/** Saved tool calls are read in pages of this size, to the end of the window. */
const CALLS_PAGE = 200;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export async function readTool(
  deps: { prisma: PrismaClient; connector: Pick<ConnectorProvider, "execute"> },
  conversation: Conversation,
  memberBotIds: readonly string[],
  serverId: string,
  tool: string,
  args: Record<string, unknown>,
  context: AdapterContext,
): Promise<unknown> {
  const assignment = await deps.prisma.botMcpServer.findFirst({
    where: {
      spaceId: conversation.spaceId,
      userId: conversation.userId,
      botId: { in: [...memberBotIds] },
      serverId,
      server: { enabled: true },
    },
    select: { botId: true, server: { select: { revision: true } } },
  });
  if (!assignment) throw new Error("no member reads this mail");
  let result: unknown;
  for await (const event of deps.connector.execute(
    {
      tool,
      route: {
        connectorId: "mcp",
        resourceId: serverId,
        resourceRevision: assignment.server.revision,
        toolName: tool,
      },
      args,
      executionId: randomUUID(),
    },
    { ...context, botId: assignment.botId },
  )) {
    // Keep the connector's reason (a provider limit, a refused connection) in the job's error.
    if (event.type === "error") throw new Error(`mail read failed: ${event.message}`);
    if (event.type === "result") {
      if (record(event.data)?.isError === true) throw Error("The mail provider refused this read");
      result = event.data;
    }
  }
  const structured = record(record(result)?.structuredContent);
  // The connector's own reads (not a remote MCP tool) answer with the object itself.
  return structured?.result ?? mcpObject(result) ?? structured ?? record(result);
}

/** The campaigns this conversation created to email people outside a role. */
export async function directCampaigns(prisma: PrismaClient, conversation: Conversation) {
  const effects = await prisma.externalEffect.findMany({
    where: {
      spaceId: conversation.spaceId,
      kind: "instantly_role_campaign",
      status: "completed",
      request: { path: ["direct"], equals: true },
      run: {
        threadId: conversation.id,
        userId: conversation.userId,
        spaceId: conversation.spaceId,
      },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { request: true, result: true },
  });
  return effects.flatMap((effect) => {
    const serverId = record(effect.request)?.serverId;
    const campaignId = record(effect.result)?.campaignId;
    return typeof serverId === "string" && typeof campaignId === "string"
      ? [{ serverId, campaignId }]
      : [];
  });
}

/** Received emails from `since` on in the one-off campaigns a conversation created. */
export async function directRepliesSince(
  deps: { prisma: PrismaClient; connector: Pick<ConnectorProvider, "execute"> },
  conversation: Conversation,
  memberBotIds: readonly string[],
  campaigns: readonly { serverId: string; campaignId: string }[],
  context: AdapterContext,
  since: string,
): Promise<Reads> {
  const replies: CheckinReply[] = [];
  const rows: InboxRow[] = [];
  const names = await serverNames(
    deps.prisma,
    conversation,
    campaigns.map((campaign) => campaign.serverId),
  );
  for (const { serverId, campaignId } of campaigns) {
    const name = names.get(serverId);
    const cursors = new Set<string>();
    let after: string | undefined;
    // Newest first: page on until a page reaches past the window or the list ends.
    for (let inWindow = true; inWindow; ) {
      const page = readInstantlyEmailPage(
        await readTool(
          deps,
          conversation,
          memberBotIds,
          serverId,
          "list_emails",
          { campaign_id: campaignId, limit: 50, ...(after ? { starting_after: after } : {}) },
          context,
        ),
      );
      if (!page) throw new Error("unreadable mail page");
      for (const email of page.items) {
        if (email.campaign_id !== campaignId) continue;
        if (name) rows.push(instantlyInboxRow({ id: serverId, name }, email, campaignId, false));
        if (Date.parse(email.timestamp_email) < Date.parse(since)) inWindow = false;
        else if (email.ue_type === 2)
          replies.push({
            id: email.id,
            crmCandidateId: "",
            name: null,
            email: email.from_address_email ?? email.lead ?? null,
            at: email.timestamp_email,
            from: email.from_address_email ?? null,
            subject: email.subject,
            body:
              email.body.text ||
              (email.body.html ? htmlToPlainText(email.body.html) : (email.content_preview ?? "")),
            // Instantly's own flag for mail an autoresponder sent.
            automatic: email.is_auto_reply ? "automatic_reply" : null,
          });
      }
      after = page.next_starting_after;
      if (!after) break;
      if (cursors.has(after)) throw new Error("mail pages repeat");
      cursors.add(after);
    }
  }
  return { replies, rows };
}

/** The names of this user's connections, as the Inbox shows a message's source. */
async function serverNames(
  prisma: PrismaClient,
  conversation: Conversation,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const servers = await prisma.mcpServer.findMany({
    where: {
      id: { in: [...new Set(ids)] },
      userId: conversation.userId,
      spaceId: conversation.spaceId,
    },
    select: { id: true, name: true },
  });
  return new Map(servers.map((server) => [server.id, server.name]));
}

export type GmailSend = {
  serverId: string;
  threadId: string;
  messageId: string;
  to: string;
  mailbox?: string | null;
};

/** A saved tool call's route, arguments and result body, from its record. */
function savedCall(effect: { request: unknown; result: unknown }) {
  const direct = boundDirectApprovalDetails(effect.request, CATALOG_TOOL);
  const catalog = direct ? undefined : catalogApprovalDetails(effect.request, CATALOG_TOOL);
  const route = direct?.route ?? catalog?.route;
  const args = direct?.args ?? record(catalog?.args.arguments);
  if (route?.connectorId !== "mcp" || !args) return undefined;
  const envelope = record(effect.result);
  const body = mcpObject(envelope?.providerResult ?? envelope);
  return { route, args, result: record(body?.result) ?? body };
}
export type SavedCall = NonNullable<ReturnType<typeof savedCall>>;

const sentRecord = (call: SavedCall) =>
  call.route.toolName === "send_message" &&
  call.result?.sent === true &&
  typeof call.result.threadId === "string" &&
  typeof call.result.messageId === "string" &&
  typeof call.result.to === "string"
    ? {
        threadId: call.result.threadId,
        messageId: call.result.messageId,
        to: call.result.to,
        mailbox: typeof call.result.from === "string" ? call.result.from : null,
      }
    : undefined;

/** Conversations that sent email from a recruiter's own Gmail since `since`, newest first. */
export async function recentGmailSenders(
  prisma: PrismaClient,
  since: Date,
  take: number,
): Promise<string[]> {
  // A recruiter's own mailbox is a mail source only while it is a user connection.
  if (!userConnectionAt(GMAIL_MCP_ENDPOINT)) return [];
  const servers = await prisma.mcpServer.findMany({
    where: { endpoint: GMAIL_MCP_ENDPOINT, enabled: true },
    select: { id: true },
  });
  const gmail = new Set(servers.map((server) => server.id));
  if (!gmail.size) return [];
  const [archived, recorded] = await Promise.all([
    readRecruitingGmailSends(prisma, since, { take }),
    gmailSenders(prisma, since, take, (call) => gmail.has(call.route.resourceId)),
  ]);
  return [...new Set([...archived.map((row) => row.conversationId), ...recorded])].slice(0, take);
}

/**
 * Conversations that emailed people in these Gmail threads, by connection: the ones a mailbox
 * notice's changed threads belong to.
 */
export async function gmailSendersInThreads(
  prisma: PrismaClient,
  threads: ReadonlyMap<string, ReadonlySet<string>>,
  since: Date,
  take: number,
): Promise<string[]> {
  if (!threads.size) return [];
  const [archived, recorded] = await Promise.all([
    readRecruitingGmailSends(prisma, since, { threads, take }),
    gmailSenders(prisma, since, take, (call, sent) =>
      Boolean(threads.get(call.route.resourceId)?.has(sent.threadId)),
    ),
  ]);
  return [...new Set([...archived.map((row) => row.conversationId), ...recorded])].slice(0, take);
}

async function gmailSenders(
  prisma: PrismaClient,
  since: Date,
  take: number,
  wanted: (call: SavedCall, sent: NonNullable<ReturnType<typeof sentRecord>>) => boolean,
): Promise<string[]> {
  // The send's route names the Gmail connection, whichever tool the agent called it through.
  const effects = await prisma.externalEffect.findMany({
    where: {
      kind: { endsWith: "send_message" },
      status: "completed",
      createdAt: { gte: since },
      request: { path: ["0"], equals: CATALOG_TOOL },
    },
    orderBy: { createdAt: "desc" },
    take,
    select: { request: true, result: true, run: { select: { threadId: true } } },
  });
  return [
    ...new Set(
      effects.flatMap((effect) => {
        const call = savedCall(effect);
        const sent = call && sentRecord(call);
        return call && sent && wanted(call, sent) ? [effect.run.threadId] : [];
      }),
    ),
  ];
}

/** The tool calls this conversation's agents made from `since` on, newest first. */
export async function conversationCalls(
  prisma: PrismaClient,
  conversation: Conversation,
  since: Date,
): Promise<SavedCall[]> {
  const calls: SavedCall[] = [];
  for (let skip = 0; ; skip += CALLS_PAGE) {
    const effects = await prisma.externalEffect.findMany({
      where: {
        spaceId: conversation.spaceId,
        status: "completed",
        updatedAt: { gte: since },
        request: { path: ["0"], equals: CATALOG_TOOL },
        run: {
          threadId: conversation.id,
          userId: conversation.userId,
          spaceId: conversation.spaceId,
        },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      skip,
      take: CALLS_PAGE,
      select: { request: true, result: true },
    });
    for (const effect of effects) {
      const call = savedCall(effect);
      if (call) calls.push(call);
    }
    if (effects.length < CALLS_PAGE) return calls;
  }
}

/**
 * The emails the conversation's agents already read by id: an Instantly email or a Gmail message
 * fetched on its own, or every message of a Gmail thread read in full.
 */
export function seenEmailIds(calls: readonly SavedCall[]): Set<string> {
  return new Set(
    calls.flatMap((call) => {
      const tool = call.route.toolName;
      if (tool === "get_email" || tool === "native_instantly_get_email")
        return typeof call.args.id === "string" ? [call.args.id] : [];
      if (tool === "get_message")
        return typeof call.args.messageId === "string" ? [call.args.messageId] : [];
      const messages = tool === "get_thread" ? call.result?.messages : undefined;
      return Array.isArray(messages)
        ? messages.flatMap((message) => {
            const id = record(message)?.id;
            return typeof id === "string" ? [id] : [];
          })
        : [];
    }),
  );
}

/**
 * The names the recruiter gave the people this conversation emailed, by address, from the
 * recipients of its own send calls ("Ada Lin <ada@…>" or a lead's first and last name): a reply
 * is reported under the name on our record, never one the agent guesses.
 */
// The calls that send mail or put a person in a campaign; a draft or any other call names nobody.
const ADDRESSING_TOOLS = new Set([
  "ensure_role_campaign",
  "send_message",
  "send_email",
  "reply_to_email",
  "create_lead",
  "add_leads",
  "add_leads_to_campaign_or_list_bulk",
]);
export function recipientNames(calls: readonly SavedCall[]): Map<string, string> {
  const names = new Map<string, string>();
  const add = (email: unknown, name: unknown) => {
    if (typeof email !== "string" || typeof name !== "string" || !name.trim()) return;
    const key = email.trim().toLowerCase();
    if (!names.has(key)) names.set(key, name.trim());
  };
  // Calls come newest first, so a later correction of a name wins.
  const addressing = (call: SavedCall) =>
    ADDRESSING_TOOLS.has(call.route.toolName.replace(/^native_(?:instantly_)?/, ""));
  for (const call of calls.filter(addressing))
    for (const field of ["recipients", "to", "leads"]) {
      const value = call.args[field];
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === "string")
          for (const parsed of addressparser(item)) add(parsed.address, parsed.name);
        const lead = record(item);
        if (lead)
          add(
            lead.email,
            [lead.first_name ?? lead.firstName, lead.last_name ?? lead.lastName]
              .filter((part) => typeof part === "string" && part.trim())
              .join(" "),
          );
      }
    }
  return names;
}

/** The emails this conversation sent from the recruiter's own Gmail, by their saved receipts. */
export async function gmailSends(
  prisma: PrismaClient,
  conversation: Conversation,
  calls: readonly SavedCall[],
  since: Date,
): Promise<GmailSend[]> {
  const archived = await readRecruitingGmailSends(prisma, since, { conversation });
  const sends = calls.flatMap((call): GmailSend[] => {
    const sent = sentRecord(call);
    return sent ? [{ serverId: call.route.resourceId, ...sent }] : [];
  });
  if (!sends.length) return archived;
  const gmail = await prisma.mcpServer.findMany({
    where: {
      id: { in: [...new Set(sends.map((send) => send.serverId))] },
      userId: conversation.userId,
      spaceId: conversation.spaceId,
      enabled: true,
      endpoint: GMAIL_MCP_ENDPOINT,
    },
    select: { id: true },
  });
  const ids = new Set(gmail.map((server) => server.id));
  const unique = new Map<string, GmailSend>();
  for (const send of [...sends.filter((send) => ids.has(send.serverId)), ...archived])
    unique.set(JSON.stringify([send.serverId, send.messageId, send.to]), send);
  return [...unique.values()];
}

export const mailHeaderAddress = (value: unknown) =>
  typeof value === "string" ? addressparser(value)[0]?.address?.trim().toLowerCase() : undefined;

/** Mailbox addresses as delivered in the original To, Cc and Bcc headers. */
export function gmailRecipientAddresses(message: Record<string, unknown>): string[] {
  const headers = [message.toRecipients, message.ccRecipients, message.bccRecipients]
    .flatMap((header) => Array.isArray(header) ? header : [])
    .filter((line): line is string => typeof line === "string");
  return addressparser(headers.join(",")).flatMap((entry) =>
    entry.address ? [entry.address.trim().toLowerCase()] : [],
  );
}

/** Original Gmail fields shared by the mailbox scan and the conversation that emailed the thread. */
export function gmailEnvelopeFields(message: Record<string, unknown>) {
  const body =
    typeof message.plaintextBody === "string"
      ? message.plaintextBody
      : typeof message.htmlBody === "string"
        ? htmlToPlainText(message.htmlBody)
        : null;
  const files = Array.isArray(message.attachments)
    ? message.attachments.flatMap((raw: unknown) => {
        const file = record(raw);
        return typeof file?.filename === "string"
          ? [
              {
                name: file.filename,
                ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType } : {}),
              },
            ]
          : [];
      })
    : undefined;
  return {
    body: body ?? (typeof message.snippet === "string" ? message.snippet : ""),
    snippet: body === null && typeof message.snippet === "string" && message.snippet.length > 0,
    ...(files ? { receivedFiles: files } : {}),
    ...(typeof message.originalMessageId === "string"
      ? { originalProviderMessageId: message.originalMessageId }
      : {}),
  };
}

/**
 * Messages from `since` on in the Gmail threads this conversation emailed people from that the
 * mailbox received: from the person the email went to, another address of theirs, a colleague
 * or the mail system's bounce (Gmail labels every message the mailbox sent SENT). The id is
 * Gmail's message id, the one the agent reads. Mail not yet `reported` has its automatic-mail
 * headers read, one metadata read per thread.
 */
export async function gmailRepliesSince(
  deps: { prisma: PrismaClient; connector: Pick<ConnectorProvider, "execute"> },
  conversation: Conversation,
  memberBotIds: readonly string[],
  sends: readonly GmailSend[],
  context: AdapterContext,
  since: string,
  reported: ReadonlySet<string>,
): Promise<Reads & { complete: boolean }> {
  const threads = new Map<string, GmailSend[]>();
  for (const send of sends) {
    const key = `${send.serverId}\n${send.threadId}`;
    threads.set(key, [...(threads.get(key) ?? []), send]);
  }
  let complete = true;
  const replies: CheckinReply[] = [];
  const rows: InboxRow[] = [];
  const names = await serverNames(
    deps.prisma,
    conversation,
    sends.map((send) => send.serverId),
  );
  for (const group of threads.values()) {
    const { serverId, threadId } = group[0]!;
    const fresh: CheckinReply[] = [];
    const thread = record(
      await readTool(
        deps,
        conversation,
        memberBotIds,
        serverId,
        "get_thread",
        { threadId, messageFormat: "FULL_CONTENT" },
        context,
      ),
    );
    const messages = thread?.messages;
    if (thread?.id !== threadId || !Array.isArray(messages)) throw new Error("unreadable thread");
    // Bind the live thread to the saved send before admitting any new original from it.
    const sent = new Map<string, string>();
    for (const value of messages) {
      const message = record(value);
      const mailbox = mailHeaderAddress(message?.sender);
      if (
        !mailbox ||
        typeof message?.id !== "string" ||
        (message.threadId && message.threadId !== threadId)
      )
        continue;
      const recipients = gmailRecipientAddresses(message);
      if (
        group.some(
          (send) =>
            send.messageId === message.id &&
            (!send.mailbox || mailHeaderAddress(send.mailbox) === mailbox) &&
            recipients.includes(mailHeaderAddress(send.to) ?? ""),
        )
      )
        sent.set(message.id, mailbox);
    }
    if (!sent.size) throw new Error("Gmail did not return the recorded original send.");
    if (thread?.nextPageToken || group.some((send) => !sent.has(send.messageId)))
      complete = false;
    const mailboxes = new Set(sent.values());
    const name = names.get(serverId);
    for (const value of messages) {
      const message = record(value);
      const from = mailHeaderAddress(message?.sender);
      const at = typeof message?.date === "string" ? Date.parse(message.date) : Number.NaN;
      if (typeof message?.id !== "string" || (message.threadId && message.threadId !== threadId)) {
        complete = false;
        continue;
      }
      const ours = sent.has(message.id);
      const own =
        sent.get(message.id) ??
        gmailRecipientAddresses(message).find((address) => mailboxes.has(address));
      if (!from || !own) {
        if (!from || !gmailRecipientAddresses(message).length) complete = false;
        continue;
      }
      // Without labels, mail from any address but the recruiter's own is received mail.
      const theirs =
        !ours &&
        (Array.isArray(message.labelIds) ? !message.labelIds.includes("SENT") : from !== own);
      if (!ours && !theirs) continue;
      const envelope = gmailEnvelopeFields(message);
      const row = name
        ? RecruitingCorrespondenceSchema.shape.emails.element.safeParse({
            id: `${serverId}:${message.id}`,
            sourceName: name,
            sourceId: serverId,
            providerMessageId: message.id,
            providerThreadId: threadId,
            ...(own ? { eaccount: own } : {}),
            savedRead: null,
            direction: ours ? "sent" : "received",
            sender: typeof message.sender === "string" ? message.sender : null,
            recipients: Array.isArray(message.toRecipients)
              ? message.toRecipients.filter((to): to is string => typeof to === "string")
              : [],
            subject: typeof message.subject === "string" ? message.subject : "",
            ...envelope,
            date: Number.isFinite(at) ? new Date(at).toISOString() : null,
            url: null,
          })
        : undefined;
      if (row?.success) rows.push(row.data);
      if (!row?.success || envelope.snippet || !Number.isFinite(at)) complete = false;
      if (!theirs || !(at >= Date.parse(since))) continue;
      fresh.push({
        id: message.id,
        ...(row?.success ? { original: row.data } : {}),
        crmCandidateId: "",
        name: null,
        email: from ?? null,
        at: new Date(at).toISOString(),
        from: from ?? null,
        subject: typeof message.subject === "string" ? message.subject : null,
        body: envelope.body,
      });
    }
    const signals = fresh.some((reply) => !reported.has(reply.id))
      ? await readTool(
          deps,
          conversation,
          memberBotIds,
          serverId,
          GMAIL_THREAD_SIGNALS,
          { threadId },
          context,
        )
          .then((result) => gmailThreadSignals(result, threadId))
          .catch(() => {
            // Unread headers mark nothing automatic: the agent reads the mail itself.
            getLogger().warn("recruiting.checkin.signals_unread", { threadId });
            return new Map<string, MailHeaders>();
          })
      : undefined;
    for (const reply of fresh) {
      const headers = signals?.get(reply.id);
      replies.push(headers ? { ...reply, automatic: automaticReplyKind(headers) } : reply);
    }
  }
  return { replies, rows, complete };
}

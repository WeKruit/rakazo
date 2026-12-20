import { requireInternalRecipients } from "./stage-delivery.js";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { inboxThreadKey } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, LITERAL_EMAIL_NOTE, literalEmailReady } from "@rakazo/core";
import type { McpServer, PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { z } from "zod";
import { readBoundedText } from "./connector-http.js";
import { describeArgumentError, sanitizeConnectorError, scopeRefusal } from "./connector-safety.js";
import { GmailAnswerError, gmailDispatchMessageId, gmailRawMessage, gmailReplyHeaders } from "./gmail-message.js";
import {
  GMAIL_SENT_RECEIPT,
  GMAIL_REPLY_HEADERS,
  GMAIL_SENDER,
  savedGmailReplyHeaders,
} from "./gmail-reply-approval.js";
import { ReviewedRolePdf, readGmailRolePdf } from "./gmail-role-attachment.js";
import { gmailRoleScope, requireGmailMailId } from "./gmail-role-mail.js";
import { ownMailboxSendingAllowed } from "./instantly-senders.js";
import { recordOwnMailboxSend, settleUnknownOwnMailboxSends } from "./own-mailbox-sends.js";
import { createSafeRemoteFetch, type RemoteTransportDependencies } from "./remote-mcp.js";
import { writeOutcomeUnknown } from "./send-outcome.js";

/** The recruiter's own Gmail `send_message`, at Gmail's official endpoint. */
export function isOwnGmailSend(tool: ConnectorTool, endpoint?: string | null): boolean {
  return (
    tool.route?.connectorId === "mcp" &&
    tool.route.toolName === "send_message" &&
    endpoint === GMAIL_MCP_ENDPOINT
  );
}

const GmailSendFields = z.strictObject({
  attachmentArtifactId: z
    .string()
    .min(1)
    .optional()
    .describe("The exact saved PDF version approved for this email in the current role."),
  to: z
    .array(z.email().max(254))
    .length(1)
    .describe("The one person this email is for. Never several people."),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(literalEmailReady, LITERAL_EMAIL_NOTE)
    .optional()
    .describe("A new email's subject. A reply (replyThreadId) carries its thread's subject."),
  body: z
    .string()
    .min(1)
    .refine((body) => body.trim().length > 0, "The email needs a body.")
    .max(50_000)
    .describe("Plain-text body.")
    .refine(literalEmailReady, LITERAL_EMAIL_NOTE),
  replyThreadId: z
    .string()
    .regex(/^[0-9a-f]{6,64}$/i)
    .optional()
    .describe("To follow up, the Gmail thread id of the earlier email to this person."),
  resend: z
    .boolean()
    .optional()
    .describe(
      "Only when the recruiter asks for a new separate email to someone this role already emailed (or this account in an unassigned chat), or asks to send again after an earlier email to them had an unknown outcome; that earlier email is looked up in the Sent folder first, and nothing goes out when it is there.",
    ),
});
export const GmailSendInput = GmailSendFields.refine(
  (input) => input.replyThreadId || input.subject,
  {
    message: "A new email needs a subject.",
    path: ["subject"],
  },
);

/** The sender and thread evidence this card showed, saved on its own effect while it was made. */
async function shownGmailApproval(
  prisma: PrismaClient,
  call: ConnectorCall,
  context: AdapterContext,
) {
  const effect = await prisma.externalEffect.findUnique({
    where: {
      idempotencyKey: call.executionId,
      spaceId: context.spaceId,
      run: { userId: context.userId, botId: context.botId },
    },
  });
  return effect?.spaceId === context.spaceId && effect.status === "executing"
    ? effect.result
    : undefined;
}

export async function* sendGmail(
  call: ConnectorCall,
  context: AdapterContext,
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    network?: RemoteTransportDependencies;
    timeoutMs: number;
    authorize: () => Promise<McpServer>;
    accessToken: (server: McpServer) => Promise<string | undefined>;
    verifySchedulingParent: (parentMessageId?: string) => Promise<void>;
  },
): AsyncIterable<ConnectorEvent> {
  const redactions: string[] = [];
  const safeFetch = createSafeRemoteFetch(deps.network?.fetch, deps.network?.resolveHostname);
  let posted = false;
  try {
    const input = GmailSendInput.parse(call.args);
    requireInternalRecipients(input.to);
    const server = await deps.authorize();
    if (server.endpoint !== GMAIL_MCP_ENDPOINT || server.transport !== "streamable_http")
      throw new IsolationError();
    // The default outreach route cannot attach a role PDF. Gmail may review and send
    // that exact file under its own human approval without changing the account's route.
    const assignedOutreach = !(await ownMailboxSendingAllowed(deps.prisma, context));
    if (assignedOutreach && !input.attachmentArtifactId && !input.replyThreadId)
      throw new Error("Use the assigned outreach mailbox for email without a role PDF.");
    const token = await deps.accessToken(server);
    if (!token) throw new Error(`${server.name} is not connected, so nothing was sent.`);
    redactions.push(token);
    const gmail = async (path: string, init?: RequestInit) => {
      const response = await safeFetch(
        new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`),
        {
          ...init,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(deps.timeoutMs)]),
        },
      );
      const { text } = await readBoundedText(response, 1_000_000);
      if (!response.ok) throw new GmailAnswerError(response.status, text);
      return JSON.parse(text) as Record<string, unknown>;
    };
    const mailbox = z
      .email()
      .parse((await gmail("profile")).emailAddress)
      .toLowerCase();
    if (call.route!.toolName === GMAIL_SENDER) {
      yield { type: "result", data: { mailbox } };
      return;
    }
    const findSent = async (key: string, original: { runId?: string; body: string }) => {
      const marker = gmailDispatchMessageId(server.id, mailbox, key);
      const page = await gmail(`messages?q=${encodeURIComponent("rfc822msgid:" + marker)}&labelIds=SENT&maxResults=2`);
      const hits = z.array(z.object({ id: z.string().min(1) })).safeParse(page.messages);
      if (!hits.success || hits.data.length !== 1 || page.nextPageToken) return undefined;
      const id = hits.data[0]!.id;
      const record = await gmail(`messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=Subject`);
      const parsed = z.object({ id: z.literal(id), threadId: z.string().min(1),
        labelIds: z.array(z.string()), payload: z.object({ headers: z.array(z.object({
          name: z.string(), value: z.string(),
        })) }),
      }).safeParse(record);
      if (!parsed.success || !parsed.data.labelIds.includes("SENT")) return undefined;
      const ids = parsed.data.payload.headers.filter(header => header.name.toLowerCase() === "message-id");
      if (ids.length !== 1 || ids[0]!.value.trim() !== marker) return undefined;
      const timestamp = Number(record.internalDate);
      if (original.runId && Number.isFinite(timestamp) && timestamp > 0) {
        await recordOwnMailboxSend(deps.prisma, { ...context, runId: original.runId }, {
          sourceId: server.id, sourceName: server.name, mailbox, to: input.to[0]!,
          subject: parsed.data.payload.headers.find(header => header.name.toLowerCase() === "subject")?.value ?? "",
          body: original.body, messageId: id, threadId: parsed.data.threadId,
          sentAt: new Date(timestamp).toISOString(),
        });
      }
      return { id, threadId: parsed.data.threadId };
    };
    if (call.route!.toolName === GMAIL_SENT_RECEIPT) {
      const found = await findSent(call.executionId, {runId: context.runId, body: input.body});
      yield { type: "result", data: found ? { structuredContent: { sent: true, to: input.to[0],
        from: mailbox, messageId: found.id, threadId: found.threadId } } : {} };
      return;
    }
    const readReply = async (threadId: string) =>
      gmailReplyHeaders(
        await gmail(
          `threads/${threadId}?format=metadata&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References`,
        ),
        threadId,
      );
    const preparing = call.route!.toolName === GMAIL_REPLY_HEADERS;
    const shown = preparing ? undefined : await shownGmailApproval(deps.prisma, call, context);
    const reply = input.replyThreadId
      ? savedGmailReplyHeaders(shown, input.replyThreadId)
      : undefined;
    if (!preparing) {
      if (input.replyThreadId && !reply?.threadFingerprint)
        throw new Error(
          "This card has no verified Gmail sender and thread. Read the conversation and prepare a new approval.",
        );
      const approvedMailbox = input.replyThreadId
        ? reply?.mailbox
        : z.object({ gmailMailbox: z.email() }).safeParse(shown).data?.gmailMailbox;
      if (!approvedMailbox || approvedMailbox !== mailbox)
        throw new Error(
          "The connected Gmail mailbox differs from the reviewed sender. Check the address and prepare a new approval.",
        );
    }
    if (input.replyThreadId) {
      const role = await gmailRoleScope(deps.prisma, context, server.id);
      await requireGmailMailId(
        deps.prisma,
        role && { ...role, mailbox },
        "providerThreadId",
        input.replyThreadId,
      );
      if (assignedOutreach) {
        // A Gmail follow-up keeps both the established provider thread and its candidate.
        const sent =
          role &&
          (await deps.prisma.recruitingInboxMessage.findFirst({
            where: {
              ...role,
              direction: "sent",
              sourceKind: "observed",
              AND: [
                { email: { path: ["providerThreadId"], equals: input.replyThreadId } },
                { OR: [
                  { email: { path: ["eaccount"], equals: mailbox } },
                  { threadKey: inboxThreadKey({
                    sourceId: server.id, organizationId: null, mailbox, threadId: input.replyThreadId,
                  }) },
                ] },
                { email: { path: ["recipients"], array_contains: [input.to[0]!.toLowerCase()] } },
              ],
            },
            select: { id: true },
          }));
        if (!sent) throw new IsolationError();
      }
    }
    if (preparing) {
      if (!input.replyThreadId) throw new Error("A reply needs replyThreadId.");
      yield { type: "result", data: { ...(await readReply(input.replyThreadId)), mailbox } };
      return;
    }
    // An earlier email to them with an unknown outcome is settled from the Sent folder first.
    const settled = await settleUnknownOwnMailboxSends(
      deps.prisma,
      context,
      input.to[0]!,
      findSent,
    );
    if (settled) {
      yield { type: "error", message: settled };
      return;
    }
    if (context.schedulingConfirmationEffectId)
      await deps.verifySchedulingParent(reply?.parentMessageId);
    if (reply && input.replyThreadId) {
      // Gmail's unsynchronized mailbox is authoritative. Compare immediately before the POST.
      const latest = await readReply(input.replyThreadId);
      if (
        latest.threadFingerprint !== reply.threadFingerprint ||
        latest.inReplyTo !== reply.inReplyTo ||
        latest.subject !== reply.subject ||
        JSON.stringify(latest.references) !== JSON.stringify(reply.references)
      )
        throw new Error(
          "The Gmail thread changed after the reply was shown. Read the latest conversation and prepare a new approval.",
        );
    }
    const subject = reply?.subject ?? input.subject!;
    const reviewed = z.object({ gmailAttachment: ReviewedRolePdf }).safeParse(shown)
      .data?.gmailAttachment;
    if (input.attachmentArtifactId !== reviewed?.id)
      throw new Error("This email and its approval must select the same PDF version.");
    const attachment = reviewed
      ? await readGmailRolePdf(deps.prisma, deps.artifacts, context, reviewed.id)
      : undefined;
    if (
      reviewed &&
      attachment &&
      (reviewed.hash !== attachment.metadata.hash ||
        reviewed.name !== attachment.metadata.name ||
        reviewed.version !== attachment.metadata.version ||
        reviewed.size !== attachment.metadata.size)
    )
      throw new Error("The PDF differs from the approved version. Review the attachment again.");

    posted = true;
    const sent = await gmail("messages/send", {
      method: "POST",
      body: JSON.stringify({
        raw: gmailRawMessage({
          messageId: gmailDispatchMessageId(server.id, mailbox, call.executionId),
          from: mailbox,
          to: input.to[0]!,
          subject,
          body: input.body,
          ...(attachment
            ? { attachment: { name: attachment.metadata.name, bytes: attachment.bytes } }
            : {}),
          reply,
        }),
        ...(input.replyThreadId ? { threadId: input.replyThreadId } : {}),
      }),
    });
    const sentAt = new Date().toISOString();
    // The send's record, keyed by the mailbox's own message and thread ids.
    if (typeof sent.id === "string")
      await recordOwnMailboxSend(deps.prisma, context, {
        sourceId: server.id,
        sourceName: server.name,
        mailbox,
        to: input.to[0]!,
        subject,
        body: input.body,
        messageId: sent.id,
        threadId: typeof sent.threadId === "string" ? sent.threadId : null,
        sentAt,
      });
    yield {
      type: "result",
      data: {
        structuredContent: {
          sent: true,
          ...(attachment ? { attachment: attachment.metadata } : {}),
          to: input.to[0],
          from: mailbox,
          subject,
          sentAt,
          messageId: sent.id,
          threadId: sent.threadId,
        },
      },
    };
  } catch (error) {
    const detail =
      error instanceof z.ZodError
        ? ` Invalid arguments: ${describeArgumentError(error)}`
        : error instanceof IsolationError
          ? ` ${scopeRefusal(error)}`
          : error instanceof Error
            ? ` ${sanitizeConnectorError(error, redactions)}`
            : " Check the current assigned connection.";
    // Gmail may have taken the request: its outcome is unknown, never "not sent".
    yield posted && writeOutcomeUnknown(error)
      ? {
          type: "error",
          message: `The email to ${String((call.args.to as unknown[] | undefined)?.[0])} has an unknown outcome: the request was sent to Gmail and no confirmation came back.${detail}`,
          outcome: "uncertain",
        }
      : { type: "error", message: `Email not sent.${detail}` };
  } finally {
    await safeFetch.close().catch(() => undefined);
  }
}

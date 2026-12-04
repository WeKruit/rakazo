import type { AdapterContext, ConnectorProvider, ConnectorRoute } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { z } from "zod";
import type { GmailReplyHeaders } from "./gmail-message.js";

/**
 * A Gmail reply's card shows the subject that goes out (P17: the recruiter confirms the exact
 * content). The thread's headers are read when the card is made and saved on the send's effect,
 * the way a calendar change saves the booking it showed; the approved send compares those saved
 * headers with the current thread before posting.
 */

/** The Gmail connector's internal read of a reply's thread headers; never offered as a tool. */
export const GMAIL_REPLY_HEADERS = "native_gmail_reply_headers";
export const GMAIL_SENT_RECEIPT = "native_gmail_sent_receipt";
export const GMAIL_SENDER = "native_gmail_sender";

const ReplyHeaders = z.object({
  mailbox: z.email().optional(),
  subject: z.string(),
  inReplyTo: z.string().optional(),
  parentMessageId: z.string().optional(),
  references: z.array(z.string()),
  threadFingerprint: z.string().optional(),
});
const SavedReplyHeaders = z.object({ replyThreadId: z.string(), headers: ReplyHeaders });

/** The headers a reply's card showed, from its effect's saved result, for this exact thread. */
export function savedGmailReplyHeaders(
  result: unknown,
  replyThreadId: string,
): GmailReplyHeaders | undefined {
  const saved = SavedReplyHeaders.safeParse(
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { gmailReplyHeaders?: unknown }).gmailReplyHeaders
      : undefined,
  );
  return saved.success && saved.data.replyThreadId === replyThreadId
    ? saved.data.headers
    : undefined;
}

/** Whether a call is a reply from the recruiter's own Gmail, whose card needs its thread's headers. */
export const isGmailReplySend = (
  route: ConnectorRoute | undefined,
  args: Record<string, unknown>,
) =>
  route?.connectorId === "mcp" &&
  route.toolName === "send_message" &&
  typeof args.replyThreadId === "string";

type GmailCardInput = {
  connector: Pick<ConnectorProvider, "execute">;
  context: AdapterContext;
  route: ConnectorRoute;
  args: Record<string, unknown>;
  executionId: string;
};

export async function gmailSenderForCard(input: GmailCardInput): Promise<string> {
  for await (const event of input.connector.execute(
    {
      tool: GMAIL_SENDER,
      route: { ...input.route, toolName: GMAIL_SENDER },
      args: input.args,
      executionId: `${input.executionId}:sender`,
    },
    input.context,
  )) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "result") return z.object({ mailbox: z.email() }).parse(event.data).mailbox;
  }
  throw new Error("Gmail could not verify the sending address for this approval.");
}

/**
 * A Gmail reply's card: the call's own arguments with the subject its thread gives, and the
 * thread's headers as the effect's saved result, read once from the thread.
 */
export async function gmailReplyCard(input: GmailCardInput): Promise<{
  args: Record<string, unknown>;
  result: { gmailReplyHeaders: { replyThreadId: string; headers: GmailReplyHeaders } };
}> {
  const replyThreadId = String(input.args.replyThreadId);
  let headers: GmailReplyHeaders | undefined;
  for await (const event of input.connector.execute(
    {
      tool: GMAIL_REPLY_HEADERS,
      route: { ...input.route, toolName: GMAIL_REPLY_HEADERS },
      args: input.args,
      executionId: `${input.executionId}:reply-headers`,
    },
    input.context,
  )) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "result") headers = ReplyHeaders.parse(event.data);
  }
  if (!headers) throw new Error("The reply's Gmail thread could not be read.");
  return {
    args: { ...input.args, subject: headers.subject },
    result: { gmailReplyHeaders: { replyThreadId, headers } },
  };
}

/**
 * The card's arguments for a Gmail reply: the call's own, with the subject its thread gives.
 * Reads the thread once and saves its headers on the effect while it waits for its card.
 */
export async function gmailReplyApprovalArgs(input: {
  prisma: Pick<PrismaClient, "externalEffect">;
  connector: Pick<ConnectorProvider, "execute">;
  context: AdapterContext;
  route: ConnectorRoute;
  args: Record<string, unknown>;
  effect: { id: string; result: unknown };
}): Promise<Record<string, unknown>> {
  const replyThreadId = String(input.args.replyThreadId);
  const headers = savedGmailReplyHeaders(input.effect.result, replyThreadId);
  if (headers) return { ...input.args, subject: headers.subject };
  const card = await gmailReplyCard({ ...input, executionId: input.effect.id });
  const saved = await input.prisma.externalEffect.updateMany({
    where: { id: input.effect.id, status: "intended", result: { equals: Prisma.DbNull } },
    data: { result: card.result },
  });
  if (saved.count !== 1) throw new Error("The reply's card changed while it was being made.");
  input.effect.result = card.result;
  return card.args;
}

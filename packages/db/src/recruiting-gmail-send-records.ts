import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";

/** The per-message receipt returned by a direct Gmail send. A batch summary is not a second delivery. */
export function gmailDelivery(result: unknown) {
  const receipt = (result as { structuredContent?: Record<string, unknown> } | null)?.structuredContent;
  if (receipt?.sent !== true || typeof receipt.messageId !== "string" || !receipt.messageId ||
      typeof receipt.from !== "string" || typeof receipt.to !== "string" ||
      typeof receipt.subject !== "string" || typeof receipt.sentAt !== "string") return null;
  return {
    messageId: receipt.messageId, threadId: typeof receipt.threadId === "string" ? receipt.threadId : null,
    from: receipt.from, to: receipt.to, subject: receipt.subject, sentAt: receipt.sentAt,
  };
}

type Conversation = { id: string; userId: string; spaceId: string };
type Selection =
  | { conversation: Conversation; recipient?: string }
  | { threads?: ReadonlyMap<string, ReadonlySet<string>>; take: number };

export type GmailSendRecord = {
  conversationId: string;
  serverId: string;
  messageId: string;
  threadId: string;
  to: string;
  mailbox: string | null;
};

/** Sent originals as recorded by the mailbox. The same account must own the connection, mail and conversation. */
export async function readRecruitingGmailSends(
  prisma: PrismaClient,
  since: Date,
  selection: Selection,
) {
  const conditions = [Prisma.sql`m.observed_at >= ${since}`];
  let distinct: Prisma.Sql;
  let limit = Prisma.empty;
  if ("conversation" in selection) {
    const { id, userId, spaceId } = selection.conversation;
    conditions.push(
      Prisma.sql`t.id = ${id} AND t."userId" = ${userId} AND t."spaceId" = ${spaceId}`,
    );
    if (selection.recipient)
      conditions.push(Prisma.sql`lower(trim(COALESCE(substring(recipient.address from '<([^<>]+)>[[:space:]]*$'), recipient.address))) = ${selection.recipient.trim().toLowerCase()}`);
    distinct = Prisma.sql`m.source_id, m.email->>'providerMessageId', recipient.address`;
  } else {
    if (selection.threads) {
      const pairs = [...selection.threads].flatMap(([sourceId, ids]) =>
        ids.size
          ? [
              Prisma.sql`(m.source_id = ${sourceId} AND m.email->>'providerThreadId' IN (${Prisma.join([...ids])}))`,
            ]
          : [],
      );
      if (!pairs.length) return [];
      conditions.push(Prisma.sql`(${Prisma.join(pairs, " OR ")})`);
    }
    distinct = Prisma.sql`t.id`;
    limit = Prisma.sql`LIMIT ${selection.take}`;
  }
  return prisma.$queryRaw<GmailSendRecord[]>`
    SELECT "conversationId", "serverId", "messageId", "threadId", "to", mailbox FROM (
      SELECT DISTINCT ON (${distinct}) t.id AS "conversationId", m.source_id AS "serverId",
        m.email->>'providerMessageId' AS "messageId", m.email->>'providerThreadId' AS "threadId",
        recipient.address AS "to", m.email->>'eaccount' AS mailbox, m.observed_at
      FROM recruiting_inbox_messages m
      JOIN mcp_servers s ON s.id=m.source_id AND s."userId"=m.user_id AND s."spaceId"=m.space_id
      LEFT JOIN recruiting_roles r ON r.id=m.role_id AND r."userId"=m.user_id AND r."spaceId"=m.space_id
        AND r."archivedAt" IS NULL
      JOIN threads t ON t.id=COALESCE(r."sourceThreadId",m.thread_id) AND t."userId"=m.user_id
        AND t."spaceId"=m.space_id AND (m.role_id IS NULL OR t."activeRecruitingRoleId"=m.role_id)
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.email->'recipients')='array'
        THEN m.email->'recipients' ELSE '[]'::jsonb END) AS recipient(address)
      WHERE s.enabled AND s.endpoint=${GMAIL_MCP_ENDPOINT} AND m.direction='sent' AND m.source_kind='observed'
        AND m.email->>'providerMessageId' <> '' AND m.email->>'providerThreadId' <> ''
        AND ${Prisma.join(conditions, " AND ")}
      ORDER BY ${distinct}, m.observed_at DESC, m.id DESC
    ) receipts ORDER BY observed_at DESC, "conversationId", "messageId" ${limit}`;
}

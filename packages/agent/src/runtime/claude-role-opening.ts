import type { PrismaClient } from "@rakazo/db";
import type { ConversationSessionKey } from "@rakazo/domain/conversations";

// Kruit itself decides from the recruiter's words whether a message opens a role and what it is
// called (its instructions and the new_role tool description). The tool hook checks only the
// structured fields Kruit passes, the way Agent SDK permission hooks and canUseTool decide from
// tool input: https://code.claude.com/docs/en/agent-sdk/permissions

/** The ordinary ask resumed by this authenticated composer input, even when a steps message followed it. */
export async function typedRoleQuestion(
  db: PrismaClient,
  key: ConversationSessionKey,
  answerId: string,
  checkpoint: { runId: string; toolCallId: string },
) {
  const [card] = await db.$queryRaw<{ originalRequestId: string }[]>`
    SELECT seed.id AS "originalRequestId"
    FROM runs r
    JOIN messages seed ON seed.id=r."sourceMessageId" AND seed."threadId"=r."threadId"
      AND seed.role='user' AND seed."botId" IS NULL
    JOIN messages m ON m."runId"=r.id AND m."threadId"=r."threadId" AND m."botId"=r."botId"
      AND m.role='bot' AND m.seq>seed.seq
    JOIN messages answer ON answer.id=${answerId} AND answer."threadId"=m."threadId"
      AND answer.role='user' AND answer."botId" IS NULL AND answer.seq>m.seq
      AND (answer."replyToMessageId" IS NULL OR answer."replyToMessageId"=m.id)
    CROSS JOIN LATERAL jsonb_array_elements(m.blocks) block
    WHERE r.id=${checkpoint.runId} AND r."threadId"=${key.threadId} AND r."botId"=${key.botId}
      AND r."spaceId"=${key.spaceId} AND r."userId"=${key.userId}
      AND block->>'kind'='ask' AND block->>'toolCallId'=${checkpoint.toolCallId}
      AND block->>'status'='answered' AND block->>'answeredInChat'='true'
      AND NOT (block ?| ARRAY['approvalEffectId','connection','credential','mailReply'])
      AND block->>'input' IS DISTINCT FROM 'secret'
      AND NOT EXISTS (SELECT 1 FROM messages intervening WHERE intervening."threadId"=m."threadId"
        AND intervening.role='user' AND intervening.seq>m.seq AND intervening.seq<answer.seq)`;
  return card && { originalRequestId: card.originalRequestId };
}

/** The recruiter request behind this bot's question that the given message replies to, when the
 * message is an ordinary reply to that question rather than a card answer. */
export async function openingQuestionBrief(
  db: PrismaClient,
  key: ConversationSessionKey,
  source: { messageId: string; originalRequestId?: string | null },
): Promise<string | undefined> {
  if (source.originalRequestId) return source.originalRequestId;
  const [preceding] = await db.$queryRaw<{ originalId: string }[]>`
      SELECT seed.id AS "originalId" FROM messages answer
      JOIN threads thread ON thread.id=answer."threadId"
      JOIN LATERAL (SELECT m.* FROM messages m WHERE m."threadId"=thread.id AND m.seq<answer.seq
        AND (answer."replyToMessageId" IS NULL OR answer."replyToMessageId"=m.id)
        ORDER BY m.seq DESC LIMIT 1) previous ON previous.role='bot' AND previous."botId"=${key.botId}
      JOIN runs r ON r.id=previous."runId" AND r."threadId"=thread.id AND r."userId"=${key.userId}
      JOIN messages seed ON seed.id=r."sourceMessageId" AND seed."threadId"=thread.id
        AND seed.role='user' AND seed."botId" IS NULL AND seed.seq<previous.seq
      JOIN LATERAL (SELECT string_agg(b->>'text', E'\n' ORDER BY ord) AS question
        FROM jsonb_array_elements(previous.blocks) WITH ORDINALITY AS block(b,ord)
        WHERE b->>'kind'='text') shown ON shown.question IS NOT NULL
      WHERE answer.id=${source.messageId} AND answer."threadId"=${key.threadId}
        AND thread."userId"=${key.userId} AND thread."spaceId"=${key.spaceId}`;
  return preceding?.originalId;
}

/** Forward only explicitly selected sources, oldest first. A missing revision invalidates the selection. */
export async function earlierRoleMaterial(
  db: PrismaClient, key: ConversationSessionKey, currentId: string, earlierIds: string[],
): Promise<string[] | undefined> {
  const earlier = await db.$queryRaw<{ id: string }[]>`
    SELECT earlier.id FROM messages current
    JOIN threads t ON t.id=current."threadId" AND t."spaceId"=${key.spaceId} AND t."userId"=${key.userId}
    JOIN messages earlier ON earlier."threadId"=t.id AND earlier.seq < current.seq AND earlier.id=ANY(${earlierIds}::text[])
    WHERE t.id=${key.threadId} AND current.id=${currentId}
      AND current.role='user' AND earlier.role='user' AND current."botId" IS NULL AND earlier."botId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM external_messages WHERE "threadMessageId" IN (earlier.id,current.id))
    ORDER BY earlier.seq`;
  return earlier.length && earlier.length === new Set(earlierIds).size ? earlier.map(row => row.id) : undefined;
}

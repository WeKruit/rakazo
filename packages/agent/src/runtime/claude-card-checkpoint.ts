import type { PrismaClient } from "@rakazo/db"
import type { ConversationSessionKey } from "@rakazo/domain/conversations";

export type ClaudeCardCheckpoint = {
  id: string;
  runId?: string;
  sourceMessageId?: string;
  beforeCard?: string[];
  name?: string;
  effectId?: string;
  cursor?: string;
  mailInputId?: string;
  resumingInputId?: string;
  interruptedBeforeDeferral?: boolean;
};

/** The product card can commit before the SDK writes its deferral attachment/result. A
 * replacement must resume that exact card, even if a prior decision was still in the outbox. */
export async function currentClaudeCard(
  db: PrismaClient,
  key: ConversationSessionKey & { sessionId: string },
  saved: ClaudeCardCheckpoint | null,
): Promise<ClaudeCardCheckpoint | null> {
  const [card] = await db.$queryRaw<
    {
      id: string;
      effectId: string | null;
      name: string | null;
      runId: string;
      sourceMessageId: string | null;
      beforeCard: string[];
      cursor: string | null;
      assistantCursor: string | null;
      resumedCall: string | null;
    }[]
  >`
    WITH waiting_card AS (
      SELECT n.id AS run_id, n."sourceMessageId", m.seq, b->>'toolCallId' AS call, b->>'approvalEffectId' AS effect
      FROM runs n JOIN messages m ON m."threadId"=n."threadId" AND m."runId"=n.id AND m.role='bot'
      CROSS JOIN LATERAL jsonb_array_elements(m.blocks) AS b
      WHERE n."threadId"=${key.threadId} AND n."botId"=${key.botId} AND n."spaceId"=${key.spaceId}
        AND n."userId"=${key.userId} AND n.status IN ('running','waiting_input')
        AND b->>'kind'='ask' AND b->>'toolCallId' IS NOT NULL
        -- A held-open question (ask_user keepWorking) has no paused call behind it.
        AND b->>'heldOpen' IS NULL
        AND (
          COALESCE(b->>'status','pending')='pending' OR EXISTS (
            SELECT 1 FROM session_inputs decision
            WHERE decision."sessionId"=${key.sessionId} AND decision."deliveredAt" IS NULL
              AND decision.payload->>'runId'=n.id
              AND ((decision.kind='cardAnswer'
                AND (decision.payload->>'toolCallId'=b->>'toolCallId'
                  OR (decision.payload->>'toolCallId' IS NULL AND b ? 'approvalEffectId'))
                AND (b->>'approvalEffectId' IS NULL OR decision.payload->>'effectId'=b->>'approvalEffectId'))
                OR (decision.kind='message' AND decision.payload->>'answeredCardId'=m.id))
          )
        )
      ORDER BY m.seq DESC LIMIT 1
    )
    SELECT w.call AS id, w.effect AS "effectId", w.run_id AS "runId", w."sourceMessageId",
      ARRAY(SELECT pending.id FROM session_inputs pending JOIN messages msg ON msg.id=pending."messageId"
        WHERE pending."sessionId"=${key.sessionId} AND pending."deliveredAt" IS NULL
          AND pending.kind='message' AND msg."threadId"=${key.threadId} AND msg.seq<w.seq) AS "beforeCard",
      CASE WHEN i.kind='cardAnswer' THEN i.payload->>'toolCallId' END AS "resumedCall",
      native.name, native.uuid AS "assistantCursor",
      (SELECT a.body->>'uuid' FROM session_entries a WHERE a."sessionId"=${key.sessionId}
         AND a.type='claude' AND a."customType"='' AND a.seq>native.seq
         AND a.body#>>'{attachment,toolUseID}'=w.call ORDER BY a.seq DESC LIMIT 1) AS cursor
    FROM waiting_card w
    LEFT JOIN session_inputs i ON i."sessionId"=${key.sessionId} AND i.id=w.run_id
    LEFT JOIN LATERAL (
      SELECT tool->>'name' AS name, e.body->>'uuid' AS uuid, e.seq
      FROM session_entries e CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.body#>'{message,content}')='array' THEN e.body#>'{message,content}' ELSE '[]'::jsonb END
      ) AS tool
      WHERE e."sessionId"=${key.sessionId} AND e.type='claude' AND e."customType"=''
        AND e.body->>'type'='assistant' AND tool->>'type'='tool_use' AND tool->>'id'=w.call
      ORDER BY e.seq DESC LIMIT 1
    ) native ON true`;
  if (!card) return saved;
  const cursor = card.cursor ?? card.assistantCursor ?? undefined;
  if (
    saved?.id === card.id &&
    saved.runId === card.runId &&
    saved.cursor === cursor &&
    Boolean(saved.interruptedBeforeDeferral) === !card.cursor
  )
    return { ...saved, sourceMessageId: card.sourceMessageId ?? saved.sourceMessageId, beforeCard: card.beforeCard };
  const continued =
    saved &&
    (card.runId === saved.runId ||
      card.runId === saved.resumingInputId ||
      card.resumedCall === saved.id);
  return {
    id: card.id,
    name: card.name ?? undefined,
    runId: card.runId,
    sourceMessageId: card.sourceMessageId ?? undefined,
    beforeCard: card.beforeCard,
    effectId: card.effectId ?? undefined,
    cursor,
    interruptedBeforeDeferral: !card.cursor,
    mailInputId: continued ? saved.mailInputId : undefined,
  };
}

import type { ConversationSessionKey, PrismaClient } from "@rakazo/db";

export type ClaudeCardCheckpoint = {
  id: string;
  runId?: string;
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
      name: string;
      runId: string;
      cursor: string | null;
      assistantCursor: string;
      resumedCall: string | null;
    }[]
  >`
    WITH waiting_card AS (
      SELECT n.id AS run_id, b->>'toolCallId' AS call, b->>'approvalEffectId' AS effect
      FROM runs n JOIN messages m ON m."threadId"=n."threadId" AND m."runId"=n.id AND m.role='bot'
      CROSS JOIN LATERAL jsonb_array_elements(m.blocks) AS b
      WHERE n."threadId"=${key.threadId} AND n."botId"=${key.botId} AND n."spaceId"=${key.spaceId}
        AND n."userId"=${key.userId} AND n.status='waiting_input'
        AND b->>'kind'='ask' AND b->>'toolCallId' IS NOT NULL
      ORDER BY m.seq DESC LIMIT 1
    )
    SELECT w.call AS id, w.effect AS "effectId", w.run_id AS "runId",
      CASE WHEN i.kind='cardAnswer' THEN i.payload->>'toolCallId' END AS "resumedCall",
      tool->>'name' AS name, e.body->>'uuid' AS "assistantCursor",
      (SELECT a.body->>'uuid' FROM session_entries a WHERE a."sessionId"=e."sessionId"
         AND a.type='claude' AND a."customType"='' AND a.seq>e.seq
         AND a.body#>>'{attachment,toolUseID}'=w.call ORDER BY a.seq DESC LIMIT 1) AS cursor
    FROM waiting_card w JOIN session_entries e ON e."sessionId"=${key.sessionId}
      AND e.type='claude' AND e."customType"='' AND e.body->>'type'='assistant'
    LEFT JOIN session_inputs i ON i."sessionId"=e."sessionId" AND i.id=w.run_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(e.body#>'{message,content}')='array' THEN e.body#>'{message,content}' ELSE '[]'::jsonb END
    ) AS tool
    WHERE tool->>'type'='tool_use' AND tool->>'id'=w.call ORDER BY e.seq DESC LIMIT 1`;
  if (!card) return saved;
  const cursor = card.cursor ?? card.assistantCursor;
  if (
    saved?.id === card.id &&
    saved.runId === card.runId &&
    saved.cursor === cursor &&
    Boolean(saved.interruptedBeforeDeferral) === !card.cursor
  )
    return saved;
  const continued =
    saved &&
    (card.runId === saved.runId ||
      card.runId === saved.resumingInputId ||
      card.resumedCall === saved.id);
  return {
    id: card.id,
    name: card.name,
    runId: card.runId,
    effectId: card.effectId ?? undefined,
    cursor,
    interruptedBeforeDeferral: !card.cursor,
    mailInputId: continued ? saved.mailInputId : undefined,
  };
}

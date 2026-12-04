import type { PrismaClient } from "./client.js";

/** A direct next-round instruction is a completed native feedback receipt. An accepted
 * search snapshots it; only a successfully collected discovery consumes that snapshot. */
export async function pendingRoundDirections(tx: Pick<PrismaClient, "$queryRaw">, scope: {roleId: string; spaceId: string; userId: string}) {
  return tx.$queryRaw<{messageId: string; quote: string; summary: string}[]>`
    WITH applied AS (
      SELECT DISTINCT direction->>'messageId' AS message_id, direction->>'quote' AS quote
      FROM external_effects e JOIN runs r ON r.id=e."runId" AND r."userId"=${scope.userId}
      CROSS JOIN LATERAL jsonb_array_elements(e.result#>'{recruitingSearchBinding,roundDirections}') direction
      WHERE e."spaceId"=${scope.spaceId} AND e."recruitingExaSource" AND e.status='completed'
        AND e.result->'roundDirectionsApplied'='true'::jsonb
        AND e.result#>>'{recruitingSearchBinding,roleId}'=${scope.roleId}
    )
    SELECT m.id AS "messageId", f.request#>>'{intent,quote}' AS quote,
      (array_agg(f.request->>'summary' ORDER BY f."createdAt" DESC, f.id DESC))[1] AS summary
    FROM external_effects f JOIN runs r ON r.id=f."runId" AND r."userId"=${scope.userId}
    JOIN messages m ON m.id=f.result#>>'{source,anchor,messageId}' AND m.role='user'
    JOIN threads t ON t.id=m."threadId" AND t."spaceId"=${scope.spaceId} AND t."userId"=${scope.userId}
    WHERE f."spaceId"=${scope.spaceId} AND f.kind='recruiting_feedback' AND f.status='completed'
      AND f.request @> '{"target":"round","operation":"scope","intent":{"basis":"direct"}}'::jsonb
      AND f.request->>'roleId'=${scope.roleId} AND f.result->>'status' IN ('recorded','already_recorded')
      AND f.result->'feedback'=f.request AND m."botId" IS NULL
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.blocks) block
        WHERE block->>'kind'='text' AND strpos(block->>'text',f.request#>>'{intent,quote}')>0)
      AND NOT EXISTS (
        SELECT 1 FROM external_effects older JOIN runs owner ON owner.id=older."runId" AND owner."userId"=${scope.userId}
        JOIN external_effects terminal ON terminal.id=older.result->>'recruitingCollectionEffectId' AND terminal."spaceId"=older."spaceId"
        CROSS JOIN LATERAL (SELECT coalesce(terminal.result->'providerResult',terminal.result) AS receipt) response
        CROSS JOIN LATERAL (SELECT receipt#>>'{content,0,text}' AS raw) envelope
        WHERE coalesce(receipt#>>'{structuredContent,status}',receipt->>'status',
          CASE WHEN raw IS JSON OBJECT THEN raw::jsonb->>'status' END)='completed' AND older."spaceId"=${scope.spaceId} AND older."recruitingExaSource" AND older.status='completed'
          AND older."createdAt">f."updatedAt" AND older.result ? 'recruitingCollectionEffectId'
          AND older.result#>>'{recruitingSearchBinding,roleId}'=${scope.roleId}
          AND older.result#>'{recruitingSearchBinding,candidateKeys}'='[]'::jsonb
          AND NOT (older.result->'recruitingSearchBinding') ? 'roundDirections'
      )
      AND NOT EXISTS (SELECT 1 FROM applied a WHERE a.message_id=m.id AND a.quote=f.request#>>'{intent,quote}')
    GROUP BY m.id, m."createdAt", f.request#>>'{intent,quote}'
    ORDER BY m."createdAt",m.id,min(f."createdAt"),quote`;
}

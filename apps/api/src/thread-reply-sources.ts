import type { Actor, ThreadMessage } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { nativeRecruiterDeliveryKey, Prisma, roleSourceNonce } from "@rakazo/db"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";

/** Public message identities behind this page of replies. Neither prompts nor tool results leave the DB. */
export async function withReplySources(
  db: PrismaClient,
  actor: Actor,
  threadId: string,
  messages: ThreadMessage[],
): Promise<ThreadMessage[]> {
  const ids = messages
    .filter((m) => m.threadId === threadId && m.role === "bot" && !m.internal && m.runId)
    .map((m) => m.id);
  if (!ids.length) return messages;
  const copyPrefix = roleSourceNonce(nativeRecruiterDeliveryKey(""));
  const links = await db.$queryRaw<{ reply: string; source: string }[]>(Prisma.sql`
    WITH RECURSIVE outputs AS (
      SELECT m.id, m."createdAt", m."piEntryId", m."replyToMessageId", m.blocks, r.id AS run, r."botId", r."createdAt" AS "runCreatedAt", r.trigger, r."sourceMessageId"
      FROM messages m JOIN runs r ON r.id = m."runId" AND r."threadId" = m."threadId"
      JOIN threads t ON t.id = r."threadId" AND t."spaceId" = r."spaceId" AND t."userId" = r."userId"
      WHERE m."threadId" = ${threadId} AND m.id IN (${Prisma.join(ids)})
        AND r."spaceId" = ${actor.spaceId} AND r."userId" = ${actor.userId} AND m.role = 'bot'
    ), admitted AS (
      SELECT o.id AS reply, o.run, o."piEntryId", i.id AS input, i."sessionId", i."messageId", i.kind, i.payload, i."piEntryId" AS "inputFrame", i."deliveredAt"
      FROM outputs o JOIN conversation_sessions s ON s."threadId" = ${threadId} AND s."botId" = o."botId"
        AND s."spaceId" = ${actor.spaceId} AND s."userId" = ${actor.userId}
      JOIN session_inputs i ON i."sessionId" = s.id AND (
        i.id = o.run OR i."operationId" = o.run OR (
          i.kind = 'message' AND i."operationId" IS NULL AND i."deliveredAt" IS NULL AND i."createdAt" >= o."runCreatedAt"
        )
      )
      WHERE i."createdAt" <= o."createdAt"
    ), ancestry(reply, session, uuid, parent) AS (
      -- A second input in a live run can be queued while the SDK finishes its earlier answer.
      -- Walk that particular assistant frame to its nearest submitted native human input.
      SELECT DISTINCT a.reply, e."sessionId", e.body->>'uuid', e.body->>'parentUuid'
      FROM admitted a JOIN session_entries e ON e."sessionId" = a."sessionId"
        AND e.id = concat('["claude","",', to_json(a."piEntryId")::text, ']')
      WHERE a.input <> a.run AND e.body->>'type' = 'assistant'
      UNION
      SELECT a.reply, e."sessionId", e.body->>'uuid', e.body->>'parentUuid'
      FROM admitted a JOIN outputs o ON o.id = a.reply
      CROSS JOIN LATERAL jsonb_array_elements(o.blocks) b
      JOIN session_entries e ON e."sessionId" = a."sessionId" AND e.type = 'claude' AND e."customType" = ''
        AND e.body->'message'->'content' @> jsonb_build_array(jsonb_build_object('type','tool_use','id',b->>'toolCallId'))
      WHERE a.input <> a.run AND b->>'kind' = 'ask' AND b->>'toolCallId' IS NOT NULL
      UNION
      -- A native human steer can be consumed as an attachment on the current SDK turn.
      -- Its own frame UUID differs from the original session input held in source_uuid.
      SELECT p.reply, p.session, CASE WHEN e.body @> '{"type":"attachment","attachment":{"type":"queued_command","origin":{"kind":"human"},"humanTurn":true}}'
        THEN e.body #>> '{attachment,source_uuid}' ELSE e.body->>'uuid' END, e.body->>'parentUuid'
      FROM ancestry p JOIN session_entries e ON e."sessionId" = p.session
        AND e.id = concat('["claude","",', to_json(p.parent)::text, ']')
      WHERE p.parent IS NOT NULL AND NOT EXISTS (
        SELECT FROM session_inputs i WHERE i.id = p.uuid AND i."sessionId" = p.session
      )
    ), steers AS (
      SELECT a.* FROM admitted a JOIN ancestry p
        ON p.reply = a.reply AND p.uuid = a.input AND p.session = a."sessionId"
      WHERE a.input <> a.run
      UNION
      -- An isolated answer to a question beside a card intentionally has no frame in
      -- the parked transcript. Its own SDK result and the human input were committed together.
      SELECT a.* FROM admitted a JOIN outputs o ON o.id=a.reply
      WHERE a.kind='message' AND a."deliveredAt" IS NOT NULL AND a."inputFrame"=o."piEntryId"
        AND a."messageId"=o."replyToMessageId"
    ), initial AS (
      SELECT o.id FROM outputs o
      WHERE NOT EXISTS (SELECT FROM admitted a WHERE a.reply = o.id AND a.input <> a.run)
        OR EXISTS (SELECT FROM ancestry p WHERE p.reply = o.id AND p.uuid = o.run)
    ), inputs AS (
      SELECT a.* FROM admitted a JOIN initial o ON o.id = a.reply WHERE a.input = a.run
      UNION ALL SELECT * FROM steers
    ), local_requests AS (
      SELECT o.id AS reply, o."sourceMessageId" AS source FROM outputs o
      WHERE o.id IN (SELECT id FROM initial)
      UNION SELECT reply, "messageId" FROM inputs
    ), humans AS (
      SELECT q.reply, m.id, m."threadId", m."clientNonce"
      FROM local_requests q JOIN messages m ON m.id = q.source AND m."threadId" = ${threadId}
      WHERE m.role = 'user' AND m."botId" IS NULL
        AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId" = m.id)
    ), originals AS (
      SELECT reply, id, "threadId" FROM humans
      UNION
      SELECT h.reply, m.id, m."threadId" FROM humans h
      JOIN messages m ON starts_with(h."clientNonce", ${copyPrefix})
        AND m.id = substr(h."clientNonce", length(${copyPrefix}) + 1)
      JOIN threads t ON t.id = m."threadId" AND t."groupId" = ${recruitingGlobalGroupId(actor)}
        AND t."userId" = ${actor.userId} AND t."spaceId" = ${actor.spaceId}
      WHERE m.role = 'user' AND m."botId" IS NULL
        AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId" = m.id)
        AND EXISTS (SELECT FROM outputs o WHERE o.id = h.reply AND o.trigger = 'bot_message' AND o."sourceMessageId" = h.id)
        AND NOT EXISTS (
          SELECT FROM session_inputs i JOIN conversation_sessions s ON s.id = i."sessionId"
          WHERE s."threadId" = h."threadId" AND i."messageId" = h.id
        )
    )
    SELECT reply, id AS source FROM originals
    UNION
    SELECT o.reply, card.id FROM originals o
    JOIN events e ON e."threadId" = o."threadId" AND e."spaceId" = ${actor.spaceId}
      AND e.type = 'thread.choice' AND e.payload->>'answerMessageId' = o.id
      AND e.payload->>'answeredByUserId' = ${actor.userId}
    JOIN messages card ON card.id = e.payload->>'messageId' AND card."threadId" = o."threadId"
      AND card."runId" = e."runId" AND card.role = 'bot'
    UNION
    -- A press no paused call could take reached the agent as the recruiter's message on that card.
    SELECT i.reply, card.id FROM inputs i
    JOIN messages card ON card.id = i.payload->>'answeredCardId' AND card."runId" = i.payload->>'runId'
      AND card."threadId" = ${threadId} AND card.role = 'bot'
    WHERE i.kind = 'message' AND i."messageId" IS NOT NULL
    UNION
    SELECT i.reply, card.id FROM inputs i
    JOIN messages card ON card."runId" = i.payload->>'runId' AND card."threadId" = ${threadId}
    WHERE i.kind = 'cardAnswer' AND card.role = 'bot' AND EXISTS (
      SELECT FROM jsonb_array_elements(card.blocks) b WHERE b->>'kind' = 'ask'
        AND (b->>'approvalEffectId' = i.payload->>'effectId' OR b->>'toolCallId' = i.payload->>'toolCallId')
    )
  `);
  const byReply = new Map<string, string[]>();
  for (const { reply, source } of links) {
    const sources = byReply.get(reply) ?? [];
    sources.push(source);
    byReply.set(reply, sources);
  }
  return messages.map((m) =>
    byReply.has(m.id) ? { ...m, requestMessageIds: byReply.get(m.id) } : m,
  );
}

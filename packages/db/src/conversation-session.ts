import { randomUUID } from "node:crypto";
import { appendEventInTransaction } from "./events.js";
import type { Prisma, PrismaClient } from "./client.js";

/** A session owner that stops renewing loses the session to the next worker after this. */
export const SESSION_LEASE_TTL_MS = 30_000;

/** Storage format of the rows in session_entries, session_values and session_list_elements. */
export const SESSION_STORAGE_VERSION = 1;

/** Thrown when a newer owner has taken the session: this writer may no longer commit. */
export class SessionFenceLost extends Error {
  constructor(sessionId: string, fence: number) {
    super(`Session ${sessionId} is no longer owned at fence ${fence}`);
    this.name = "SessionFenceLost";
  }
}

export interface ConversationSessionKey {
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
}

export interface SessionLease {
  sessionId: string;
  threadId: string;
  botId: string;
  workerId: string;
  fence: number;
  /**
   * How the lease before this one ended: its owner handed it back (idle or deploy drain), or it
   * expired because its owner stopped renewing (a crash). Workloop PRD §1.11.
   */
  previous: "handed_back" | "expired";
}

export type SessionInputKind = "message" | "followUp" | "stop" | "cardAnswer";

export interface SessionInputRow {
  id: string;
  sessionId: string;
  seq: number;
  kind: SessionInputKind;
  messageId: string | null;
  payload: Prisma.JsonValue;
  trigger: string;
  createdAt: Date;
}

type Sql = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

/**
 * Whether any of `texts` appears, exactly as written, in what this conversation's agents were
 * given: a person's message, an attachment or a tool result, in either runtime's stored
 * transcript (Claude Agent SDK `user`/`attachment` entries, Pi `user`/`toolResult` messages).
 * The agents' own words are not counted, since a model can write any address there.
 */
export async function conversationReceivedText(
  db: Pick<PrismaClient, "$queryRaw">,
  conversation: { spaceId: string; threadId: string },
  texts: readonly string[],
): Promise<boolean> {
  const wanted = texts.filter((text) => text.length > 0);
  if (!wanted.length) return false;
  const rows = await db.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM session_entries AS e
      JOIN conversation_sessions AS s ON s.id = e."sessionId"
      WHERE s."threadId" = ${conversation.threadId}
        AND s."spaceId" = ${conversation.spaceId}
        AND (
          (e.type = 'claude' AND e.body->>'type' IN ('user', 'attachment'))
          OR (e.type = 'message' AND e.body->'message'->>'role' IN ('user', 'toolResult'))
        )
        AND EXISTS (
          SELECT 1 FROM unnest(${wanted}::text[]) AS t(text) WHERE strpos(e.body::text, t.text) > 0
        )
    ) AS found`;
  return rows[0]?.found === true;
}

/** Concurrent inputs share one live session. Clearing it retires its input topic and every outstanding lease. */
export async function ensureConversationSession(
  db: Pick<PrismaClient, "conversationSession">,
  key: ConversationSessionKey,
): Promise<{ id: string; created: boolean }> {
  const id = randomUUID();
  const { count } = await db.conversationSession.createMany({
    data: [{ id, ...key, storageVersion: SESSION_STORAGE_VERSION }],
    skipDuplicates: true,
  });
  if (count) return { id, created: true };
  const existing = await db.conversationSession.findUniqueOrThrow({
    where: { threadId_botId: { threadId: key.threadId, botId: key.botId } },
    select: { id: true },
  });
  return { id: existing.id, created: false };
}

/**
 * Take the session when its lease has lapsed, with a new fence. A held lease is never granted
 * again, not even to the same owner: each owner name is one drive (staging d977e9ce: two drives in
 * one worker shared its pid as owner, and the second took over a live generation). A handed-back
 * lease has no owner; an expired one still names the owner that stopped renewing.
 */
export async function acquireSessionLease(
  db: Sql,
  sessionId: string,
  workerId: string,
  now: Date = new Date(),
): Promise<SessionLease | null> {
  const expiresAt = new Date(now.getTime() + SESSION_LEASE_TTL_MS);
  const rows = await db.$queryRaw<
    { threadId: string; botId: string; leaseFence: number; handedBack: boolean }[]
  >`
    UPDATE conversation_sessions AS s
    SET "leaseOwner" = ${workerId}, "leaseFence" = s."leaseFence" + 1, "leaseExpiresAt" = ${expiresAt}
    FROM (SELECT id, "leaseOwner" FROM conversation_sessions WHERE id = ${sessionId} FOR UPDATE) AS last
    WHERE s.id = last.id
      AND (s."leaseExpiresAt" IS NULL OR s."leaseExpiresAt" <= ${now})
    RETURNING s."threadId", s."botId", s."leaseFence", last."leaseOwner" IS NULL AS "handedBack"`;
  const row = rows[0];
  if (!row) return null;
  return {
    sessionId,
    threadId: row.threadId,
    botId: row.botId,
    workerId,
    fence: row.leaseFence,
    previous: row.handedBack ? "handed_back" : "expired",
  };
}

/** Extend a lease still held at its fence; false means another worker owns the session. */
export async function renewSessionLease(
  db: Pick<PrismaClient, "conversationSession">,
  lease: SessionLease,
  now: Date = new Date(),
): Promise<boolean> {
  const { count } = await db.conversationSession.updateMany({
    where: { id: lease.sessionId, leaseFence: lease.fence, leaseOwner: lease.workerId },
    data: { leaseExpiresAt: new Date(now.getTime() + SESSION_LEASE_TTL_MS) },
  });
  return count === 1;
}

/**
 * Hand the session back: the next worker takes it at once and knows this owner ended normally.
 * A lease lost to a newer fence is left alone.
 */
export async function releaseSessionLease(
  db: Pick<PrismaClient, "conversationSession">,
  lease: SessionLease,
): Promise<void> {
  await db.conversationSession.updateMany({
    where: { id: lease.sessionId, leaseFence: lease.fence, leaseOwner: lease.workerId },
    data: { leaseOwner: null, leaseExpiresAt: new Date() },
  });
}

export interface SessionSeqReservation {
  /** First of the n storage sequences reserved. */
  firstSeq: number;
  /** Session totals before this commit, read under the same row lock. */
  messageCount: number;
  usage: Prisma.JsonValue | null;
}

/**
 * Reserve n storage sequences for one commit, only while `fence` is the session's lease fence.
 * Run it first in the commit's transaction: it locks the session row until the commit ends.
 */
export async function reserveSessionSeqs(
  tx: Sql,
  sessionId: string,
  fence: number,
  n: number,
): Promise<SessionSeqReservation> {
  const rows = await tx.$queryRaw<
    { nextSeq: number; messageCount: number; usage: Prisma.JsonValue | null }[]
  >`
    UPDATE conversation_sessions SET "nextSeq" = "nextSeq" + ${n}::int
    WHERE id = ${sessionId} AND "leaseFence" = ${fence}::int
    RETURNING "nextSeq", "messageCount", usage`;
  const row = rows[0];
  if (!row) throw new SessionFenceLost(sessionId, fence);
  return { firstSeq: row.nextSeq - n + 1, messageCount: row.messageCount, usage: row.usage };
}

/**
 * Add one input to the session's outbox. One statement takes the next input seq and inserts the
 * row, so it is atomic on its own and joins the caller's transaction when given one.
 */
export async function submitSessionInput(
  tx: Sql,
  input: {
    sessionId: string;
    kind: SessionInputKind;
    trigger: string;
    messageId?: string;
    payload: Prisma.InputJsonValue;
  },
): Promise<{ inputId: string; seq: number }> {
  const rows = await tx.$queryRaw<{ id: string; seq: number }[]>`
    WITH next AS (
      UPDATE conversation_sessions SET "nextInputSeq" = "nextInputSeq" + 1
      WHERE id = ${input.sessionId}
      RETURNING "nextInputSeq" AS seq
    )
    INSERT INTO session_inputs (id, "sessionId", seq, kind, "messageId", payload, trigger)
    SELECT ${randomUUID()}, ${input.sessionId}, next.seq, ${input.kind}, ${input.messageId ?? null},
      ${JSON.stringify(input.payload)}::jsonb, ${input.trigger}
    FROM next
    RETURNING id, seq`;
  const row = rows[0];
  if (!row) throw new Error(`Unknown session: ${input.sessionId}`);
  return { inputId: row.id, seq: row.seq };
}

/** Inputs not yet delivered to Pi, in submit order. */
export async function pendingSessionInputs(
  db: Pick<PrismaClient, "sessionInput">,
  sessionId: string,
): Promise<SessionInputRow[]> {
  const rows = await db.sessionInput.findMany({
    where: { sessionId, deliveredAt: null },
    orderBy: { seq: "asc" },
    select: {
      id: true,
      sessionId: true,
      seq: true,
      kind: true,
      messageId: true,
      payload: true,
      trigger: true,
      createdAt: true,
    },
  });
  return rows.map((row) => ({ ...row, kind: row.kind as SessionInputKind }));
}

/** Record that the owner handed an input to Pi. False when the lease's fence is no longer current. */
export async function markSessionInputDelivered(
  db: PrismaClient | Prisma.TransactionClient,
  lease: SessionLease,
  inputId: string,
  delivery: { piEntryId?: string; operationId?: string },
): Promise<boolean> {
  const mark = async (tx: Prisma.TransactionClient): Promise<boolean> => {
    // Editing a queued message also locks its thread before the input. Keep that order when
    // recording delivery and its thread event in the same transaction.
    const [row] = await tx.$queryRaw<Array<{ messageId: string | null; kind: string }>>`
      WITH locked_thread AS MATERIALIZED (
        SELECT id FROM threads WHERE id = ${lease.threadId} FOR NO KEY UPDATE
      )
      UPDATE session_inputs SET "deliveredAt" = now(),
        "piEntryId" = ${delivery.piEntryId ?? null}, "operationId" = ${delivery.operationId ?? null}
      WHERE id = ${inputId} AND "sessionId" = ${lease.sessionId} AND "deliveredAt" IS NULL
        AND EXISTS (SELECT id FROM locked_thread)
        AND EXISTS (
          SELECT 1 FROM conversation_sessions
          WHERE id = ${lease.sessionId} AND "leaseFence" = ${lease.fence}::int
          FOR SHARE
        ) RETURNING "messageId", kind`;
    if (!row) return false;
    if (row.messageId && (row.kind === "message" || row.kind === "followUp")) {
      const message = await tx.message.findFirst({
        where: { id: row.messageId, threadId: lease.threadId, role: "user" },
        select: { thread: { select: { spaceId: true } } },
      });
      if (message)
        await appendEventInTransaction(tx, {
          spaceId: message.thread.spaceId,
          threadId: lease.threadId,
          botId: lease.botId,
          type: "run.steering.claimed",
          payload: { messageIds: [row.messageId] },
        });
    }
    return true;
  };
  const client = db as PrismaClient;
  return typeof client.$transaction === "function" ? client.$transaction(mark) : mark(db);
}

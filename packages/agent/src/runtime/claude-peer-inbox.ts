import { createHash } from "node:crypto";
import { originalRecruiterMessageId, type Prisma, type PrismaClient } from "@rakazo/db";
import { submitSessionInput } from "@rakazo/domain/conversations";
import { type PeerReturn, sourceCallForReceipt } from "./claude-peer-return.js";

export type NativePeerReceipt = { id: string; sender: string; prompt: string; promptId?: string };
export const peerBodyHash = (text: string) => createHash("sha256").update(text).digest("hex");

type Origin = {
  kind?: string;
  name?: string;
  body?: string;
  msg_id?: string;
  verifiedLocal?: boolean;
  verifiedPeerPid?: number;
};

type Frame = {
  type?: string;
  promptId?: unknown;
  uuid?: string;
  origin?: Origin;
  attachment?: { type?: string; source_uuid?: string; origin?: Origin };
};

export function nativePeerEnvelope(frame: Frame) {
  const queued =
    frame.attachment?.type === "queued_command" ? frame.attachment : undefined;
  const origin = frame.origin ?? queued?.origin;
  const prompt = queued?.source_uuid ?? frame.uuid;
  if (
    origin?.kind !== "peer" ||
    !origin.verifiedLocal ||
    !origin.msg_id ||
    !origin.body ||
    !prompt
  )
    return;
  return {
    origin: { ...origin, body: origin.body, msg_id: origin.msg_id },
    prompt,
  };
}

/** Only this role's SDK process, authenticated by the existing account directory, can
 * register a received message. The native journal and the product input commit together.
 * A previously committed live receipt can also be looked up after the sender exits. */
export async function recordSupervisorInput(
  tx: Prisma.TransactionClient,
  sessionId: string,
  frame: Frame,
  verify: (
    pid: number | undefined,
  ) => Promise<{ title: string; threadId: string; nativeSessionId: string } | undefined>,
) {
  const envelope = nativePeerEnvelope(frame);
  if (!envelope) return;
  const { origin, prompt } = envelope;
  await tx.$queryRaw`SELECT id FROM conversation_sessions WHERE id=${sessionId} FOR UPDATE`;
  const saved = await tx.sessionInput.findFirst({
    where: { sessionId, payload: { path: ["nativePeer", "id"], equals: origin.msg_id } },
  });
  if (saved) {
    const payload = saved.payload as { nativePeer?: NativePeerReceipt; text?: string };
    if (payload.nativePeer?.sender !== origin.name || payload.text !== origin.body)
      throw new Error(
        "The native receipt conflicts with the result already stored in this conversation.",
      );
    return saved;
  }
  const peer = await verify(origin.verifiedPeerPid);
  if (!peer?.title.startsWith("role-") || origin.name !== peer.title)
    throw new Error("The received result does not belong to a role in this account.");
  // A sender can die before flushing its own tool result. Correlate the verified
  // receiver-side native receipt with the original reserved call when it is unambiguous.
  const source = await tx.sessionValue.findFirst({
    where: {
      namespace: "claude-agent-sdk",
      key: "peerReturn",
      session: {
        threadId: peer.threadId,
        values: {
          some: {
            namespace: "claude-agent-sdk",
            key: "nativeSessionId",
            value: { equals: peer.nativeSessionId },
          },
        },
      },
    },
    select: { sessionId: true, value: true },
  });
  const sent = source?.value as PeerReturn | null;
  const sourceCall = sent && sourceCallForReceipt(sent, origin.msg_id, peerBodyHash(origin.body));
  // A restart can journal a call under another message ID. Two calls can
  // legitimately have identical replies, so only the original call proves a replay.
  if (source && sent?.runId && sourceCall) {
    const replay = await tx.sessionInput.findFirst({
      where: {
        sessionId,
        AND: [
          { payload: { path: ["nativePeer", "sourceSession"], equals: source.sessionId } },
          { payload: { path: ["nativePeer", "sourceRun"], equals: sent.runId } },
          { payload: { path: ["nativePeer", "sourceCall"], equals: sourceCall } },
        ],
      },
    });
    if (replay) {
      const payload = replay.payload as { nativePeer?: NativePeerReceipt; text?: string };
      if (payload.nativePeer?.sender !== peer.title || payload.text !== origin.body)
        throw new Error("The native call conflicts with its stored reply.");
      return replay;
    }
  }
  const binding =
    source && sent?.runId && sourceCall
      ? { sourceSession: source.sessionId, sourceRun: sent.runId, sourceCall }
      : {};
  // Only the server's copy nonce can point back to a human original. The peer
  // body is model-written and cannot select a request in the receiving chat.
  const copy = sourceCall && sent?.sourceMessageId
    ? await tx.message.findFirst({
        where: { id: sent.sourceMessageId, threadId: peer.threadId, role: "user", botId: null, externalTranscriptFor: null },
        select: { clientNonce: true },
      })
    : null;
  const originalId = originalRecruiterMessageId(copy?.clientNonce ?? null);
  const original = originalId && await tx.message.findFirst({
    where: {
      id: originalId, role: "user", botId: null, externalTranscriptFor: null,
      thread: { conversationSessions: { some: { id: sessionId } } },
    },
    select: { id: true },
  });
  const { inputId } = await submitSessionInput(tx, {
    sessionId,
    ...(original ? { messageId: original.id } : {}),
    kind: "followUp",
    trigger: "bot_message",
    payload: {
      internal: true,
      text: origin.body,
      nativePeer: {
        id: origin.msg_id, sender: peer.title, prompt, ...binding,
        // The SDK hook identifies the prompt, not the entry UUID. A queued attachment
        // shares its parent turn and cannot start an independent run.
        ...(frame.type === "user" && typeof frame.promptId === "string" ? { promptId: frame.promptId } : {}),
      },
    },
  });
  return tx.sessionInput.findUniqueOrThrow({ where: { id: inputId } });
}

/** A peer prompt folded into a human turn is not necessarily listed in the SDK result's
 * client UUIDs. The CLI journals its exact source UUID on the assistant's parent chain.
 * Stop at the echoed turn start so a later recruiter answer cannot satisfy an older receipt. */
export async function foldedSupervisorPrompts(
  db: PrismaClient,
  sessionId: string,
  assistantId: string,
  roots: string[],
  prompts: string[],
) {
  if (!roots.length || !prompts.length) return [];
  const rows = await db.$queryRaw<{ prompt: string }[]>`
    WITH RECURSIVE ancestry AS (
      SELECT seq, body FROM session_entries
      WHERE "sessionId" = ${sessionId} AND id = ${JSON.stringify(["claude", "", assistantId])}
        AND body->>'type' = 'assistant'
      UNION ALL
      SELECT parent.seq, parent.body FROM ancestry AS child
      JOIN session_entries AS parent ON parent."sessionId" = ${sessionId}
        AND parent.id = concat('["claude","","', child.body->>'parentUuid', '"]')
        AND parent.seq < child.seq
      WHERE NOT (child.body->>'uuid' = ANY(${roots}::text[]))
    )
    SELECT body->'attachment'->>'source_uuid' AS prompt FROM ancestry
    WHERE body->'attachment'->>'type' = 'queued_command'
      AND body->'attachment'->'origin'->>'kind' = 'peer'
      AND body->'attachment'->>'source_uuid' = ANY(${prompts}::text[])
      AND EXISTS (SELECT 1 FROM ancestry WHERE body->>'uuid' = ANY(${roots}::text[]))`;
  return rows.map((row) => row.prompt);
}

/** Only a terminal SDK assistant frame previously bound to this exact receipt can satisfy it. */
export async function publishedPeerAnswer(
  db: PrismaClient,
  key: { sessionId: string; threadId: string; botId: string },
  inputId: string,
) {
  const input = await db.sessionInput.findFirstOrThrow({
    where: { id: inputId, sessionId: key.sessionId },
    select: { piEntryId: true, operationId: true },
  });
  const published =
    input.piEntryId && input.operationId
      ? await db.message.findFirst({
          where: {
            threadId: key.threadId,
            botId: key.botId,
            role: "bot",
            runId: input.operationId,
            piEntryId: input.piEntryId,
          },
          select: { id: true },
        })
      : null;
  return { ...input, published: Boolean(published) };
}

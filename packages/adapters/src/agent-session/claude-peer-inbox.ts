import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { submitSessionInput } from "@rakazo/db";

export type NativePeerReceipt = { id: string; sender: string; prompt: string };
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
  uuid?: string;
  origin?: Origin;
  attachment?: { type?: string; source_uuid?: string; origin?: Origin };
};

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
  const queued = frame.attachment?.type === "queued_command" ? frame.attachment : undefined;
  const origin = frame.origin ?? queued?.origin;
  const prompt = queued?.source_uuid ?? frame.uuid;
  if (origin?.kind !== "peer" || !origin.verifiedLocal || !origin.msg_id || !origin.body || !prompt)
    return;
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
  // receiver-side native receipt with that sender's single reserved call and exact body.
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
      value: { path: ["outgoingHash"], equals: peerBodyHash(origin.body) },
    },
    select: { sessionId: true, value: true },
  });
  const sent = source?.value as { callId?: string; runId?: string } | null;
  const binding =
    source && sent?.callId && sent.runId
      ? { sourceSession: source.sessionId, sourceRun: sent.runId, sourceCall: sent.callId }
      : {};
  const { inputId } = await submitSessionInput(tx, {
    sessionId,
    kind: "followUp",
    trigger: "bot_message",
    payload: {
      internal: true,
      text: origin.body,
      nativePeer: { id: origin.msg_id, sender: peer.title, prompt, ...binding },
    },
  });
  return tx.sessionInput.findUniqueOrThrow({ where: { id: inputId } });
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

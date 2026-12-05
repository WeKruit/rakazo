import { MessageBlock } from "@rakazo/contracts";
import { blocksToAgentHistoryText } from "@rakazo/core";
import { CandidateMailReviewPending } from "./candidate-mail-approval.js";
import { markSessionInputDelivered, type SessionLease } from "./conversation-session.js";
import { commitAnswerRunInput } from "./events.js";
import type { PrismaClient } from "./generated/prisma/client.js";
import { originalRecruiterMessageId } from "./messages.js";

class UnavailableCard extends Error {}

/** Only the recruiter's authored text can authorize an unchanged send. */
export function typedApprovalWords(raw: unknown) {
  const parsed = MessageBlock.array().safeParse(raw);
  if (!parsed.success || !parsed.data.length || !parsed.data.every((block) => block.kind === "text"))
    return null;
  return parsed.data.map((block) => block.text).join("\n");
}

/** An explicit unchanged approval in chat answers the same pending send as its Allow button. */
export async function answerUnchangedSendCard(
  prisma: PrismaClient,
  lease: SessionLease,
  source: {
    spaceId: string;
    userId: string;
    runId: string;
    effectId: string;
    toolCallId: string;
    inputId: string;
    messageId: string;
    text: string;
  },
) {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${lease.threadId} FOR UPDATE`;
      const human = await tx.message.findFirst({
        where: {
          id: source.messageId,
          threadId: lease.threadId,
          role: "user",
          botId: null,
          externalTranscriptFor: null,
        },
        select: { seq: true, blocks: true, replyToMessageId: true, clientNonce: true },
      });
      const blocks = MessageBlock.array().safeParse(human?.blocks);
      if (
        !human ||
        originalRecruiterMessageId(human.clientNonce) ||
        !blocks.success ||
        typedApprovalWords(human.blocks) !== source.text
      )
        throw new UnavailableCard();
      const input = await tx.sessionInput.findFirst({
        where: {
          id: source.inputId,
          sessionId: lease.sessionId,
          messageId: source.messageId,
          kind: "message",
          trigger: "user",
          deliveredAt: null,
          session: {
            spaceId: source.spaceId,
            userId: source.userId,
            threadId: lease.threadId,
            botId: lease.botId,
          },
        },
        select: { payload: true },
      });
      const payload = input?.payload as {
        text?: string;
        internal?: boolean;
        answeredCardId?: string;
      } | null;
      if (!payload || payload.internal || payload.text !== blocksToAgentHistoryText(blocks.data)) throw new UnavailableCard();
      // A chat message has no clicked card ID. Every visible live approval in this thread
      // participates in disambiguation, including cards published by another teammate.
      const cards = await tx.$queryRaw<
        { id: string; seq: number; runId: string; botId: string; ask: unknown }[]
      >`
        SELECT m.id,m.seq,m."runId",r."botId",b AS ask FROM messages m
        JOIN runs r ON r.id=m."runId" AND r."threadId"=m."threadId"
        CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
        JOIN external_effects e ON e.id=b->>'approvalEffectId' AND e."runId"=r.id AND e.status='intended'
        WHERE m."threadId"=${lease.threadId} AND m.role='bot' AND r."spaceId"=${source.spaceId}
          AND r."userId"=${source.userId} AND r.status IN ('running','waiting_input')
          AND b->>'kind'='ask' AND COALESCE(b->>'status','pending')='pending'
        ORDER BY m.seq DESC LIMIT 2`;
      const [card] = cards;
      const ask = MessageBlock.safeParse(card?.ask);
      if (
        cards.length !== 1 ||
        !card ||
        card.seq >= human.seq ||
        (human.replyToMessageId && human.replyToMessageId !== card.id) ||
        (payload.answeredCardId && payload.answeredCardId !== card.id) ||
        card.runId !== source.runId ||
        card.botId !== lease.botId ||
        !ask.success ||
        ask.data.kind !== "ask" ||
        ask.data.approvalEffectId !== source.effectId ||
        ask.data.toolCallId !== source.toolCallId ||
        !ask.data.approvalEvidenceHash
      )
        throw new UnavailableCard();
      // The button refuses outstanding newer human input. Mark only the verified words on
      // this run; if any other check below refuses, the transaction rolls this mark back.
      if (
        !(await markSessionInputDelivered(tx, lease, source.inputId, { operationId: source.runId }))
      )
        throw new UnavailableCard();
      const answer = await commitAnswerRunInput(
        tx,
        {
          spaceId: source.spaceId,
          threadId: lease.threadId,
          runId: source.runId,
          messageId: card.id,
          answeredByUserId: source.userId,
          answer: ask.data.mailReply
            ? { action: "send", body: ask.data.mailReply.body, cc: ask.data.mailReply.cc }
            : "allow",
        },
        undefined,
        { messageId: source.messageId, text: source.text },
      );
      if (!answer) throw new UnavailableCard();
      return { kind: "answered" as const, answer };
    });
  } catch (error) {
    if (error instanceof UnavailableCard) return { kind: "unavailable" as const };
    if (error instanceof CandidateMailReviewPending) return { kind: "new_mail" as const };
    throw error;
  }
}

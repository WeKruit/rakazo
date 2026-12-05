import type { ReplyLanguage } from "@rakazo/core";
import { recruiterScreenLanguage } from "../recruiter-language.js";
import { recruitingSendReceipts, type ConversationSessionKey, type PrismaClient } from "@rakazo/db";

/** A completed approval is reported from the same role-scoped receipt as its original review card. */
export async function confirmedReplyNotice(
  db: PrismaClient,
  key: ConversationSessionKey,
  effectId: string,
  screen: ReplyLanguage | undefined,
) {
  const { receipts } = await recruitingSendReceipts(db, key, { effectId });
  const reply = receipts.find((r) => r.kind === "reply" && r.effectId === effectId);
  if (
    reply?.kind !== "reply" ||
    reply.approved !== true ||
    !reply.dispatched ||
    !reply.provider ||
    !reply.cardMessageId ||
    !reply.cardDraft.to.length
  )
    return null;
  const recipients = reply.cardDraft.to.join(", ");
  const language = screen ?? (await recruiterScreenLanguage(db, key));
  return {
    cardMessageId: reply.cardMessageId,
    text:
      language === "zh"
        ? `已在原邮件线程回复 ${recipients}。`
        : `Sent the reply to ${recipients} in the original email thread.`,
  };
}

import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { MessageFlagKind } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { operatorEmails, RECRUITING_OPERATOR_EMAIL_DOMAIN, recordMessageFlag } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { TextJudge } from "./recruiting/judge/judge.js";
import { requireInternalRecipients, stageDeliveryRestricted } from "./stage-delivery.js";

/** The judge's two readings of a person's own message; the words are only the judge's to read. */
const QUESTIONS: Record<MessageFlagKind, string> = {
  frustrated:
    "Is the person who wrote this message frustrated, annoyed or impatient with the assistant or the product?",
  complaint:
    "Is this message a complaint about the assistant, its work or the product: something wrong, broken, slow, missing, repeated, or not what the person asked for?",
};
/** Probability of yes at which a reading becomes a flag. */
const FLAG_AT = 0.7;
const REPLY_CHARS = 1_500;

function text(blocks: unknown): string {
  return (Array.isArray(blocks) ? blocks : [])
    .flatMap((block: { kind?: unknown; text?: unknown }) =>
      block?.kind === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n")
    .trim();
}

/**
 * Asks the judge whether a person's own message is frustrated or a complaint. A flagged message is
 * kept for the operators' Feedback list and emailed once to every verified account at the team's
 * domain. On the shared stage only a flag on a team account is emailed, so simulated customers
 * never mail the team. A message the judge could not answer is logged as not checked.
 */
export async function flagUserMessage(
  deps: {
    prisma: Pick<PrismaClient, "message" | "messageFlag" | "user" | "$queryRaw">;
    judge?: { resolve(): Promise<Pick<TextJudge, "yesAll"> | undefined> };
    email?: TransactionalEmailProvider;
  },
  messageId: string,
): Promise<{ flags: MessageFlagKind[]; notified: string[] } | undefined> {
  const message = await deps.prisma.message.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      role: true,
      seq: true,
      blocks: true,
      threadId: true,
      thread: {
        select: {
          spaceId: true,
          userId: true,
          bot: { select: { name: true } },
          group: { select: { name: true } },
        },
      },
    },
  });
  if (message?.role !== "user") return undefined;
  const written = text(message.blocks);
  if (!written) return undefined;
  const judge = await deps.judge?.resolve().catch(() => undefined);
  if (!judge?.yesAll) {
    getLogger().warn("user_message.flag.not_checked", { messageId, reason: "no judge" });
    return undefined;
  }
  const before = await deps.prisma.message.findFirst({
    where: { threadId: message.threadId, role: "bot", seq: { lt: message.seq } },
    orderBy: { seq: "desc" },
    select: { blocks: true },
  });
  const reply = text(before?.blocks).slice(0, REPLY_CHARS);
  const answers = await judge.yesAll(QUESTIONS, {
    message: written,
    ...(reply ? { assistant_reply_before_it: reply } : {}),
  });
  if (!answers) {
    getLogger().warn("user_message.flag.not_checked", {
      messageId,
      reason: "judge did not answer",
    });
    return undefined;
  }
  const flags = (Object.keys(QUESTIONS) as MessageFlagKind[]).filter(
    (kind) => (answers.get(kind) ?? 0) >= FLAG_AT,
  );
  if (!flags.length) return { flags, notified: [] };
  const flag = await recordMessageFlag(deps.prisma, {
    messageId,
    threadId: message.threadId,
    spaceId: message.thread.spaceId,
    userId: message.thread.userId,
    kinds: flags,
  });
  if (!flag || !deps.email) return { flags, notified: [] };

  const author = await deps.prisma.user.findUnique({
    where: { id: message.thread.userId },
    select: { email: true, emailVerified: true },
  });
  const team = await operatorEmails(deps.prisma, RECRUITING_OPERATOR_EMAIL_DOMAIN);
  const authorEmail = author?.email.trim().toLowerCase() ?? "";
  if (stageDeliveryRestricted() && !(author?.emailVerified && team.includes(authorEmail)))
    return { flags, notified: [] };
  const conversation = message.thread.bot?.name ?? message.thread.group?.name ?? "a conversation";
  const reading = flags.map((kind) => (kind === "frustrated" ? "frustrated" : "complaining"));
  const notified: string[] = [];
  for (const to of team) {
    try {
      requireInternalRecipients([to]);
      await deps.email.send({
        to,
        subject: `Flagged: ${author?.email ?? "an account"} seems ${reading.join(" and ")}`,
        text: [
          `${author?.email ?? "An account"} wrote in ${conversation}:`,
          written,
          ...(reply ? ["The reply before it:", reply] : []),
          "All flags: Settings → Feedback.",
        ].join("\n\n"),
      });
      notified.push(to);
    } catch (error) {
      getLogger().error("user_message.flag.email_failed", error, { messageId });
    }
  }
  if (notified.length)
    await deps.prisma.messageFlag.update({
      where: { id: flag.id },
      data: { notifiedAt: new Date() },
    });
  return { flags, notified };
}

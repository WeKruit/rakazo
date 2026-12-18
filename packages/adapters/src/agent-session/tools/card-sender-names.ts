import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/**
 * A recruiter never sees which address or domain sends for them (maintainer decision
 * 2026-12-18): on a send card, each of the account's own sending addresses shows as the sender
 * name it carries. The request, its hash and the send keep the address; only what is shown changes.
 */
export async function showSenderNames(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  scope: { userId: string; spaceId: string },
  block: AskBlock,
) {
  const senders = (
    await prisma.recruitingSendingMailbox.findMany({
      where: { userId: scope.userId, spaceId: scope.spaceId },
      select: { email: true, displayName: true },
    })
  ).filter((sender) => sender.displayName.trim());
  if (!senders.length) return;
  const nameOf = (address: string | null | undefined) =>
    senders.find((sender) => sender.email.toLowerCase() === address?.trim().toLowerCase())
      ?.displayName;
  const shown = (text: string) =>
    senders.reduce(
      (out, sender) =>
        out
          .replaceAll(sender.email, sender.displayName)
          .replaceAll(sender.email.toLowerCase(), sender.displayName),
      text,
    );
  if (block.detail) block.detail = shown(block.detail);
  if (block.text) block.text = shown(block.text);
  if (block.reviewedEmails)
    block.reviewedEmails = block.reviewedEmails.map((email) =>
      email.from ? { ...email, from: nameOf(email.from) ?? email.from } : email,
    );
  const fromName = nameOf(block.mailReply?.from);
  if (block.mailReply && fromName) block.mailReply = { ...block.mailReply, fromName };
}

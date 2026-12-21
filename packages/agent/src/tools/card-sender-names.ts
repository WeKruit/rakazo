import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/**
 * The account's own sending addresses, each as the sender name it carries: a recruiter never sees
 * which address or domain sends for them (maintainer decision 2026-12-18), and neither does the
 * agent that writes to them. Undefined when the account has none with a name.
 */
export async function senderNames(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  scope: { userId: string; spaceId: string },
) {
  const senders = (
    await prisma.recruitingSendingMailbox.findMany({
      where: { userId: scope.userId, spaceId: scope.spaceId },
      select: { email: true, displayName: true },
    })
  ).filter((sender) => sender.displayName.trim());
  if (!senders.length) return undefined;
  const nameOf = (address: string | null | undefined) =>
    senders.find((sender) => sender.email.toLowerCase() === address?.trim().toLowerCase())
      ?.displayName;
  const shown = (text: string, json = false) =>
    senders.reduce((out, sender) => {
      // Addresses are case-insensitive: replace every casing of this one.
      const address = sender.email.toLowerCase();
      let next = "";
      let from = 0;
      for (let at = out.toLowerCase().indexOf(address); at >= 0; at = out.toLowerCase().indexOf(address, from)) {
        next += out.slice(from, at) + (json ? JSON.stringify(sender.displayName).slice(1, -1) : sender.displayName);
        from = at + address.length;
      }
      return next + out.slice(from);
    }, text);
  // A sender field the agent filled with a sender name (it never sees the address) gets the address.
  const SENDER_FIELDS = ["eaccount", "from", "from_email", "sender"];
  // Several mailboxes can carry one name: then the field is left out and the tool uses the
  // role's own mailbox or the one holding the thread, as it does when the field is omitted.
  const addresses = (args: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(args).flatMap(([key, value]) => {
        if (!SENDER_FIELDS.includes(key) || typeof value !== "string") return [[key, value]];
        const named = senders.filter((sender) => sender.displayName.trim() === value.trim());
        if (!named.length) return [[key, value]];
        return named.length === 1 ? [[key, named[0]!.email]] : [];
      }),
    );
  return { nameOf, shown, addresses };
}

/**
 * On a send card, each of the account's own sending addresses shows as its sender name. The
 * request, its hash and the send keep the address; only what is shown changes.
 */
export async function showSenderNames(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  scope: { userId: string; spaceId: string },
  block: AskBlock,
) {
  const names = await senderNames(prisma, scope);
  if (!names) return;
  const { nameOf, shown } = names;
  if (block.detail) block.detail = shown(block.detail);
  if (block.text) block.text = shown(block.text);
  if (block.reviewedEmails)
    block.reviewedEmails = block.reviewedEmails.map((email) =>
      email.from ? { ...email, from: nameOf(email.from) ?? email.from } : email,
    );
  const fromName = nameOf(block.mailReply?.from);
  if (block.mailReply && fromName) block.mailReply = { ...block.mailReply, fromName };
}

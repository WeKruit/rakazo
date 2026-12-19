import type { PrismaClient } from "@rakazo/db";
import { editDistance } from "./edit-distance.js";

const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

// CJK punctuation (、。！？ and full-width forms) separates addresses as a comma does (branch play
// 11-28, candidate-conversation: "ethan@…、ada@…" read Ada's address as "、ada@…").
const TYPED_ADDRESS =
  /[^\s\p{Script=Han}\u3000-\u303f\uff00-\uffef@<>()[\]{}"'`，,;；:：「」『』（）]+@[^\s\p{Script=Han}\u3000-\u303f\uff00-\uffef@<>()[\]{}"'`，,;；:：「」『』（）]+\.[a-z]{2,}/giu;

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * An address a person wrote in this run's conversation is theirs, not a guess: their own recent
 * message, or a teammate's brief that hands their words over. Delegated work also looks at the
 * conversation it came from, where the recruiter typed it, since a brief may paraphrase the
 * address away. Its mail can be read without a saved contact.
 */
export function addressTypedInConversation(
  prisma: Pick<PrismaClient, "message">,
  runId: string,
  email: string,
) {
  const wanted = fold(email);
  return inConversation(prisma, runId, (text) =>
    (text.match(TYPED_ADDRESS) ?? []).some((address) => fold(address) === wanted),
  );
}

/**
 * What people wrote in this run's conversation, read the same way as a typed address: the
 * recruiter's own words that an email may state as fact (user 12-19).
 */
export async function wordsInConversation(prisma: Pick<PrismaClient, "message">, runId: string) {
  const words: string[] = [];
  // Every message the recruiter wrote in the role (and the conversations that handed it work).
  await inConversation(
    prisma,
    runId,
    (text) => {
      words.push(text);
      return false;
    },
    500,
  );
  return words;
}

async function inConversation(
  prisma: Pick<PrismaClient, "message">,
  runId: string,
  found: (text: string) => boolean,
  take = 20,
) {
  const texts = (blocks: unknown) =>
    Array.isArray(blocks)
      ? blocks.filter(
          (
            block,
          ): block is {
            text: string;
            kind?: unknown;
            returnThreadId?: unknown;
          } =>
            block && typeof block === "object" && "text" in block && typeof block.text === "string",
        )
      : [];
  let where: Parameters<typeof prisma.message.findMany>[0] = {
    where: { role: "user", thread: { runs: { some: { id: runId } } } },
  };
  let owner: { spaceId: string; userId: string } | undefined;
  const seen = new Set<string>();
  // The run's own conversation, then up to two conversations that delegated to it.
  for (let hop = 0; hop < 3; hop += 1) {
    const rows = await prisma.message.findMany({
      ...where,
      orderBy: { seq: "desc" },
      take,
      select: {
        blocks: true,
        threadId: true,
        thread: { select: { spaceId: true, userId: true } },
      },
    });
    const from = new Set<string>();
    for (const row of rows) {
      seen.add(row.threadId);
      owner ??= row.thread;
      for (const block of texts(row.blocks)) {
        if (found(block.text)) return true;
        if (
          block.kind === "bot_message_received" &&
          typeof block.returnThreadId === "string" &&
          !seen.has(block.returnThreadId)
        )
          from.add(block.returnThreadId);
      }
    }
    if (!from.size || !owner) break;
    where = {
      where: { role: "user", threadId: { in: [...from] }, thread: { spaceId: owner.spaceId } },
    };
  }
  if (!owner?.userId) return false;
  // A role opened from the recruiter's request may hold only a later message of theirs, so their
  // own recent messages anywhere in this account count too; an agent's text never does.
  const own = await prisma.message.findMany({
    where: {
      role: "user",
      botId: null,
      createdAt: { gte: new Date(Date.now() - RECENT_MS) },
      thread: { spaceId: owner.spaceId, userId: owner.userId },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { blocks: true },
  });
  return own.some((row) =>
    texts(row.blocks).some(
      (block) => (block.kind === undefined || block.kind === "text") && found(block.text),
    ),
  );
}

/**
 * An address for someone who is not a saved candidate is used only when a person wrote it in the
 * conversation (or the brief that handed the work over): an agent that retypes it from memory can
 * get a letter wrong, and the mail would go to a stranger. Returns why it is refused, naming the
 * one closest saved address when it is a letter or two off.
 */
export async function untypedAddressRefusal(
  prisma: Pick<PrismaClient, "message">,
  runId: string | undefined,
  address: string,
  known: readonly string[],
): Promise<string | null> {
  if (!runId || (await addressTypedInConversation(prisma, runId, address))) return null;
  const wanted = address.trim().toLowerCase();
  const near = [...new Set(known.map((email) => email.trim().toLowerCase()))]
    .map((email) => ({ email, distance: editDistance(wanted, email) }))
    .filter((entry) => entry.distance > 0 && entry.distance <= 2)
    .sort((a, b) => a.distance - b.distance);
  // Named only when one address is the closest; two as close could be either person.
  const closest = near[0] && near[1]?.distance !== near[0].distance ? near[0] : undefined;
  return `Nothing was saved: ${address} is not an address anyone wrote in this conversation or a saved email of this role's candidates.${closest ? ` The closest saved address is ${closest.email}.` : ""}`;
}

/** "Ada Chen <ada@x.test>", the usual way to write a person with their address, or one value. */
export function recipientParts(entry: string): { value: string; name?: string } {
  const named = /^\s*"?([^"<>]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(entry);
  return named?.[1]
    ? { value: named[2]!.toLowerCase(), name: named[1] }
    : { value: (named?.[2] ?? entry).trim().toLowerCase() };
}

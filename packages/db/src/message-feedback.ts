import {
  FEEDBACK_REASONS,
  type FeedbackReason,
  type MessageFeedbackDetail,
  type MessageFeedbackReport,
  type MessageFlagKind,
  MessageFlagKindSchema,
  type MessageReaction,
  RATING_REACTIONS,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

const DAY_MS = 86_400_000;
const PAGE_SIZE = 30;
const REPLY_CHARS = 280;

export function feedbackRating(reaction: MessageReaction) {
  return reaction in RATING_REACTIONS
    ? RATING_REACTIONS[reaction as keyof typeof RATING_REACTIONS]
    : undefined;
}

function detailData(detail: MessageFeedbackDetail | undefined) {
  if (!detail) return {};
  return { reasons: [...new Set(detail.reasons)], note: detail.note || null };
}

/**
 * Record a rating reaction as feedback, or add the person's reasons to the one they already gave.
 * The reaction message is touched so a conversation history cached by change time re-reads it.
 */
export async function recordMessageFeedback(
  tx: Prisma.TransactionClient,
  input: {
    reactionMessageId: string;
    messageId: string;
    threadId: string;
    spaceId: string;
    userId: string;
    reaction: MessageReaction;
    detail?: MessageFeedbackDetail;
  },
) {
  const rating = feedbackRating(input.reaction);
  if (!rating) return false;
  await tx.messageFeedback.upsert({
    where: { reactionMessageId: input.reactionMessageId },
    create: {
      reactionMessageId: input.reactionMessageId,
      messageId: input.messageId,
      threadId: input.threadId,
      spaceId: input.spaceId,
      userId: input.userId,
      rating,
      ...detailData(input.detail),
    },
    update: detailData(input.detail),
  });
  await tx.message.update({
    where: { id: input.reactionMessageId },
    data: { updatedAt: new Date() },
  });
  return true;
}

type PageToken = { createdAt: string; id: string };

function readPageToken(token: string | undefined): PageToken | undefined {
  if (!token) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as PageToken;
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") return undefined;
    if (Number.isNaN(Date.parse(parsed.createdAt))) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function writePageToken(token: PageToken) {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

function replyText(blocks: unknown) {
  const text = (Array.isArray(blocks) ? blocks : [])
    .flatMap((block: { kind?: unknown; text?: unknown }) =>
      block?.kind === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > REPLY_CHARS ? `${text.slice(0, REPLY_CHARS - 1)}…` : text;
}

const isReason = (value: string): value is FeedbackReason =>
  (FEEDBACK_REASONS as readonly string[]).includes(value);
const isFlagKind = (value: string): value is MessageFlagKind =>
  MessageFlagKindSchema.safeParse(value).success;

/**
 * Rated replies and flagged messages over every account, newest first, keyset-paged by
 * (createdAt, id). Authorization is the caller's: only operators may read this, with a client
 * that sees every account.
 */
export async function summarizeMessageFeedback(
  prisma: Pick<PrismaClient, "$queryRaw">,
  options: { pageToken?: string; now?: Date; windowDays?: number } = {},
): Promise<MessageFeedbackReport> {
  const now = options.now ?? new Date();
  const windowDays = options.windowDays ?? 28;
  const since = new Date(now.getTime() - windowDays * DAY_MS);
  const after = readPageToken(options.pageToken);

  const [totals] = await prisma.$queryRaw<{ up: number; down: number; flagged: number }[]>`
    SELECT COUNT(*) FILTER (WHERE "rating" = 'up')::int AS "up",
      COUNT(*) FILTER (WHERE "rating" = 'down')::int AS "down",
      (SELECT COUNT(*)::int FROM "message_flags" WHERE "createdAt" >= ${since}) AS "flagged"
    FROM "message_feedback" WHERE "createdAt" >= ${since}`;
  const reasonRows = await prisma.$queryRaw<{ reason: string; count: number }[]>`
    SELECT r AS "reason", COUNT(*)::int AS "count"
    FROM "message_feedback", unnest("reasons") AS r
    WHERE "createdAt" >= ${since} AND "rating" = 'down'
    GROUP BY 1 ORDER BY 2 DESC, 1`;
  // Ratings on replies and the judge's flags on people's own messages, as one newest-first list.
  const rows = await prisma.$queryRaw<
    {
      id: string;
      createdAt: Date;
      rating: string;
      reasons: string[];
      kinds: string[];
      note: string | null;
      accountEmail: string | null;
      conversation: string | null;
      blocks: unknown;
    }[]
  >`
    SELECT e."id", e."createdAt", e."rating", e."reasons", e."kinds", e."note",
      u."email" AS "accountEmail", COALESCE(b."name", g."name") AS "conversation",
      m."blocks"
    FROM (
      SELECT f."id", f."createdAt", f."rating", f."reasons", ARRAY[]::text[] AS "kinds", f."note",
        f."userId", f."threadId", f."messageId"
      FROM "message_feedback" f
      UNION ALL
      SELECT x."id", x."createdAt", 'flag', ARRAY[]::text[], x."kinds", NULL,
        x."userId", x."threadId", x."messageId"
      FROM "message_flags" x
    ) e
    JOIN "messages" m ON m."id" = e."messageId"
    LEFT JOIN "user" u ON u."id" = e."userId"
    LEFT JOIN "threads" t ON t."id" = e."threadId"
    LEFT JOIN "bots" b ON b."id" = t."botId"
    LEFT JOIN "chat_groups" g ON g."id" = t."groupId"
    ${
      after
        ? Prisma.sql`WHERE (e."createdAt", e."id") < (${new Date(after.createdAt)}, ${after.id})`
        : Prisma.empty
    }
    ORDER BY e."createdAt" DESC, e."id" DESC
    LIMIT ${PAGE_SIZE + 1}`;
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    windowDays,
    up: totals?.up ?? 0,
    down: totals?.down ?? 0,
    flagged: totals?.flagged ?? 0,
    reasons: reasonRows.flatMap((row) =>
      isReason(row.reason) ? [{ reason: row.reason, count: row.count }] : [],
    ),
    entries: page.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      rating: row.rating === "up" ? "up" : row.rating === "flag" ? "flag" : "down",
      reasons: row.reasons.filter(isReason),
      flags: row.kinds.filter(isFlagKind),
      note: row.note,
      accountEmail: row.accountEmail,
      conversation: row.conversation,
      reply: replyText(row.blocks),
    })),
    ...(rows.length > PAGE_SIZE && last
      ? { nextPageToken: writePageToken({ createdAt: last.createdAt.toISOString(), id: last.id }) }
      : {}),
  };
}

/**
 * Keep the judge's flag on a person's message. Null when the message was already flagged, so a
 * retried job never emails the team twice.
 */
export async function recordMessageFlag(
  prisma: Pick<PrismaClient, "messageFlag">,
  input: {
    messageId: string;
    threadId: string;
    spaceId: string;
    userId: string;
    kinds: MessageFlagKind[];
  },
): Promise<{ id: string } | null> {
  try {
    return await prisma.messageFlag.create({ data: input, select: { id: true } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
      return null;
    throw error;
  }
}

/** Every verified account at the operators' own email domain, e.g. the whole team. */
export async function operatorEmails(
  prisma: Pick<PrismaClient, "$queryRaw">,
  domain: string,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ email: string }[]>`
    SELECT DISTINCT lower(btrim(email)) AS "email" FROM "user"
    WHERE "emailVerified" IS TRUE AND right(lower(btrim(email)), ${domain.length + 1}) = ${`@${domain}`}
    ORDER BY 1`;
  return rows.map((row) => row.email);
}

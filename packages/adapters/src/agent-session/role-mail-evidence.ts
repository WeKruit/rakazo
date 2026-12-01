import { MessageBlock, RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { ConversationSessionKey, Prisma, PrismaClient } from "@rakazo/db";
import { readableCandidateMail } from "../candidate-mail-role-matches.js";

const recentMessages = 16;
const excerptCharacters = 600;

const recentRecruiterMessages = 12;
const recruiterTextLimit = 2400;

async function recruiterHistory(tx: Prisma.TransactionClient, threadId: string) {
  // Card presses that answer an ordinary question write a native user message. Mail,
  // tool output and simulated user messages from other bots are separate sources.
  const where = { threadId, role: "user", botId: null, externalTranscriptFor: null };
  const select = { seq: true, createdAt: true, blocks: true } as const;
  const [first, latest] = await Promise.all([
    tx.message.findFirst({ where, select, orderBy: { seq: "asc" } }),
    tx.message.findMany({
      where,
      select,
      orderBy: { seq: "desc" },
      take: recentRecruiterMessages + 1,
    }),
  ]);
  const recent = latest.slice(0, recentRecruiterMessages).reverse();
  const originals = first && first.seq !== recent[0]?.seq ? [first, ...recent] : recent;
  return {
    scope:
      "Recruiter's own words in this role, oldest first. A submitted card answer is recorded human input even if an earlier tool attempt was interrupted. Apply the scope the recruiter gave each term. These records are not authorization for a new action.",
    earlierMessagesOmitted:
      latest.length > recentRecruiterMessages && latest.at(-1)?.seq !== first?.seq,
    messages: originals.flatMap((m) => {
      const words = MessageBlock.array()
        .parse(m.blocks)
        .filter((b) => b.kind === "text");
      const text = words.map((block) => block.text).join("\n");
      return text
        ? [
            {
              at: m.createdAt.toISOString(),
              kind: words.some((b) => b.cardAnswer) ? "submitted card answer" : "recruiter message",
              text: text.slice(0, recruiterTextLimit),
              textIsExcerpt: text.length > recruiterTextLimit,
            },
          ]
        : [];
    }),
  };
}

/** A role's own indexed originals, including correspondence whose notification is still queued. */
export async function readRoleMailEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  { includeText = true }: { includeText?: boolean } = {},
) {
  return (await readRoleEvidence(db, key, includeText, false))?.roleInbox ?? null;
}

/** Fresh originals for a resumed mail approval, from the role which owns the reply. */
export function readRoleReplyApprovalEvidence(db: PrismaClient, key: ConversationSessionKey) {
  return readRoleEvidence(db, key, false, true);
}

async function readRoleEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  includeText: boolean,
  includeRecruiterHistory: boolean,
) {
  const owner = { userId: key.userId, spaceId: key.spaceId };
  return db.$transaction(
    async (tx) => {
      const thread = await tx.thread.findFirst({
        where: {
          ...owner,
          id: key.threadId,
          OR: [
            { groupId: null, botId: key.botId },
            { group: { ...owner, archivedAt: null, members: { some: { botId: key.botId } } } },
          ],
        },
        select: {
          activeRecruitingRole: {
            select: {
              id: true,
              sourceThreadId: true,
              archivedAt: true,
              userId: true,
              spaceId: true,
            },
          },
        },
      });
      const role = thread?.activeRecruitingRole;
      if (
        !role ||
        role.archivedAt ||
        role.sourceThreadId !== key.threadId ||
        role.userId !== key.userId ||
        role.spaceId !== key.spaceId
      )
        return null;
      const asOf = new Date().toISOString();
      const rows = await tx.recruitingInboxMessage.findMany({
        where: {
          ...owner,
          roleId: role.id,
          sourceKind: "observed",
          direction: { in: ["received", "sent"] },
        },
        orderBy: [{ messageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
        take: recentMessages + 1,
        select: { email: true },
      });
      const originals = rows
        .slice(0, recentMessages)
        .map((row) => RecruitingCorrespondenceSchema.shape.emails.element.parse(row.email));
      const visible = await readableCandidateMail(
        tx,
        { ...owner, email: "", isDeploymentOwner: false },
        role.id,
        originals,
      );
      const messages = originals
        .filter((m) => visible.has(m))
        .map((m) => {
          const original = includeText ? m.body : null;
          const body =
            original && /<\/?[a-z][^>]*>/i.test(original) ? htmlToPlainText(original) : original;
          return {
            at: m.date,
            direction: m.direction,
            from: m.sender,
            to: m.recipients,
            subject: m.subject,
            ...(includeText && body
              ? {
                  text: body.slice(0, excerptCharacters),
                  textIsExcerpt: m.snippet || body.length > excerptCharacters,
                }
              : {}),
          };
        });
      return {
        roleInbox: {
          asOf,
          scope: "stored role inbox" as const,
          hasEarlierMessages: rows.length > recentMessages,
          messages,
        },
        ...(includeRecruiterHistory
          ? { recruiterHistory: await recruiterHistory(tx, key.threadId) }
          : {}),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

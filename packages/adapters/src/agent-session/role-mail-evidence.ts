import { RecruitingCorrespondenceSchema } from "@rakazo/contracts";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { ConversationSessionKey, PrismaClient } from "@rakazo/db";
import { readableCandidateMail } from "../candidate-mail-role-matches.js";

const recentMessages = 16;
const excerptCharacters = 600;

/** A role's own indexed originals, including correspondence whose notification is still queued. */
export async function readRoleMailEvidence(
  db: PrismaClient,
  key: ConversationSessionKey,
  { includeText = true }: { includeText?: boolean } = {},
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
        asOf,
        scope: "stored role inbox" as const,
        hasEarlierMessages: rows.length > recentMessages,
        messages,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

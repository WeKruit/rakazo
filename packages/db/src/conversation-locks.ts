import type { Prisma } from "./client.js";

/**
 * Lock two conversations for one transaction: role (group) conversations first, then the
 * account-wide conversation or a direct chat, then by id.
 * Every transaction that writes into both a role's conversation and the conversation that gave it
 * work takes the two rows in this one order, or two of them deadlock (Postgres: take row locks in
 * one order).
 */
export async function lockConversationPair(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  threadIds: readonly [string, string],
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM threads WHERE id IN (${threadIds[0]}, ${threadIds[1]})
    ORDER BY ("groupId" IS NULL OR "groupId" LIKE 'recruiting-global-%'), id
    FOR NO KEY UPDATE`;
}

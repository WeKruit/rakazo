import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

type Scope = Pick<Actor, "spaceId" | "userId">;
export type MailboxCursor = { through: string; until?: string; after?: string };

export async function readMailboxCursor(
  prisma: PrismaClient,
  { userId, spaceId }: Scope,
  key: string,
) {
  const rows = await prisma.$queryRaw<
    { state: MailboxCursor | null }[]
  >`SELECT mailbox_cursors -> ${key} AS state FROM recruiting_inbox_index_progress WHERE user_id=${userId} AND space_id=${spaceId}`;
  return rows[0]?.state ?? null;
}
/** Every mailbox cursor of the account, by key. */
export async function readMailboxCursors(prisma: PrismaClient, { userId, spaceId }: Scope) {
  const rows = await prisma.$queryRaw<
    { state: Record<string, MailboxCursor> | null }[]
  >`SELECT mailbox_cursors AS state FROM recruiting_inbox_index_progress WHERE user_id=${userId} AND space_id=${spaceId}`;
  return rows[0]?.state ?? {};
}
export async function advanceMailboxCursor(
  prisma: PrismaClient,
  { userId, spaceId }: Scope,
  key: string,
  old: MailboxCursor | null,
  next: MailboxCursor,
) {
  const count =
    await prisma.$executeRaw`INSERT INTO recruiting_inbox_index_progress(user_id,space_id,mailbox_cursors)
    VALUES(${userId},${spaceId},jsonb_build_object(${key}::text,${JSON.stringify(next)}::jsonb))
    ON CONFLICT(user_id,space_id) DO UPDATE SET mailbox_cursors=COALESCE(recruiting_inbox_index_progress.mailbox_cursors,'{}'::jsonb)||EXCLUDED.mailbox_cursors
    WHERE (recruiting_inbox_index_progress.mailbox_cursors -> ${key}) IS NOT DISTINCT FROM ${old ? JSON.stringify(old) : null}::jsonb`;
  return count === 1;
}

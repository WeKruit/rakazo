import type { Actor } from "@rakazo/contracts";
import { noReplyDueAt } from "@rakazo/core";
import { Prisma } from "./generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * Applies newly stored mail of one role to its "remind me if no reply" waits, so Tasks and Today
 * read stored state: a message from the person after our latest send ends the wait (replied); a
 * newer send of ours moves the anchor and restarts a weekday wait. A replayed older message
 * changes nothing, since both compare with the stored anchor.
 */
export async function applyMailToNoReplyReminders(
  tx: Tx,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleId: string,
) {
  const mail = Prisma.sql`m.user_id=r."ownerUserId" AND m.space_id=r."spaceId" AND m.role_id=r."roleId"
    AND COALESCE(m.thread_key,'message:'||m.id)=r."threadKey"
    AND m.message_at > r."sentAt" AND m.message_at <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC'`;
  const waits = Prisma.sql`r."ownerUserId"=${actor.userId} AND r."spaceId"=${actor.spaceId}
    AND r."roleId"=${roleId} AND r."threadKey" IS NOT NULL AND r.status='open'`;
  await tx.$executeRaw(Prisma.sql`
    UPDATE recruiting_reminders r SET status='dismissed', outcome='replied', "updatedAt"=now()
    WHERE ${waits} AND EXISTS (SELECT 1 FROM recruiting_inbox_messages m WHERE ${mail} AND m.direction='received')`);
  const resent = await tx.$queryRaw<
    { id: string; sent_at: Date; wait: number | null; zone: string | null }[]
  >(Prisma.sql`
    SELECT r.id, s.sent_at, r."waitBusinessDays" AS wait, r."timeZone" AS zone
    FROM recruiting_reminders r CROSS JOIN LATERAL (
      SELECT max(m.message_at) AS sent_at FROM recruiting_inbox_messages m WHERE ${mail} AND m.direction='sent'
    ) s
    WHERE ${waits} AND s.sent_at IS NOT NULL`);
  for (const row of resent)
    await tx.recruitingReminder.update({
      where: { id: row.id },
      data: {
        sentAt: row.sent_at,
        ...(row.wait && row.zone ? { dueAt: noReplyDueAt(row.sent_at, row.wait, row.zone) } : {}),
      },
    });
}

import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { AdminFlagRecord, PrismaClient } from "@rakazo/db";
import { markAdminFlagNotified, operatorEmails, recordAdminFlag } from "@rakazo/db"
import { RECRUITING_OPERATOR_EMAIL_DOMAIN } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import { requireInternalRecipients, stageDeliveryRestricted } from "./stage-delivery.js";

export type RaiseAdminFlagInput = Parameters<typeof recordAdminFlag>[1] & {
  /** The email's subject line, written by the caller for its kind. */
  subject: string;
  /** Lines after the flag's text in the email, e.g. the reply before a flagged message. */
  context?: string[];
};

/**
 * The one way to tell the team (every verified account at the operator domain) about something:
 * keeps the flag, and emails the team once per new flag. On the shared stage only a flag on a team
 * account is emailed, so simulated customers never mail the team; every recipient still passes the
 * stage delivery check. The flag is kept whether or not mail goes out.
 */
export async function raiseAdminFlag(
  deps: {
    prisma: Pick<PrismaClient, "adminFlag" | "user" | "$queryRaw">;
    email?: TransactionalEmailProvider;
  },
  input: RaiseAdminFlagInput,
): Promise<{ flag: AdminFlagRecord; created: boolean; notified: string[] }> {
  const { subject, context, ...record } = input;
  const { flag, created } = await recordAdminFlag(deps.prisma, record);
  if (!created || !deps.email) return { flag, created, notified: [] };
  const author = await deps.prisma.user.findUnique({
    where: { id: record.userId },
    select: { email: true, emailVerified: true },
  });
  const team = await operatorEmails(deps.prisma, RECRUITING_OPERATOR_EMAIL_DOMAIN);
  const authorEmail = author?.email.trim().toLowerCase() ?? "";
  if (stageDeliveryRestricted() && !(author?.emailVerified && team.includes(authorEmail)))
    return { flag, created, notified: [] };
  const notified: string[] = [];
  for (const to of team) {
    try {
      requireInternalRecipients([to]);
      await deps.email.send({
        to,
        subject,
        text: [
          `Account: ${author?.email ?? "unknown"}`,
          record.text,
          ...(context ?? []),
          "All flags: Settings → Feedback.",
        ].join("\n\n"),
      });
      notified.push(to);
    } catch (error) {
      getLogger().error("admin_flag.email_failed", error, { flagId: flag.id, kind: flag.kind });
    }
  }
  if (notified.length) await markAdminFlagNotified(deps.prisma, flag.id);
  return { flag, created, notified };
}

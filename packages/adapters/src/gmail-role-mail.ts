import type { AdapterContext } from "@rakazo/adapter-kit";
import { IsolationError, type PrismaClient } from "@rakazo/db";

type HeaderKey = "providerThreadId" | "providerMessageId";
type MailScope = {
  spaceId: string;
  userId: string;
  roleId: string;
  sourceId: string;
  mailbox?: string;
};

export async function gmailRoleScope(
  prisma: PrismaClient,
  context: AdapterContext,
  sourceId: string,
) {
  // Background mailbox reads are owned by the check-in worker. Interactive reads carry a run.
  if (!context.runId) return null;
  const { spaceId, userId } = context;
  const run = await prisma.run.findFirst({
    where: { id: context.runId, spaceId, userId, botId: context.botId },
    select: { thread: { select: { activeRecruitingRoleId: true } } },
  });
  if (!run) throw new IsolationError();
  const roleId = run.thread.activeRecruitingRoleId;
  return roleId ? { spaceId, userId, roleId, sourceId } : null;
}

/** A choice leaves its original record in Kruit. It grants that very email to its selected role.
 * Mixed-role provider threads can only be opened message by message in the role's history. */
export async function readableGmailIds(
  prisma: PrismaClient,
  { spaceId, userId, roleId, sourceId, mailbox }: MailScope,
  key: HeaderKey,
  ids: string[],
) {
  if (!ids.length) return new Set<string>();
  const rows = await prisma.recruitingInboxMessage.findMany({
    where: {
      spaceId,
      userId,
      sourceId,
      sourceKind: "observed",
      OR: ids.map((id) => ({ email: { path: [key], equals: id } })),
    },
    select: { roleId: true, email: true },
  });
  const claims = new Map<string, Map<string, Set<string>>>();
  for (const row of rows) {
    const mail = row.email as {
      eaccount?: string | null;
      providerThreadId?: string;
      providerMessageId?: string;
    };
    if (mailbox && mail.eaccount?.toLowerCase() !== mailbox.toLowerCase()) continue;
    const id = mail[key],
      messageId = mail.providerMessageId;
    if (!id || !messageId) continue;
    const messages = claims.get(id) ?? new Map<string, Set<string>>();
    const roles = messages.get(messageId) ?? new Set<string>();
    if (row.roleId) roles.add(row.roleId);
    messages.set(messageId, roles);
    claims.set(id, messages);
  }
  return new Set(
    [...claims]
      .filter(([, messages]) =>
        [...messages.values()].every((roles) => roles.size === 1 && roles.has(roleId)),
      )
      .map(([id]) => id),
  );
}

export async function requireGmailMailId(
  prisma: PrismaClient,
  scope: MailScope | null,
  key: HeaderKey,
  id: unknown,
) {
  if (
    scope &&
    (typeof id !== "string" || !(await readableGmailIds(prisma, scope, key, [id])).has(id))
  )
    throw new IsolationError(
      "Read correspondence assigned to this role in recruiting_candidates mail_history",
    );
}

import { inboxMessagePath, inboxThreadKey } from "@rakazo/contracts";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { IsolationError, type PrismaClient } from "@rakazo/db"
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";

export const accountGmailOriginalTools: ReadonlyMap<string, string> = new Map([
  [
    "search_threads",
    "Search this conversation's authorized Gmail threads in the original mailbox. Use folder and recipient together (in:sent to:address or in:drafts to:address). Run every requested folder separately and follow nextPageToken. A result identifies matching authorized threads, not a count of messages in the entire mailbox; open the matches to check their original messages.",
  ],
  [
    "get_message",
    "Read one sent or received Gmail original by its exact provider messageId from this recruiting conversation's Inbox or send receipt. The send receipt identifies the outgoing original. For a correspondent's reply, select their incoming message from get_thread by sender and requested time. Resolve the original from the saved Inbox record, sender and time, reusing its providerMessageId. When a named original is still in Kruit, ask Kruit to verify its filing and route it to the authorized role. Set show to true to post a link the recruiter can click. Use show false to read it privately.",
  ],
  [
    "get_thread",
    "Read a Gmail thread by its exact provider threadId from this recruiting conversation's Inbox or send receipt. Each returned message must belong to this conversation. For a link the recruiter can click, use get_message with the original's id and show true. Each original also has an inboxUrl for linking from a report.",
  ],
]);

type HeaderKey = "providerThreadId" | "providerMessageId";
type MailScope = {
  spaceId: string;
  userId: string;
  sourceId: string;
  mailbox?: string;
} & ({ roleId: string; conversationId?: never } | { conversationId: string; roleId: null });

export async function gmailRoleScope(
  prisma: PrismaClient,
  context: AdapterContext,
  sourceId: string,
) {
  // Background mailbox reads are owned by the check-in worker. Interactive reads carry a run.
  if (!context.runId) return null;
  const scope = await gmailReadScope(prisma, context, sourceId);
  return scope?.roleId ? scope : null;
}

/** Interactive Gmail reads are bound to the persisted run and its recruiting conversation. */
export async function gmailReadScope(
  prisma: PrismaClient,
  context: AdapterContext,
  sourceId: string,
) {
  if (!context.runId) {
    if (context.accountWideConversation) {
      // The private ingress worker checks new originals before any Inbox row or agent run exists.
      const { spaceId, userId, botId, mailboxCheckinThreadId } = context;
      if (
        !botId ||
        !mailboxCheckinThreadId ||
        !(await prisma.thread.findFirst({
          where: {
            id: mailboxCheckinThreadId,
            spaceId,
            userId,
            groupId: recruitingGlobalGroupId(context),
            activeRecruitingRoleId: null,
            group: { archivedAt: null, members: { some: { botId, bot: { archivedAt: null } } } },
          },
          select: { id: true },
        }))
      )
        throw new IsolationError();
    }
    return null;
  }
  const { spaceId, userId } = context;
  const groupId = recruitingGlobalGroupId(context);
  const run = await prisma.run.findFirst({
    where: {
      id: context.runId,
      spaceId,
      userId,
      botId: context.botId,
      thread: {
        spaceId,
        userId,
        ...(context.accountWideConversation
          ? { groupId, activeRecruitingRoleId: null, group: { archivedAt: null } }
          : {}),
      },
    },
    select: { thread: { select: { id: true, groupId: true, activeRecruitingRoleId: true } } },
  });
  if (!run) throw new IsolationError();
  const thread = run.thread;
  if (thread.groupId === groupId && !thread.activeRecruitingRoleId && context.botId)
    return { spaceId, userId, sourceId, roleId: null, conversationId: thread.id };
  if (context.accountWideConversation || thread.groupId?.startsWith("recruiting-global-"))
    throw new IsolationError();
  return thread.activeRecruitingRoleId
    ? { spaceId, userId, sourceId, roleId: thread.activeRecruitingRoleId }
    : null;
}

/** A choice leaves its original record in Kruit. It grants that very email to its selected role.
 * Mixed-role provider threads can only be opened message by message in the role's history. */
async function readableGmailRecords(
  prisma: PrismaClient,
  { spaceId, userId, roleId, conversationId, sourceId, mailbox }: MailScope,
  key: HeaderKey,
  ids: string[],
  providerThreadId?: string,
) {
  if (!ids.length) return new Map<string, string | null>();
  const rows = await prisma.recruitingInboxMessage.findMany({
    where: {
      spaceId,
      userId,
      sourceId,
      sourceKind: "observed",
      organizationId: null,
      OR: ids.map((id) => ({ email: { path: [key], equals: id } })),
    },
    select: { roleId: true, threadId: true, threadKey: true, email: true },
  });
  const expected = conversationId ? `chat:${conversationId}` : `role:${roleId}`;
  const claims = new Map<string, Map<string, Set<string>>>();
  const threadKeys = new Map<string, Set<string>>();
  for (const row of rows) {
    const mail = row.email as {
      eaccount?: string | null;
      providerThreadId?: string;
      providerMessageId?: string;
    };
    if (mailbox) {
      const sameMailbox = mail.eaccount
        ? mail.eaccount.toLowerCase() === mailbox.toLowerCase()
        : mail.providerThreadId && row.threadKey === inboxThreadKey({
            sourceId, organizationId: null, mailbox, threadId: mail.providerThreadId,
          });
      if (!sameMailbox) continue;
    }
    const id = mail[key],
      messageId = mail.providerMessageId;
    if (!id || !messageId || (providerThreadId && mail.providerThreadId !== providerThreadId))
      continue;
    const messages = claims.get(id) ?? new Map<string, Set<string>>();
    const roles = messages.get(messageId) ?? new Set<string>();
    if (row.roleId) roles.add(`role:${row.roleId}`);
    else if (conversationId) roles.add(`chat:${row.threadId}`);
    messages.set(messageId, roles);
    claims.set(id, messages);
    if (row.threadKey) {
      const keys = threadKeys.get(id) ?? new Set<string>();
      keys.add(row.threadKey);
      threadKeys.set(id, keys);
    }
  }
  const allowed = new Map<string, string | null>();
  for (const [id, messages] of claims) {
    if ([...messages.values()].every((roles) => roles.size === 1 && roles.has(expected))) {
      const keys = threadKeys.get(id);
      allowed.set(id, keys?.size === 1 ? [...keys][0]! : null);
    }
  }
  return allowed;
}

export async function readableGmailIds(
  prisma: PrismaClient,
  scope: MailScope,
  key: HeaderKey,
  ids: string[],
  providerThreadId?: string,
) {
  return new Set((await readableGmailRecords(prisma, scope, key, ids, providerThreadId)).keys());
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
      scope.conversationId
        ? "Use a Gmail message or thread ID recorded in this recruiting conversation."
        : "Read correspondence assigned to this role in recruiting_candidates mail_history",
    );
}

/** A provider thread can acquire messages after the Inbox was indexed. Verify each original before returning it. */
export async function accountGmailOriginal(
  prisma: PrismaClient,
  scope: MailScope,
  body: Record<string, unknown>,
  thread: boolean,
) {
  const threadId = thread ? body.id : body.threadId;
  const messages = thread ? body.messages : [body];
  if (typeof threadId !== "string" || !Array.isArray(messages) || !messages.length)
    throw new IsolationError();
  const ids = messages.map((message) => {
    if (message?.threadId !== threadId || typeof message.id !== "string" || !message.id)
      throw new IsolationError();
    return message.id as string;
  });
  const allowed = await readableGmailRecords(prisma, scope, "providerMessageId", ids, threadId);
  if (ids.some((id) => !allowed.has(id)))
    throw new IsolationError(
      "This Gmail thread includes a message outside this recruiting conversation. Read its recorded messages individually.",
    );
  const owner = scope.conversationId ?? scope.roleId;
  const originals = messages.map((message) => {
    const key = allowed.get(message.id);
    return { ...message, inboxUrl: owner && key ? inboxMessagePath(owner, key, message.id) : null };
  });
  return thread ? { id: threadId, messages: originals } : originals[0]!;
}

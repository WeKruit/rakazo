import { ORPCError } from "@orpc/server";
import type { MemoryStore } from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import { wakeRoleOnPageEdit } from "@rakazo/adapters";
import type { Actor, MemoryDocument } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { ACCOUNT_PREFERENCES_FILE, ROLE_PREFERENCES_FILE } from "@rakazo/domain/approvals";

export type MemoryDocumentDeps = {
  prisma: PrismaClient;
  memory: Pick<MemoryStore, "commit">;
};

const GROUP_SCOPE_PREFIX = "group:";

/** The stored scope of one group conversation's documents (see MarkdownMemoryStore). */
export function groupMemoryScope(groupId: string) {
  return `${GROUP_SCOPE_PREFIX}${groupId}`;
}

/** Stored scope → the API's scope and, for a group document, its conversation. */
export function memoryDocumentScope(stored: string) {
  return stored.startsWith(GROUP_SCOPE_PREFIX)
    ? { scope: "group" as const, groupId: stored.slice(GROUP_SCOPE_PREFIX.length) }
    : { scope: stored as "bot" | "user" };
}

/** User documents span this owner's bots; bot documents require the bot's ownership too. */
export function memoryDocumentWhere(actor: Actor): Prisma.MemoryDocumentWhereInput {
  return {
    spaceId: actor.spaceId,
    userId: actor.userId,
    OR: [
      { scope: "user", botId: null },
      { scope: "bot", bot: { is: { spaceId: actor.spaceId, userId: actor.userId } } },
    ],
  };
}

/** One group conversation's documents, e.g. a role's memory; the caller checks the group. */
export function groupMemoryDocumentWhere(
  actor: Actor,
  groupId: string,
): Prisma.MemoryDocumentWhereInput {
  return {
    spaceId: actor.spaceId,
    userId: actor.userId,
    scope: groupMemoryScope(groupId),
    botId: null,
  };
}

export async function requireMemoryBot(prisma: PrismaClient, actor: Actor, botId?: string) {
  if (!botId) return;
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!bot) throw new ORPCError("NOT_FOUND");
}

export async function requireMemoryGroup(prisma: PrismaClient, actor: Actor, groupId?: string) {
  if (!groupId) return;
  const group = await prisma.chatGroup.findFirst({
    where: { id: groupId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!group) throw new ORPCError("NOT_FOUND");
}

/** A user, bot or group document by id; a group document's conversation is checked after. */
function ownedDocumentWhere(actor: Actor, documentId: string): Prisma.MemoryDocumentWhereInput {
  const where = memoryDocumentWhere(actor);
  return {
    id: documentId,
    ...where,
    OR: [...(where.OR ?? []), { scope: { startsWith: GROUP_SCOPE_PREFIX }, botId: null }],
  };
}

async function requireDocumentOwner(prisma: PrismaClient, actor: Actor, storedScope: string) {
  const owner = memoryDocumentScope(storedScope);
  if (owner.scope === "group") await requireMemoryGroup(prisma, actor, owner.groupId);
}

export async function memoryHistory(
  prisma: PrismaClient,
  actor: Actor,
  documentId: string,
  offset?: number,
) {
  const document = await prisma.memoryDocument.findFirst({
    where: ownedDocumentWhere(actor, documentId),
    include: {
      revisions: {
        orderBy:
          offset === undefined ? { revision: "desc" } : [{ revision: "desc" }, { id: "asc" }],
        ...(offset === undefined ? {} : { take: 200, skip: offset }),
      },
    },
  });
  if (!document) throw new ORPCError("NOT_FOUND");
  await requireDocumentOwner(prisma, actor, document.scope);
  return document.revisions.map((revision) => ({
    id: revision.id,
    documentId: revision.documentId,
    revision: revision.revision,
    content: revision.content,
    sourceRunId: revision.sourceRunId,
    sourceThreadId: revision.sourceThreadId,
    createdAt: revision.createdAt.toISOString(),
  }));
}

/** A saved edit of one memory document, with the text it replaced. */
export type MemoryDocumentEdit = {
  storedScope: string;
  path: string;
  before: string;
  saved: MemoryDocument;
};

export async function updateMemoryDocument(
  deps: MemoryDocumentDeps,
  actor: Actor,
  input: { documentId: string; content: string; expectedRevision: number },
  onSaved?: (edit: MemoryDocumentEdit) => Promise<void>,
): Promise<MemoryDocument> {
  const where = ownedDocumentWhere(actor, input.documentId);
  const document = await deps.prisma.memoryDocument.findFirst({ where });
  if (!document) throw new ORPCError("NOT_FOUND");
  await requireDocumentOwner(deps.prisma, actor, document.scope);
  try {
    const updated = await deps.memory.commit(
      {
        ...memoryDocumentScope(document.scope),
        botId: document.botId ?? undefined,
        path: document.path,
        content: input.content,
        expectedRevision: input.expectedRevision,
      },
      {
        operationId: "mem",
        traceId: "mem",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: new AbortController().signal,
      },
    );
    const saved: MemoryDocument = {
      ...updated,
      scope: memoryDocumentScope(document.scope).scope,
      botId: document.botId,
      updatedAt: new Date().toISOString(),
    };
    await onSaved?.({
      storedScope: document.scope,
      path: document.path,
      before: document.content,
      saved,
    });
    return saved;
  } catch (error) {
    if (!(error instanceof MemoryRevisionConflictError)) throw error;
    const current = await deps.prisma.memoryDocument.findFirst({
      where,
      select: { revision: true },
    });
    if (!current) throw new ORPCError("NOT_FOUND");
    throw new ORPCError("CONFLICT", {
      message: error.message,
      data: { currentRevision: current.revision },
    });
  }
}

/**
 * Writes the account's preferences file or one role conversation's, through the same memory
 * commit the agents' memory tool uses; revision 0 creates the file.
 */
export async function savePreferencesFile(
  deps: MemoryDocumentDeps,
  actor: Actor,
  input: { groupId: string | null; content: string; expectedRevision: number },
  onSaved?: (edit: MemoryDocumentEdit) => Promise<void>,
): Promise<MemoryDocument> {
  await requireMemoryGroup(deps.prisma, actor, input.groupId ?? undefined);
  const storedScope = input.groupId ? groupMemoryScope(input.groupId) : "user";
  const path = input.groupId ? ROLE_PREFERENCES_FILE : ACCOUNT_PREFERENCES_FILE;
  const existing = await deps.prisma.memoryDocument.findFirst({
    where: { spaceId: actor.spaceId, userId: actor.userId, scope: storedScope, botId: null, path },
    select: { id: true },
  });
  if (existing)
    return updateMemoryDocument(deps, actor, { documentId: existing.id, ...input }, onSaved);
  if (input.expectedRevision !== 0)
    throw new ORPCError("CONFLICT", { data: { currentRevision: 0 } });
  const created = await deps.memory
    .commit(
      {
        ...memoryDocumentScope(storedScope),
        path,
        content: input.content,
        expectedRevision: 0,
      },
      {
        operationId: "mem",
        traceId: "mem",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: new AbortController().signal,
      },
    )
    .catch((error: unknown) => {
      // Written meanwhile by the agent or another tab: the recruiter reloads and edits that one.
      if (error instanceof MemoryRevisionConflictError)
        throw new ORPCError("CONFLICT", { message: error.message });
      throw error;
    });
  const saved: MemoryDocument = {
    ...created,
    scope: memoryDocumentScope(storedScope).scope,
    botId: null,
    updatedAt: new Date().toISOString(),
  };
  await onSaved?.({ storedScope, path, before: "", saved });
  return saved;
}

/** A recruiter's edit of a role conversation's memory reaches that role's lead as a wake. */
export async function wakeRoleOnMemoryEdit(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "wakeSessions"> },
  actor: Actor,
  edit: MemoryDocumentEdit,
) {
  const owner = memoryDocumentScope(edit.storedScope);
  if (owner.scope !== "group") return;
  const thread = await deps.prisma.thread.findFirst({
    where: { groupId: owner.groupId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!thread) return;
  await wakeRoleOnPageEdit(deps, actor, thread.id, {
    subject: `memory file ${edit.path}`,
    key: `${edit.saved.id}:${edit.saved.revision}`,
    before: edit.before,
    after: edit.saved.content,
  });
}

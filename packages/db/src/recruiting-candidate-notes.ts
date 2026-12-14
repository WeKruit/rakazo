import type {
  Actor,
  CreateRecruitingCandidateNoteInput,
  ListRecruitingCandidateNotesInput,
  RecruitingCandidateNote,
  RecruitingNotesToolInput,
  UpdateRecruitingCandidateNoteInput,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { IsolationError, ownAccountDisplayName } from "./scope.js";

type Row = {
  id: string;
  roleId: string | null;
  candidateKey: string;
  body: string;
  artifactIds: string[];
  createdByBotId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// Scope is (spaceId, ownerUserId), like reminders; soft-deleted notes are never visible.
const owned = (actor: Actor) => ({
  spaceId: actor.spaceId,
  ownerUserId: actor.userId,
  deletedAt: null,
});

type Attachment = RecruitingCandidateNote["attachments"][number];
async function ownedAttachments(
  prisma: PrismaClient,
  actor: Actor,
  ids: readonly string[],
): Promise<Attachment[]> {
  if (!ids.length) return [];
  return prisma.artifact.findMany({
    where: { id: { in: [...new Set(ids)] }, userId: actor.userId, spaceId: actor.spaceId },
    select: { id: true, name: true, mimeType: true, size: true },
  });
}
const view = (
  r: Row,
  authors: { bots: ReadonlyMap<string, string>; owner?: string },
  attachments: readonly Attachment[],
): RecruitingCandidateNote => {
  const authorName = r.createdByBotId ? authors.bots.get(r.createdByBotId) : authors.owner;
  return {
    id: r.id,
    roleId: r.roleId,
    candidateKey: r.candidateKey,
    body: r.body,
    attachments: attachments.filter((item) => r.artifactIds.includes(item.id)),
    createdBy: r.createdByBotId ? "agent" : "user",
    ...(authorName ? { authorName } : {}),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
};

async function botNames(prisma: PrismaClient, actor: Actor, rows: readonly Row[]) {
  const ids = [...new Set(rows.flatMap((r) => (r.createdByBotId ? [r.createdByBotId] : [])))];
  if (!ids.length) return new Map<string, string>();
  const bots = await prisma.bot.findMany({
    where: { id: { in: ids }, spaceId: actor.spaceId },
    select: { id: true, name: true },
  });
  return new Map(bots.map((bot) => [bot.id, bot.name]));
}

async function authorNames(prisma: PrismaClient, actor: Actor, rows: readonly Row[]) {
  return {
    bots: await botNames(prisma, actor, rows),
    owner: rows.some((row) => !row.createdByBotId) ? await ownAccountDisplayName(prisma, actor) : undefined,
  };
}

const one = async (prisma: PrismaClient, actor: Actor, row: Row) =>
  view(
    row,
    await authorNames(prisma, actor, [row]),
    await ownedAttachments(prisma, actor, row.artifactIds),
  );

async function requireOwnedRole(prisma: PrismaClient, actor: Actor, roleId: string) {
  const role = await prisma.recruitingRole.findFirst({
    where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!role) throw new IsolationError();
}

export async function listRecruitingCandidateNotes(
  prisma: PrismaClient,
  actor: Actor,
  input: ListRecruitingCandidateNotesInput,
) {
  const rows = await prisma.recruitingCandidateNote.findMany({
    where: {
      ...owned(actor),
      candidateKey: { in: input.candidateKeys },
      ...(input.roleId ? { roleId: input.roleId } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const names = await authorNames(prisma, actor, rows);
  const attachments = await ownedAttachments(
    prisma,
    actor,
    rows.flatMap((row) => row.artifactIds),
  );
  return { items: rows.map((row) => view(row, names, attachments)) };
}

export async function createRecruitingCandidateNote(
  prisma: PrismaClient,
  actor: Actor,
  input: CreateRecruitingCandidateNoteInput,
  botId?: string,
) {
  if (input.roleId) await requireOwnedRole(prisma, actor, input.roleId);
  const artifactIds = [...new Set(input.artifactIds ?? [])];
  if ((await ownedAttachments(prisma, actor, artifactIds)).length !== artifactIds.length)
    throw new IsolationError();
  const row = await prisma.recruitingCandidateNote.create({
    data: {
      spaceId: actor.spaceId,
      ownerUserId: actor.userId,
      roleId: input.roleId ?? null,
      candidateKey: input.candidateKey,
      body: input.body,
      artifactIds,
      createdByBotId: botId ?? null,
    },
  });
  return one(prisma, actor, row);
}

export async function updateRecruitingCandidateNote(
  prisma: PrismaClient,
  actor: Actor,
  input: UpdateRecruitingCandidateNoteInput,
  roleId?: string,
) {
  const found = await prisma.recruitingCandidateNote.findFirst({
    where: { id: input.id, ...owned(actor), ...(roleId && { roleId }) },
    select: { id: true },
  });
  if (!found) throw new IsolationError();
  const artifactIds = input.artifactIds && [...new Set(input.artifactIds)];
  if (
    artifactIds &&
    (await ownedAttachments(prisma, actor, artifactIds)).length !== artifactIds.length
  )
    throw new IsolationError();
  const row = await prisma.recruitingCandidateNote.update({
    where: { id: found.id },
    data: { body: input.body, ...(artifactIds ? { artifactIds } : {}) },
  });
  return one(prisma, actor, row);
}

export async function deleteRecruitingCandidateNote(
  prisma: PrismaClient,
  actor: Actor,
  id: string,
  now = new Date(),
  roleId?: string,
) {
  const { count } = await prisma.recruitingCandidateNote.updateMany({
    where: { id, ...owned(actor), ...(roleId && { roleId }) },
    data: { deletedAt: now },
  });
  if (!count) throw new IsolationError();
  return { ok: true as const };
}

/** Agent-tool op mapping; a created note is attributed to the run's bot. */
export function executeRecruitingNotesTool(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
  input: Exclude<
    RecruitingNotesToolInput,
    {
      operation:
        | "list_contact_addresses"
        | "confirm_contact_address"
        | "archive_material"
        | "read_mail_files"
        | "list_materials"
        | "read_mail_disposition"
        | "resolve_mail_materials"
        | "tag_contacts";
    }
  >,
  roleId?: string,
) {
  switch (input.operation) {
    case "list": {
      const { operation: _, ...rest } = input;
      return listRecruitingCandidateNotes(prisma, actor, rest);
    }
    case "create": {
      const { operation: _, ...rest } = input;
      return createRecruitingCandidateNote(prisma, actor, rest, botId);
    }
    case "update": {
      const { operation: _, ...rest } = input;
      return updateRecruitingCandidateNote(prisma, actor, rest, roleId);
    }
    case "delete":
      return deleteRecruitingCandidateNote(prisma, actor, input.id, undefined, roleId);
  }
}

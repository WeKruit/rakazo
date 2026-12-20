import { createHash, randomUUID } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { readActorArtifact } from "@rakazo/adapters";
import type {
  Actor,
  RecruitingChatContext,
  RecruitingCorrespondenceReference,
} from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import {
  AttachmentValidationError,
  connectorIntentLine,
  decodeAttachmentBase64,
  inferAttachmentMimeType,
  messageBlockForArtifact,
  promptTextForAttachments,
  validateAttachmentMimeType,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, Prisma, withResolvedArtifactVersion } from "@rakazo/db"
import { seesOperatorSpend } from "@rakazo/domain/billing";

function adapterContext(actor: Actor, botId: string, operationId: string) {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

export async function createOwnedArtifact(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Actor,
  input: {
    botId: string;
    groupId?: string;
    name: string;
    description?: string;
    mimeType: string;
    contentBase64: string;
    clientNonce?: string;
  },
) {
  const replayed = await findReplayedArtifact(deps.prisma, actor, input);
  if (replayed) return replayOwnedUpload(deps, actor, replayed, input.contentBase64);
  const mimeType =
    inferAttachmentMimeType(input.name, input.mimeType) === "application/zip"
      ? "application/zip"
      : input.mimeType;
  validateAttachmentMimeType(mimeType);
  const bytes = decodeAttachmentBase64(input.contentBase64);
  const context = adapterContext(actor, input.botId, `artifact-create:${input.botId}`);
  const stored = await deps.artifacts.put({ name: input.name, mimeType, bytes }, context);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const artifactId = randomUUID();
  const row = await withResolvedArtifactVersion(
    deps.prisma,
    {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: input.botId,
      groupId: input.groupId,
      name: input.name,
    },
    async (tx, { rootArtifactId, version }) => {
      // A retry of the same upload has the same name and target, so it waits on the same lock.
      const raced = await findReplayedArtifact(tx, actor, input);
      if (raced) return raced;
      return tx.artifact.create({
        data: {
          id: artifactId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: input.botId,
          groupId: input.groupId,
          name: input.name,
          description: input.description?.trim() || null,
          mimeType,
          size: bytes.byteLength,
          hash,
          storageKey: stored.id,
          rootArtifactId,
          version,
          clientNonce: input.clientNonce,
        },
      });
    },
  ).catch(async (error) => {
    // COMMIT may have reached PostgreSQL even if its acknowledgement never reached us.
    const committed = await deps.prisma.artifact.findFirst({
      where: {
        id: artifactId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: input.botId,
        groupId: input.groupId ?? null,
        storageKey: stored.id,
      },
    });
    if (committed) {
      await readVerifiedUpload(deps.artifacts, actor, committed);
      return committed;
    }
    const winner = await findReplayedArtifact(deps.prisma, actor, input).catch(
      async (lookupError) => {
        if (lookupError instanceof IsolationError)
          await deps.artifacts.remove(stored.id, context).catch(() => undefined);
        throw lookupError;
      },
    );
    if (winner) return winner;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ["P2002", "P2003"].includes(error.code)
    )
      await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  });
  if (row.id !== artifactId) {
    if (row.storageKey !== stored.id)
      await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    return replayOwnedUpload(deps, actor, row, input.contentBase64);
  }
  return createdArtifact(row);
}

type UploadRow = Prisma.ArtifactGetPayload<Record<string, never>>;

async function readVerifiedUpload(artifacts: ArtifactStore, actor: Actor, row: UploadRow) {
  const bytes = await artifacts.get(
    row.storageKey,
    adapterContext(actor, row.botId ?? row.id, `artifact-get:${row.id}`),
  );
  if (
    bytes.byteLength !== row.size ||
    createHash("sha256").update(bytes).digest("hex") !== row.hash
  )
    throw Error("The stored upload does not match its recorded content.");
}

async function replayOwnedUpload(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  row: UploadRow,
  contentBase64: string,
) {
  try {
    await readVerifiedUpload(deps.artifacts, actor, row);
    return createdArtifact(row);
  } catch (error) {
    if (!isAlreadyRemoved(error)) throw error;
  }
  // Older uploads can have a committed nonce and a missing object. Only the original bytes can repair it.
  const bytes = decodeAttachmentBase64(contentBase64);
  if (
    bytes.byteLength !== row.size ||
    createHash("sha256").update(bytes).digest("hex") !== row.hash
  )
    throw new AttachmentValidationError("This upload is missing. Retry with its original file.");
  const context = adapterContext(actor, row.botId ?? row.id, `artifact-repair:${row.id}`);
  const stored = await deps.artifacts.put(
    { name: row.name, mimeType: row.mimeType, bytes },
    context,
  );
  const repaired = { ...row, storageKey: stored.id };
  const identity = {
    id: row.id,
    spaceId: actor.spaceId,
    userId: actor.userId,
    groupId: row.groupId,
    botId: row.botId,
  };
  try {
    await readVerifiedUpload(deps.artifacts, actor, repaired);
  } catch (error) {
    await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  }
  const switched = await deps.prisma.artifact
    .updateMany({
      where: { ...identity, storageKey: row.storageKey, hash: row.hash },
      data: { storageKey: stored.id },
    })
    .catch(async (error) => {
      const committed = await deps.prisma.artifact.findFirst({
        where: { ...identity, storageKey: stored.id },
      });
      if (!committed) throw error;
      return { count: 1 };
    });
  if (switched.count) return createdArtifact(repaired);
  // Another repair or a deletion won. Never reinsert the artifact after the user's deletion.
  await deps.artifacts.remove(stored.id, context).catch(() => undefined);
  const winner = await deps.prisma.artifact.findFirst({ where: identity });
  if (!winner) throw new IsolationError();
  await readVerifiedUpload(deps.artifacts, actor, winner);
  return createdArtifact(winner);
}

/** The artifact an earlier upload with this nonce created; a nonce reused for another chat is refused. */
async function findReplayedArtifact(
  db: Pick<Prisma.TransactionClient, "artifact">,
  actor: Actor,
  input: { botId: string; groupId?: string; clientNonce?: string },
) {
  if (!input.clientNonce) return null;
  const row = await db.artifact.findFirst({
    where: { spaceId: actor.spaceId, userId: actor.userId, clientNonce: input.clientNonce },
  });
  if (!row) return null;
  // A group upload is stored under whichever member bot was first, which can change between retries.
  const sameTarget = input.groupId
    ? row.groupId === input.groupId
    : row.botId === input.botId && row.groupId === null;
  if (!sameTarget) throw new IsolationError();
  return row;
}

function createdArtifact(row: Prisma.ArtifactGetPayload<Record<string, never>>) {
  return {
    id: row.id,
    botId: row.botId,
    groupId: row.groupId,
    runId: row.runId,
    name: row.name,
    description: row.description,
    mimeType: row.mimeType,
    size: row.size,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  };
}

async function artifactDiagnostics(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Actor,
  input: { includeDiagnostics?: boolean },
) {
  return (
    actor.isDeploymentOwner &&
    input.includeDiagnostics === true &&
    (await seesOperatorSpend(prisma, actor.userId))
  );
}

// Set by the server when it writes its own working copy, never inferred from a name.
const internalArtifact = () => Prisma.sql`a."internal"`;

async function assertArtifactVisible(
  prisma: Pick<PrismaClient, "$queryRaw" | "user">,
  actor: Actor,
  input: { artifactId: string; includeDiagnostics?: boolean },
) {
  if (await artifactDiagnostics(prisma, actor, input)) return;
  const internal = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT a.id FROM "artifacts" a
    WHERE a.id = ${input.artifactId} AND a."spaceId" = ${actor.spaceId} AND a."userId" = ${actor.userId}
      AND ${internalArtifact()}
    LIMIT 1
  `);
  if (internal.length) throw new IsolationError();
}

export async function listOwnedArtifacts(
  deps: { prisma: Pick<PrismaClient, "$queryRaw" | "user"> },
  actor: Actor,
  input: { botId: string; includeDiagnostics?: boolean; offset?: number },
) {
  const visibility = (await artifactDiagnostics(deps.prisma, actor, input))
    ? Prisma.empty
    : Prisma.sql`AND NOT ${internalArtifact()}`;
  const page =
    input.offset === undefined ? Prisma.empty : Prisma.sql`LIMIT 200 OFFSET ${input.offset}`;
  const rows = await deps.prisma.$queryRaw<Prisma.ArtifactGetPayload<Record<string, never>>[]>(
    Prisma.sql`
      SELECT a.* FROM "artifacts" a
      WHERE a."botId" = ${input.botId} AND a."groupId" IS NULL
        AND a."spaceId" = ${actor.spaceId} AND a."userId" = ${actor.userId} ${visibility}
      ORDER BY a."id" ASC ${page}
    `,
  );
  return rows.map(createdArtifact);
}

export async function getOwnedArtifact(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Actor,
  input: { botId: string; artifactId: string; includeDiagnostics?: boolean },
) {
  const row = await deps.prisma.artifact.findFirst({
    where: {
      id: input.artifactId,
      botId: input.botId,
      groupId: null,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  if (!row) throw new IsolationError();
  await assertArtifactVisible(deps.prisma, actor, input);
  return readArtifact(deps.artifacts, actor, row, input.botId);
}

export async function getSpaceArtifact(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Actor,
  input: {
    artifactId: string;
    groupId: string;
    contextBotId: string;
    includeDiagnostics?: boolean;
  },
) {
  const row = await deps.prisma.artifact.findFirst({
    where: {
      id: input.artifactId,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  if (!row) throw new IsolationError();
  await assertArtifactVisible(deps.prisma, actor, input);
  if (row.groupId !== input.groupId) {
    // A role receives the recruiter's original file by reference when Kruit hands off the request.
    const supplied = await deps.prisma.message.findFirst({
      where: {
        role: "user",
        botId: null,
        externalTranscriptFor: null,
        thread: {
          groupId: input.groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          activeRecruitingRoleId: { not: null },
        },
        OR: ["file", "image"].map((kind) => ({
          blocks: { array_contains: [{ kind, artifactId: input.artifactId }] },
        })),
      },
      select: { id: true },
    });
    if (!supplied) throw new IsolationError();
  }
  return readArtifact(deps.artifacts, actor, row, input.contextBotId);
}

// Trace with the row's own bot; space and user authorize the read.
export async function getSpaceArtifactById(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  actor: Actor,
  input: { artifactId: string; includeDiagnostics?: boolean },
) {
  await assertArtifactVisible(deps.prisma, actor, input);
  const { row, bytes } = await readActorArtifact(deps, actor, input);
  return {
    ...createdArtifact(row),
    contentBase64: Buffer.from(bytes).toString("base64"),
  };
}

async function readArtifact(
  artifacts: ArtifactStore,
  actor: Actor,
  row: {
    id: string;
    botId: string | null;
    groupId: string | null;
    runId: string | null;
    storageKey: string;
    name: string;
    description: string | null;
    mimeType: string;
    size: number;
    version: number;
    createdAt: Date;
  },
  contextBotId: string,
) {
  const bytes = await artifacts.get(
    row.storageKey,
    adapterContext(actor, contextBotId, `artifact-get:${row.id}`),
  );
  return {
    id: row.id,
    botId: row.botId,
    groupId: row.groupId,
    runId: row.runId,
    name: row.name,
    description: row.description,
    mimeType: row.mimeType,
    size: row.size,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    contentBase64: Buffer.from(bytes).toString("base64"),
  };
}

type ListSpaceRow = {
  id: string;
  familyId: string;
  botId: string | null;
  groupId: string | null;
  runId: string | null;
  name: string;
  description: string | null;
  mimeType: string;
  size: number;
  version: number;
  createdAt: Date;
  versionCount: bigint | number;
};

export class ArtifactListCursorError extends Error {
  constructor() {
    super("Invalid artifact cursor");
    this.name = "ArtifactListCursorError";
  }
}

type ArtifactListCursor = {
  createdAt: string;
  id: string;
  scope: string;
  // Freezes the version set for this page sequence.
  asOf: string;
};

const ARTIFACT_LIST_CURSOR_PREFIX = "v2.";

function encodeArtifactListCursor(cursor: ArtifactListCursor): string {
  return (
    ARTIFACT_LIST_CURSOR_PREFIX + Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url")
  );
}

function decodeArtifactListCursor(value: string): ArtifactListCursor {
  if (!value.startsWith(ARTIFACT_LIST_CURSOR_PREFIX)) throw new ArtifactListCursorError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(ARTIFACT_LIST_CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
  } catch {
    throw new ArtifactListCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new ArtifactListCursorError();
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.createdAt !== "string" ||
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.asOf !== "string" ||
    typeof record.scope !== "string"
  ) {
    throw new ArtifactListCursorError();
  }
  const createdAt = new Date(record.createdAt);
  const asOf = new Date(record.asOf);
  if (Number.isNaN(createdAt.getTime()) || Number.isNaN(asOf.getTime())) {
    throw new ArtifactListCursorError();
  }
  return {
    createdAt: createdAt.toISOString(),
    id: record.id,
    scope: record.scope,
    asOf: asOf.toISOString(),
  };
}

export async function listSpaceArtifacts(
  deps: { prisma: Pick<PrismaClient, "artifact" | "$queryRaw" | "user"> },
  actor: Actor,
  input: {
    botId?: string;
    /** One role's folder; null lists the files outside any role. */
    groupId?: string | null;
    cursor?: string;
    limit?: number;
    includeDiagnostics?: boolean;
  },
) {
  const take = Math.min(Math.max(input.limit ?? 30, 1), 60);
  const scopeBotId = input.botId ?? null;
  const diagnostics = await artifactDiagnostics(deps.prisma, actor, input);
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        actor.spaceId,
        actor.userId,
        scopeBotId,
        diagnostics,
        ...(input.groupId === undefined ? [] : [input.groupId]),
      ]),
    )
    .digest("hex");
  const botFilter = scopeBotId ? Prisma.sql`AND a."botId" = ${scopeBotId}` : Prisma.empty;
  const groupFilter =
    input.groupId === undefined
      ? Prisma.empty
      : input.groupId === null
        ? Prisma.sql`AND a."groupId" IS NULL`
        : Prisma.sql`AND a."groupId" = ${input.groupId}`;
  const visibility = diagnostics ? Prisma.empty : Prisma.sql`AND NOT ${internalArtifact()}`;

  let asOf = new Date();
  let cursorFilter = Prisma.empty;
  if (input.cursor) {
    // Position is stored on the cursor so a deleted row cannot replay the first page.
    const cursor = decodeArtifactListCursor(input.cursor);
    if (cursor.scope !== scope) throw new ArtifactListCursorError();
    asOf = new Date(cursor.asOf);
    cursorFilter = Prisma.sql`AND (latest."createdAt", latest.id) < (${new Date(cursor.createdAt)}, ${cursor.id})`;
  }

  const rows = await deps.prisma.$queryRaw<ListSpaceRow[]>(Prisma.sql`
    WITH scoped AS (
      SELECT a.* FROM "artifacts" a
      WHERE a."spaceId" = ${actor.spaceId} AND a."userId" = ${actor.userId} ${botFilter}
        ${groupFilter} AND a."createdAt" <= ${asOf} ${visibility}
    ),
    latest AS (
      SELECT DISTINCT ON (COALESCE("rootArtifactId", id))
        id, "botId", "groupId", "runId", name, description, "mimeType", size, version, "createdAt", "rootArtifactId"
      FROM scoped
      ORDER BY COALESCE("rootArtifactId", id), version DESC
    ),
    counts AS (
      SELECT COALESCE("rootArtifactId", id) AS "familyId", COUNT(*)::int AS "versionCount"
      FROM scoped
      GROUP BY COALESCE("rootArtifactId", id)
    )
    SELECT latest.id, COALESCE(latest."rootArtifactId", latest.id) AS "familyId",
           latest."botId", latest."groupId", latest."runId", latest.name,
           latest.description, latest."mimeType", latest.size, latest.version, latest."createdAt",
           counts."versionCount"
    FROM latest
    JOIN counts ON counts."familyId" = COALESCE(latest."rootArtifactId", latest.id)
    WHERE true ${cursorFilter}
    ORDER BY latest."createdAt" DESC, latest.id DESC
    LIMIT ${take + 1}
  `);

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  const last = page.at(-1);

  return {
    // id is the family root so the card URL stays stable across versions.
    items: page.map((row) => ({
      id: row.familyId,
      botId: row.botId,
      groupId: row.groupId,
      runId: row.runId,
      name: row.name,
      description: row.description,
      mimeType: row.mimeType,
      size: row.size,
      version: row.version,
      versionCount: Number(row.versionCount),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? encodeArtifactListCursor({
            createdAt: last.createdAt.toISOString(),
            id: last.id,
            scope,
            asOf: asOf.toISOString(),
          })
        : null,
  };
}

/**
 * The recruiter's Files folders: one per role (chat group) that holds a visible file, plus the files
 * outside any role, newest activity first. Each folder counts its file families, not versions.
 */
export async function listArtifactFolders(
  deps: { prisma: Pick<PrismaClient, "$queryRaw" | "user"> },
  actor: Actor,
  input: { includeDiagnostics?: boolean },
) {
  const diagnostics = await artifactDiagnostics(deps.prisma, actor, input);
  const visibility = diagnostics ? Prisma.empty : Prisma.sql`AND NOT ${internalArtifact()}`;
  const rows = await deps.prisma.$queryRaw<
    Array<{
      groupId: string | null;
      name: string | null;
      archived: boolean;
      fileCount: number;
      lastAt: Date;
    }>
  >(Prisma.sql`
    SELECT a."groupId", g.name, (g."archivedAt" IS NOT NULL) AS archived,
           COUNT(DISTINCT COALESCE(a."rootArtifactId", a.id))::int AS "fileCount",
           MAX(a."createdAt") AS "lastAt"
    FROM "artifacts" a
    LEFT JOIN "chat_groups" g ON g.id = a."groupId"
    WHERE a."spaceId" = ${actor.spaceId} AND a."userId" = ${actor.userId} ${visibility}
    GROUP BY a."groupId", g.name, g."archivedAt"
    ORDER BY "lastAt" DESC
  `);
  return rows.map((row) => ({
    groupId: row.groupId,
    name: row.name,
    archived: row.archived === true,
    fileCount: Number(row.fileCount),
    lastAt: row.lastAt.toISOString(),
  }));
}

export async function listArtifactVersions(
  deps: { prisma: Pick<PrismaClient, "artifact" | "$queryRaw" | "user"> },
  actor: Actor,
  input: { familyId: string; includeDiagnostics?: boolean; offset?: number },
) {
  const anchor = await deps.prisma.artifact.findFirst({
    where: { id: input.familyId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true, rootArtifactId: true },
  });
  if (!anchor) throw new IsolationError();
  await assertArtifactVisible(deps.prisma, actor, { ...input, artifactId: input.familyId });
  const rootId = anchor.rootArtifactId ?? anchor.id;
  const rows = await deps.prisma.artifact.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [{ id: rootId }, { rootArtifactId: rootId }],
    },
    orderBy: [{ version: "desc" }, { id: "asc" }],
    ...(input.offset === undefined ? {} : { take: 200, skip: input.offset }),
  });
  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  }));
}

type ArtifactMember = { id: string; storageKey: string; botId: string | null };

// Delete each blob before its row, and the root only while it has no versions.
export async function deleteArtifactFamily(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  input: { familyId: string },
) {
  const anchor = await deps.prisma.artifact.findFirst({
    where: { id: input.familyId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true, rootArtifactId: true },
  });
  if (!anchor) throw new IsolationError();
  await assertArtifactVisible(deps.prisma, actor, { artifactId: input.familyId });
  const rootId = anchor.rootArtifactId ?? anchor.id;

  for (;;) {
    const members = await deps.prisma.artifact.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        OR: [{ id: rootId }, { rootArtifactId: rootId }],
      },
      select: { id: true },
    });
    if (members.length === 0) return { ok: true as const };
    const member = members.find((row) => row.id !== rootId) ?? members[0]!;
    const root = member.id === rootId;
    const deleted = await deps.prisma.$transaction(async (tx) => {
      // A retry can repair a missing upload between the family scan and the delete.
      const [locked] = await tx.$queryRaw<ArtifactMember[]>(Prisma.sql`
        SELECT id, "storageKey", "botId" FROM artifacts
        WHERE id = ${member.id} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
        FOR UPDATE
      `);
      if (!locked) return false;
      if (
        root &&
        (await tx.artifact.findFirst({ where: { rootArtifactId: rootId }, select: { id: true } }))
      )
        return false;
      await removeArtifactBlob(deps.artifacts, actor, locked);
      await tx.artifact.delete({ where: { id: locked.id } });
      return true;
    });
    if (root && deleted) return { ok: true as const };
  }
}

async function removeArtifactBlob(
  artifacts: ArtifactStore,
  actor: Actor,
  member: ArtifactMember,
): Promise<void> {
  try {
    await artifacts.remove(
      member.storageKey,
      adapterContext(actor, member.botId ?? member.id, `artifact-delete:${member.id}`),
    );
  } catch (error) {
    if (isAlreadyRemoved(error)) return;
    throw error;
  }
}

function isAlreadyRemoved(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  const name = "name" in error ? error.name : undefined;
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "NoSuchKey" ||
    name === "NotFound" ||
    name === "NoSuchKey"
  );
}

type SendAttachmentRow = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  storageKey: string;
};

function normalizeAttachmentIds(artifactIds: string[] | undefined) {
  const ids = [...new Set(artifactIds ?? [])];
  if (ids.length > ATTACHMENT_MAX_COUNT) {
    throw new AttachmentValidationError(`At most ${ATTACHMENT_MAX_COUNT} attachments per message`);
  }
  return ids;
}

function toAttachmentResolution<T extends SendAttachmentRow>(ids: string[], rows: T[]) {
  if (rows.length !== ids.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const artifacts = ids.map((id) => byId.get(id)!);
  const blocks = artifacts.map((row) =>
    messageBlockForArtifact({
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      size: row.size,
    }),
  );
  return { blocks, artifacts };
}

export async function resolveSendAttachments(
  deps: { prisma: Pick<PrismaClient, "artifact"> },
  actor: Actor,
  botId: string,
  artifactIds: string[] | undefined,
) {
  const ids = normalizeAttachmentIds(artifactIds);
  if (!ids.length) return toAttachmentResolution(ids, [] as SendAttachmentRow[]);

  const rows = await deps.prisma.artifact.findMany({
    where: {
      id: { in: ids },
      botId,
      groupId: null,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  return toAttachmentResolution(ids, rows);
}

export async function resolveGroupSendAttachments(
  deps: { prisma: Pick<PrismaClient, "artifact"> },
  actor: Actor,
  groupId: string,
  memberBotIds: string[],
  artifactIds: string[] | undefined,
) {
  const ids = normalizeAttachmentIds(artifactIds);
  if (!ids.length) return toAttachmentResolution(ids, [] as SendAttachmentRow[]);

  const rows = await deps.prisma.artifact.findMany({
    where: {
      id: { in: ids },
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [
        { groupId },
        // Uploads from before group ownership was stored, still tied to a current member.
        { groupId: null, botId: { in: memberBotIds } },
      ],
    },
  });
  return toAttachmentResolution(ids, rows);
}

export function buildUserMessageBlocks(
  text: string | undefined,
  attachmentBlocks: ReturnType<typeof messageBlockForArtifact>[],
  correspondenceReference?: RecruitingCorrespondenceReference,
  recruitingContext?: RecruitingChatContext,
  uiLocale?: string,
  timeZone?: string,
) {
  const blocks = [];
  const caption = text?.trim() ? text : undefined;
  if (caption || correspondenceReference)
    blocks.push({
      kind: "text" as const,
      text: caption ?? "",
      ...(correspondenceReference ? { correspondenceReference } : {}),
      ...(recruitingContext ? { recruitingContext } : {}),
      ...(uiLocale ? { uiLocale } : {}),
      ...(timeZone ? { timeZone } : {}),
    });
  blocks.push(...attachmentBlocks);
  return blocks;
}

export function buildSendPrompt(
  text: string | undefined,
  artifacts: Array<{ id: string; name: string; mimeType: string; size: number }>,
  connectorNames: string[] = [],
  correspondenceReference?: RecruitingCorrespondenceReference,
  recruitingContext?: RecruitingChatContext,
) {
  const prompt = promptTextForAttachments(
    text,
    artifacts,
    correspondenceReference,
    undefined,
    recruitingContext,
  );
  const line = connectorIntentLine(connectorNames);
  if (!line) return prompt;
  return prompt ? `${prompt}\n\n${line}` : line;
}

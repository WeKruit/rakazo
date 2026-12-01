import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { Prisma, type PrismaClient } from "@rakazo/db";

export type MailFileOwner = {
  spaceId: string;
  userId: string;
  botId: string;
  groupId?: string | null;
  runId?: string;
  sourceId: string;
};
export type ReceivedFile = { id: string; name: string; mimeType: string; size: number };
export const receivedFileSelect = { id: true, name: true, mimeType: true, size: true } as const;
export function receivedPart(owner: MailFileOwner, providerMessageId: string, part: string) {
  return {
    sourceId: owner.sourceId,
    providerMessageId,
    part,
    target: owner.groupId ?? owner.botId,
  };
}
type Deps = { prisma: Pick<PrismaClient, "artifact" | "$queryRaw">; artifacts: ArtifactStore };
export async function storeReceivedMailFile(
  deps: Deps,
  owner: MailFileOwner,
  original: ReturnType<typeof receivedPart>,
  file: { name: string; mimeType: string },
  bytes: Uint8Array,
  signal: AbortSignal,
  legacyNonce?: string,
) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const { spaceId, userId, botId } = owner;
  const context = {
    spaceId,
    userId,
    botId,
    operationId: JSON.stringify(original),
    traceId: original.providerMessageId,
    signal,
  };
  const scope = {
    spaceId,
    userId,
    ...(owner.groupId ? { groupId: owner.groupId } : { groupId: null, botId }),
  };
  const provenance = { ...scope, receivedMailSource: { equals: original } };
  const already = await deps.prisma.artifact.findFirst({
    where: provenance,
    select: receivedFileSelect,
  });
  if (already) return already;
  const removed = async () => {
    const rows = await deps.prisma.$queryRaw<{ removed: boolean }[]>`
      SELECT true AS removed FROM received_file_receipts
      WHERE "spaceId"=${spaceId} AND "userId"=${userId} AND "artifactId" IS NULL
        AND "partHash"=sha256(convert_to(${JSON.stringify(original)}::jsonb::text, 'UTF8'))`;
    return rows.length > 0;
  };
  if (await removed()) return null;
  // Only independent provider bytes can verify an older file, even if a client chose its nonce.
  if (legacyNonce) {
    const legacy = await deps.prisma.artifact.findFirst({
      where: {
        ...scope,
        clientNonce: legacyNonce,
        receivedMailSource: { equals: Prisma.DbNull },
        hash,
        name: file.name,
        mimeType: file.mimeType,
        size: bytes.byteLength,
      },
      select: { id: true, storageKey: true },
    });
    const existingBytes =
      legacy && (await deps.artifacts.get(legacy.storageKey, context).catch(() => null));
    if (
      legacy &&
      existingBytes &&
      createHash("sha256").update(existingBytes).digest("hex") === hash
    ) {
      try {
        await deps.prisma.artifact.updateMany({
          where: { id: legacy.id, receivedMailSource: { equals: Prisma.DbNull } },
          data: { receivedMailSource: original },
        });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"))
          throw error;
      }
      const saved = await deps.prisma.artifact.findFirst({
        where: provenance,
        select: receivedFileSelect,
      });
      if (saved) return saved;
    }
  }

  const stored = await deps.artifacts.put({ ...file, bytes }, context);
  try {
    const row = await deps.prisma.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        groupId: owner.groupId ?? null,
        runId: owner.runId ?? null,
        ...file,
        size: bytes.byteLength,
        hash,
        storageKey: stored.id,
        receivedMailSource: original,
      },
      select: receivedFileSelect,
    });
    return { id: row.id, name: row.name, mimeType: row.mimeType, size: row.size };
  } catch (error) {
    // A lost INSERT acknowledgement can follow a commit. Its row is authoritative about which
    // object won the provenance key, even when the other worker supplied the same bytes.
    const winner = await deps.prisma.artifact.findFirst({
      where: provenance,
      select: { ...receivedFileSelect, storageKey: true },
    });
    if (winner) {
      if (winner.storageKey !== stored.id)
        await deps.artifacts.remove(stored.id, context).catch(() => undefined);
      return { id: winner.id, name: winner.name, mimeType: winner.mimeType, size: winner.size };
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ["P2002", "P2003"].includes(error.code)
    ) {
      await deps.artifacts.remove(stored.id, context).catch(() => undefined);
      if (error.code === "P2002" && (await removed())) return null;
    }
    throw error;
  }
}

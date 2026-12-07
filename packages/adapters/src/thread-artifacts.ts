import { createHash } from "node:crypto";
import path from "node:path";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BYTES,
} from "@rakazo/contracts";
import {
  inferAttachmentMimeType,
  messageBlockForArtifact,
  validateAttachmentMimeType,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { withResolvedArtifactVersion } from "@rakazo/db";

/** Copy a contiguous selection directly from the visible text. Anchors are inclusive whole
 * lines. Matching is independent of line endings; bytes between the selected lines are untouched. */
export function selectMessageText(
  blocks: string[],
  selection?: { firstLine: string; lastLine: string },
): string {
  if (!selection) {
    if (blocks.length === 1 && blocks[0]?.length) return blocks[0];
    throw new Error("Select a single visible text block or provide its firstLine and lastLine.");
  }
  const { firstLine, lastLine } = selection;
  if (!firstLine.trim() || !lastLine.trim() || /[\r\n]/.test(firstLine + lastLine))
    throw new Error("Supply two nonempty whole lines from the saved message.");
  let found: string | undefined;
  for (const block of blocks) {
    let start: number | undefined;
    let repeatedStart = false;
    for (const match of block.matchAll(/[^\r\n]+|\r\n|[\r\n]/g)) {
      if (match[0] === firstLine) {
        repeatedStart = start !== undefined;
        start = match.index;
      }
      if (start !== undefined && match[0] === lastLine) {
        if (found !== undefined || repeatedStart)
          throw new Error("The selected lines identify more than one excerpt.");
        found = block.slice(start, match.index + match[0].length);
      }
    }
  }
  if (found === undefined)
    throw new Error("The selected lines were not found in order in a visible text block.");
  return found;
}

export async function attachWorkspaceFileToThread(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
  },
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    groupId?: string;
    runId: string;
    filePath: string;
    bytes: Uint8Array;
    operationId: string;
    name?: string;
    description?: string;
  },
): Promise<{ artifactId: string; block: Extract<MessageBlock, { kind: "image" | "file" }> }> {
  const fileName = path.basename(input.filePath) || input.filePath;
  const mimeType = inferAttachmentMimeType(fileName);
  if (!mimeType) {
    throw new Error(`Unsupported attachment type for ${fileName}`);
  }
  const name = (input.name?.trim() || fileName).slice(0, ARTIFACT_NAME_MAX_LENGTH);
  validateAttachmentMimeType(mimeType);
  if (input.bytes.byteLength > ATTACHMENT_MAX_BYTES) {
    throw new Error("file exceeds the 10 MiB attachment limit");
  }

  const context = {
    operationId: input.operationId,
    traceId: input.operationId,
    spaceId: input.spaceId,
    userId: input.userId,
    botId: input.botId,
    signal: new AbortController().signal,
  };
  const stored = await deps.artifacts.put({ name, mimeType, bytes: input.bytes }, context);
  const hash = createHash("sha256").update(input.bytes).digest("hex");
  const row = await withResolvedArtifactVersion(
    deps.prisma,
    {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      groupId: input.groupId,
      name,
    },
    (tx, { rootArtifactId, version }) =>
      tx.artifact.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          groupId: input.groupId,
          runId: input.runId,
          name,
          description: input.description?.trim().slice(0, ARTIFACT_DESCRIPTION_MAX_LENGTH) || null,
          mimeType,
          size: input.bytes.byteLength,
          hash,
          storageKey: stored.id,
          rootArtifactId,
          version,
        },
      }),
  ).catch(async (error) => {
    await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  });
  return {
    artifactId: row.id,
    block: messageBlockForArtifact({
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      size: row.size,
    }),
  };
}

/** Keep a clipped tool result readable through artifact_read. Text only, already redacted. */
export async function storeToolOutputArtifact(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    groupId?: string;
    runId: string;
    toolName: string;
    executionId: string;
    text: string;
  },
): Promise<{ artifactId: string; length: number } | undefined> {
  const bytes = new TextEncoder().encode(input.text);
  if (bytes.byteLength > ATTACHMENT_MAX_BYTES) return undefined;
  // Execution ids are long structured strings; a short digest keeps the file name readable.
  const digest = createHash("sha256").update(input.executionId).digest("hex").slice(0, 12);
  const name = `${input.toolName}-${digest}.txt`.slice(0, ARTIFACT_NAME_MAX_LENGTH);
  const context = {
    operationId: `tool-output:${input.executionId}`,
    traceId: `tool-output:${input.executionId}`,
    spaceId: input.spaceId,
    userId: input.userId,
    botId: input.botId,
    signal: new AbortController().signal,
  };
  const stored = await deps.artifacts.put({ name, mimeType: "text/plain", bytes }, context);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const row = await withResolvedArtifactVersion(
    deps.prisma,
    {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      groupId: input.groupId,
      name,
    },
    (tx, { rootArtifactId, version }) =>
      tx.artifact.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId,
          groupId: input.groupId,
          runId: input.runId,
          name,
          description: `Complete ${input.toolName} output`,
          internal: true,
          mimeType: "text/plain",
          size: bytes.byteLength,
          hash,
          storageKey: stored.id,
          rootArtifactId,
          version,
        },
      }),
  ).catch(async (error) => {
    await deps.artifacts.remove(stored.id, context).catch(() => undefined);
    throw error;
  });
  return { artifactId: row.id, length: Array.from(input.text).length };
}

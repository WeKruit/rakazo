import { createHash } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ArtifactReadInputSchema, isAttachmentImageMimeType } from "@rakazo/contracts";
import { parseCsv, readRecruitingJsonString } from "@rakazo/core";
import {
  extractArchive,
  extractDocumentText,
  isExtractedDocumentMimeType,
  isZipMimeType,
} from "@rakazo/core/node/document-text";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";

/** The Claude API's limit for one image (vision docs, "Image size limits"). */
const MODEL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** A role retains access to exact versions supplied in its recruiter conversation across runs. */
export function roleArtifactAccess(
  prisma: Pick<PrismaClient, "message" | "run">,
  actor: Pick<Actor, "spaceId" | "userId">,
  thread: { id: string; groupId: string | null },
) {
  return async (
    file: { groupId: string | null; runId: string | null },
    artifactId: string,
  ) => {
    if (file.groupId && file.groupId === thread.groupId) return true;
    if (
      file.runId &&
      (await prisma.run.count({
        where: {
          id: file.runId,
          threadId: thread.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      }))
    )
      return true;
    return Boolean(
      await prisma.message.findFirst({
        where: {
          threadId: thread.id,
          role: "user",
          botId: null,
          externalTranscriptFor: null,
          OR: [
            { blocks: { array_contains: [{ kind: "file", artifactId }] } },
            { blocks: { array_contains: [{ kind: "image", artifactId }] } },
          ],
        },
        select: { id: true },
      }),
    );
  };
}

/** Actor authorization must precede all storage access, including existence checks. */
export async function readActorArtifact(
  deps: { prisma: Pick<PrismaClient, "artifact">; artifacts: ArtifactStore },
  actor: Pick<Actor, "spaceId" | "userId">,
  input: {
    artifactId: string;
    authorize?: (row: {
      groupId: string | null;
      runId: string | null;
    }) => Promise<boolean>;
  },
) {
  const row = await deps.prisma.artifact.findFirst({
    where: {
      id: input.artifactId,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  if (!row || (input.authorize && !(await input.authorize(row))))
    throw new IsolationError();
  const bytes = await deps.artifacts.get(row.storageKey, {
    operationId: `artifact-get:${row.id}`,
    traceId: `artifact-get:${row.id}`,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: row.botId ?? row.groupId ?? row.id,
    signal: new AbortController().signal,
  });
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== row.size || hash !== row.hash)
    throw new Error("Saved artifact integrity check failed.");
  return { row, bytes };
}

export async function artifactReadFromTool(
  deps: { prisma: Pick<PrismaClient, "artifact">; artifacts: ArtifactStore },
  actor: Pick<Actor, "spaceId" | "userId">,
  raw: unknown,
  authorize?: (
    row: { groupId: string | null; runId: string | null },
    artifactId: string,
  ) => Promise<boolean>,
  extent: "page" | "complete" = "page",
) {
  const parsed = ArtifactReadInputSchema.safeParse(raw);
  if (!parsed.success) return { error: "Invalid artifact_read arguments." };
  const { artifactId, jsonPath, offset, limit, csv } = parsed.data;
  let saved: Awaited<ReturnType<typeof readActorArtifact>>;
  try {
    saved = await readActorArtifact(deps, actor, {
      artifactId,
      ...(authorize ? { authorize: (row) => authorize(row, artifactId) } : {}),
    });
  } catch (error) {
    if (error instanceof IsolationError)
      return { error: "Artifact is unavailable." };
    // Storage errors may contain paths, credentials or provider internals.
    return { error: "Saved artifact could not be read or verified." };
  }
  const { row, bytes } = saved;
  const metadata = {
    id: row.id,
    botId: row.botId,
    groupId: row.groupId,
    runId: row.runId,
    name: row.name,
    description: row.description,
    mimeType: row.mimeType,
    size: row.size,
    hash: row.hash,
    version: row.version,
    rootArtifactId: row.rootArtifactId,
    createdAt: row.createdAt.toISOString(),
  };
  const mime = row.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  // An image is read as the image, as Claude Code's Read tool returns an image file.
  if (isAttachmentImageMimeType(mime)) {
    if (bytes.byteLength > MODEL_IMAGE_MAX_BYTES)
      return { artifact: metadata, error: "This image is larger than the model can view (5 MB)." };
    return {
      kind: "agent_tool_result" as const,
      content: [
        { type: "text" as const, text: JSON.stringify({ artifact: metadata }) },
        { type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType: mime },
      ],
      details: { artifact: metadata, sourceMaterial: { artifact: { artifactId: row.id, sha256: row.hash } } },
    };
  }
  if (!(
    mime.startsWith("text/") ||
    ["application/json", "application/xml", "application/javascript"].includes(
      mime,
    ) ||
    isExtractedDocumentMimeType(mime)
  ))
    return {
      artifact: metadata,
      error: "This artifact format does not support text reading.",
    };
  if (csv && mime !== "text/csv")
    return { artifact: metadata, error: "csv requires a text/csv artifact." };
  // A JSON path on a file that is not JSON reads its text instead of costing a failed call.
  const path = mime === "application/json" ? jsonPath : undefined;
  let text: string;
  let archiveMembers:
    Awaited<ReturnType<typeof extractArchive>>["members"] | undefined;
  if (path !== undefined) {
    try {
      text = readRecruitingJsonString(bytes, path);
    } catch {
      return {
        artifact: metadata,
        error: "Artifact path does not select a valid JSON string.",
      };
    }
  } else if (isExtractedDocumentMimeType(mime)) {
    try {
      if (isZipMimeType(mime)) {
        const archive = await extractArchive(bytes);
        text = archive.text;
        if (offset === 0) archiveMembers = archive.members;
      } else {
        text = await extractDocumentText(bytes, mime);
      }
    } catch {
      return {
        artifact: metadata,
        error: "Document text could not be read or verified.",
      };
    }
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } catch {
      return {
        artifact: metadata,
        error: "This artifact is not valid UTF-8 text.",
      };
    }
  }
  const sourceMaterial = { artifact: { artifactId: row.id, sha256: row.hash } };
  if (csv) {
    const parsed = parseCsv(text);
    return {
      artifact: metadata,
      csv: parsed,
      ...(parsed.header.length ? { sourceMaterial } : {}),
    };
  }
  // Code-point offsets never split surrogate pairs; concatenated pages preserve exact text.
  const points = Array.from(text);
  if (offset > points.length)
    return { error: "Artifact offset is past the end of the text." };
  const end =
    extent === "complete"
      ? points.length
      : Math.min(offset + limit, points.length);
  return {
    artifact: metadata,
    ...(end > offset ? { sourceMaterial } : {}),
    ...(path === undefined ? {} : { jsonPath: path }),
    ...(archiveMembers ? { archiveMembers } : {}),
    text: points.slice(offset, end).join(""),
    offset,
    endOffset: end,
    totalLength: points.length,
    offsetUnit: "unicode_code_point",
    nextOffset: end < points.length ? end : null,
    hasMore: end < points.length,
  };
}

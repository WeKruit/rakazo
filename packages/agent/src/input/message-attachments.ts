import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { isAttachmentImageMimeType } from "@rakazo/contracts";
import {
  extractDocumentText,
  isExtractedDocumentMimeType,
  isZipMimeType,
} from "@rakazo/core/node/document-text";
import type { PrismaClient } from "@rakazo/db";
import { readActorArtifact } from "@rakazo/adapters/modules/artifact-read";

/**
 * The content blocks of a user message the Agent SDK takes in streaming input mode: text, images
 * and documents (https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode, "Image
 * uploads"; Claude API vision and PDF support pages for the block shapes and limits).
 */
export type AttachmentContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string };
    }
  | {
      type: "document";
      title: string;
      source:
        | { type: "base64"; media_type: "application/pdf"; data: string }
        | { type: "text"; media_type: "text/plain"; data: string };
    };

/** Claude API: one image up to 5 MB; a PDF within the 32 MB request. */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const PDF_MAX_BYTES = 24 * 1024 * 1024;

function isTextMime(mime: string) {
  return (
    mime.startsWith("text/") ||
    ["application/json", "application/xml", "application/javascript"].includes(mime)
  );
}

/**
 * Everything the person attached to the message this input carries, as the model's own content:
 * an image as the image, a PDF as the document, any other readable file as its text. What cannot
 * be passed is stated as a fact with the file's name and saved id; nothing is dropped silently.
 */
export async function messageAttachmentContent(
  deps: { prisma: Pick<PrismaClient, "message" | "artifact">; artifacts?: ArtifactStore },
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { threadId: string; messageId: string | null | undefined },
): Promise<AttachmentContentBlock[]> {
  if (!input.messageId) return [];
  const message = await deps.prisma.message.findFirst({
    where: {
      id: input.messageId,
      threadId: input.threadId,
      thread: { spaceId: actor.spaceId, userId: actor.userId },
    },
    select: { blocks: true },
  });
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  const files = blocks.flatMap((block) =>
    block &&
    typeof block === "object" &&
    !Array.isArray(block) &&
    (block.kind === "image" || block.kind === "file") &&
    typeof block.artifactId === "string"
      ? [{ artifactId: block.artifactId, name: typeof block.name === "string" ? block.name : "file" }]
      : [],
  );
  const out: AttachmentContentBlock[] = [];
  for (const file of files) {
    const fact = (what: string) =>
      out.push({ type: "text", text: `Attached file "${file.name}" (artifact ${file.artifactId}): ${what}` });
    if (!deps.artifacts) {
      fact("file storage is unavailable to this run, so its content is not included.");
      continue;
    }
    let saved: Awaited<ReturnType<typeof readActorArtifact>>;
    try {
      saved = await readActorArtifact({ prisma: deps.prisma, artifacts: deps.artifacts }, actor, {
        artifactId: file.artifactId,
      });
    } catch {
      fact("the saved file could not be read, so its content is not included.");
      continue;
    }
    const { row, bytes } = saved;
    const mime = row.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const base64 = () => Buffer.from(bytes).toString("base64");
    if (isAttachmentImageMimeType(mime)) {
      if (bytes.byteLength > IMAGE_MAX_BYTES) fact("the image is larger than the model can view (5 MB).");
      else
        out.push({
          type: "image",
          source: { type: "base64", media_type: mime as "image/png", data: base64() },
        });
      continue;
    }
    if (mime === "application/pdf" && bytes.byteLength <= PDF_MAX_BYTES) {
      out.push({ type: "document", title: row.name, source: { type: "base64", media_type: "application/pdf", data: base64() } });
      continue;
    }
    if (isTextMime(mime) || isExtractedDocumentMimeType(mime)) {
      try {
        const text =
          isTextMime(mime) ? new TextDecoder().decode(bytes) : await extractDocumentText(bytes, mime);
        out.push({
          type: "document",
          title: isZipMimeType(mime) ? `${row.name} (archive contents)` : row.name,
          source: { type: "text", media_type: "text/plain", data: text || "(no text in this file)" },
        });
      } catch {
        fact("its text could not be extracted; read it with artifact_read.");
      }
      continue;
    }
    fact(`its format (${mime}) cannot be passed as content; read it with artifact_read.`);
  }
  return out;
}

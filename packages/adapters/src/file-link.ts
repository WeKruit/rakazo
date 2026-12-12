/**
 * A file from the role sent to a person as a link (maintainer 12-11: our email cannot attach
 * files, so it carries our own expiring link). The link is a signed, stateless capability URL on
 * the product domain, the same shape as S3/GCS signed URLs and the screen proxy's sealed path:
 * it names one saved file version and an expiry, and the server serves those exact bytes until
 * then. Deleting the file version ends every link to it. Nothing is stored for a link.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import type { AttachmentMimeType } from "@rakazo/contracts";
import { IsolationError, type PrismaClient } from "@rakazo/db";
import { readActorArtifact, roleArtifactAccess } from "./artifact-read.js";
import { bytesMatch, SAVED_TYPES, safeName } from "./email-attachments.js";

export const FILE_LINK_PATH = "/api/files/";
export const FILE_LINK_TTL_MS = 30 * 24 * 60 * 60_000;
export const FILE_LINK_FIELD = "attachmentArtifactId";

export interface FileLinks {
  /** From the deployment's encryption key (fileLinkKey). */
  key: Buffer;
  /** The product's public origin the link is opened on. */
  origin: string;
}

interface Payload {
  /** Artifact (file version) id. */
  a: string;
  /** Space the file belongs to. */
  s: string;
  /** The version's SHA-256, so a replaced file never serves under an old link. */
  h: string;
  /** Expiry, ms since epoch. */
  e: number;
}

/** A key used only for file links, derived from the deployment's encryption key (RFC 5869). */
export function fileLinkKey(encryptionKey: string): Buffer {
  return Buffer.from(hkdfSync("sha256", encryptionKey, "", "rakazo-file-link-v1", 32));
}

const sign = (key: Buffer, body: string) =>
  createHmac("sha256", key).update(body).digest("base64url");

export function mintFileLink(
  file: { id: string; spaceId: string; hash: string },
  links: FileLinks,
  now = Date.now(),
) {
  const payload: Payload = { a: file.id, s: file.spaceId, h: file.hash, e: now + FILE_LINK_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return {
    url: new URL(`${FILE_LINK_PATH}${body}.${sign(links.key, body)}`, links.origin).href,
    expiresAt: new Date(payload.e).toISOString(),
  };
}

/** The file a link names while it is valid; undefined for anything else. */
export function openFileLink(token: string, key: Buffer, now = Date.now()) {
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return undefined;
  const expected = Buffer.from(sign(key, body));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  let payload: Partial<Payload>;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (
    typeof payload.a !== "string" ||
    typeof payload.s !== "string" ||
    typeof payload.h !== "string" ||
    typeof payload.e !== "number" ||
    payload.e <= now
  )
    return undefined;
  return { artifactId: payload.a, spaceId: payload.s, hash: payload.h };
}

/** The reply tools' parameter: one saved file in this role, sent as a link in the email. */
export function withFileLink(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    ...schema,
    properties: {
      ...((schema.properties ?? {}) as Record<string, unknown>),
      [FILE_LINK_FIELD]: {
        type: "string",
        description:
          "Id of one saved file version in this role (a JD, PDF or document) to send with this email. The email cannot attach files: a link to the file, valid for 30 days, is added at the end of the body, and the recruiter sees it on the card.",
      },
    },
  };
}

/** The conversation's file, its bytes checked, and the link line the email carries. */
export async function linkRoleFile(
  deps: { prisma: PrismaClient; artifacts?: ArtifactStore; links?: FileLinks },
  context: AdapterContext,
  threadId: string,
  id: string,
) {
  if (!deps.artifacts || !deps.links)
    throw new Error("Not sent: files cannot be linked in this deployment. Nothing was sent.");
  // A file this conversation holds: its own upload, a run's output, or its group's file.
  const thread = await deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: context.spaceId, userId: context.userId },
    select: { id: true, groupId: true },
  });
  if (!thread) throw new IsolationError();
  const { row, bytes } = await readActorArtifact(
    { prisma: deps.prisma, artifacts: deps.artifacts },
    context,
    {
      artifactId: id,
      authorize: (file) => roleArtifactAccess(deps.prisma, context, thread)(file, id),
    },
  );
  const mimeType = row.mimeType.split(";", 1)[0]!.trim().toLowerCase() as AttachmentMimeType;
  const name = safeName(row.name);
  if (!name || name !== row.name || !SAVED_TYPES.has(mimeType) || !bytesMatch(mimeType, bytes))
    throw new Error(
      "Not sent: this file cannot be sent as a link (choose a saved PDF, Word, text or image file from this role). Nothing was sent.",
    );
  const link = mintFileLink(row, deps.links);
  return {
    line: `${name}: ${link.url}`,
    shown: {
      artifactId: row.id,
      name,
      version: row.version,
      hash: row.hash,
      size: row.size,
      expiresAt: link.expiresAt,
    },
  };
}
export type LinkedFile = Awaited<ReturnType<typeof linkRoleFile>>["shown"];

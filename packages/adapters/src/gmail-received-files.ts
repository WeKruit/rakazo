import type { ArtifactStore } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { inferAttachmentMimeType } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import addressparser from "nodemailer/lib/addressparser";
import { readBoundedText } from "./connector-http.js";
import { bytesMatch, SAVED_TYPES, safeName } from "./email-attachments.js";
import {
  type MailFileOwner,
  type ReceivedFile,
  receivedPart,
  storeReceivedMailFile,
} from "./received-mail-file.js";
export const GMAIL_RECEIVED_FILES = "native_gmail_received_files";
type Part = {
  partId?: string;
  mimeType?: string;
  filename?: string;
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: Part[];
};
export async function gmailReceivedFiles(
  read: (path: string) => Promise<Response>,
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  owner: MailFileOwner,
  original: { message: string; thread: string; sender: string },
  signal: AbortSignal,
  reauthorize: () => Promise<void>,
) {
  const json = async (path: string) => {
    const response = await read(path);
    if (!response.ok)
      throw Error(`Gmail could not read the original file (HTTP ${response.status}).`);
    const result = await readBoundedText(
      response,
      Math.ceil((ATTACHMENT_MAX_BYTES * 4) / 3) + 1_000_000,
    );
    if (result.truncated) throw Error("The Gmail response exceeds the file limit.");
    return JSON.parse(result.text);
  };
  const messagePath = "messages/" + encodeURIComponent(original.message);
  const message = await json(messagePath + "?format=full");
  if (
    message.id !== original.message ||
    message.threadId !== original.thread ||
    !Array.isArray(message.labelIds) ||
    message.labelIds.some((l: unknown) => l === "SENT" || l === "DRAFT")
  )
    throw Error("Gmail returned a different original.");
  const from = message.payload?.headers?.find(
    (header: { name?: string }) => header.name?.toLowerCase() === "from",
  )?.value;
  if (
    typeof from !== "string" ||
    addressparser(from)[0]?.address?.toLowerCase() !==
      addressparser(original.sender)[0]?.address?.toLowerCase()
  )
    throw Error("Gmail returned different sender information.");
  const files: ReceivedFile[] = [];
  const parts: Part[] = [message.payload ?? {}];
  while (parts.length) {
    const part = parts.pop()!;
    parts.push(...(part.parts ?? []).slice().reverse());
    const name = typeof part.filename === "string" ? safeName(part.filename) : null;
    const mime = name ? inferAttachmentMimeType(name, part.mimeType) : null;
    if (
      !name ||
      !mime ||
      !SAVED_TYPES.has(mime) ||
      typeof part.partId !== "string" ||
      !part.body?.size ||
      part.body.size > ATTACHMENT_MAX_BYTES
    )
      continue;
    const payload = part.body.attachmentId
      ? await json(messagePath + "/attachments/" + encodeURIComponent(part.body.attachmentId))
      : part.body;
    if (
      payload.size !== part.body.size ||
      typeof payload.data !== "string" ||
      !/^[a-zA-Z0-9_-]+={0,2}$/.test(payload.data)
    )
      continue;
    const bytes = Buffer.from(payload.data, "base64url");
    if (
      bytes.toString("base64url") !== payload.data.replace(/=+$/, "") ||
      bytes.length !== part.body.size ||
      !bytesMatch(mime, bytes)
    )
      continue;
    await reauthorize();
    files.push(
      await storeReceivedMailFile(
        deps,
        owner,
        receivedPart(owner, original.message, part.partId),
        { name, mimeType: mime },
        bytes,
        signal,
      ),
    );
  }
  return files;
}

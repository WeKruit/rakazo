import type { AdapterContext, ArtifactStore, ConnectorCall } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, inferAttachmentMimeType } from "@rakazo/core";
import { IsolationError, type McpServer, type PrismaClient } from "@rakazo/db";
import addressparser from "nodemailer/lib/addressparser";
import { z } from "zod";
import { materialMail } from "./candidate-mail-materials.js";
import { readBoundedText } from "./connector-http.js";
import { bytesMatch, SAVED_TYPES, safeName } from "./email-attachments.js";
import { gmailRoleScope, requireGmailMailId } from "./gmail-role-mail.js";
import {
  type MailFileOwner,
  type ReceivedFile,
  receivedPart,
  storeReceivedMailFile,
} from "./received-mail-file.js";
import { createSafeRemoteFetch, type RemoteTransportDependencies } from "./remote-mcp.js";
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
    const file = await storeReceivedMailFile(
      deps,
      owner,
      receivedPart(owner, original.message, part.partId),
      { name, mimeType: mime },
      bytes,
      signal,
    );
    if (file) files.push(file);
  }
  return files;
}

export async function readRoleGmailFiles(
  args: ConnectorCall["args"],
  context: AdapterContext,
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    network?: RemoteTransportDependencies;
    authorize: () => Promise<McpServer>;
    mailbox: (server: McpServer) => Promise<string>;
    accessToken: (server: McpServer) => Promise<string | undefined>;
  },
) {
  const server = await deps.authorize();
  const scope = await gmailRoleScope(deps.prisma, context, server.id);
  if (!scope || server.endpoint !== GMAIL_MCP_ENDPOINT || !context.botId || !deps.artifacts)
    throw new IsolationError();
  const mailbox = await deps.mailbox(server);
  const messageId = z.string().min(1).parse(args.messageId);
  const reauthorize = async () => {
    await deps.authorize();
    await requireGmailMailId(deps.prisma, { ...scope, mailbox }, "providerMessageId", messageId);
  };
  await reauthorize();
  const { mail } = await materialMail(
    deps.prisma,
    { ...scope, email: "", isDeploymentOwner: false },
    scope.roleId,
    { sourceId: server.id, providerMessageId: messageId },
  );
  if (
    mail.eaccount?.toLowerCase() !== mailbox ||
    mail.providerThreadId !== args.threadId ||
    !mail.sender
  )
    throw new IsolationError();
  const role = await deps.prisma.recruitingRole.findFirstOrThrow({
    where: { id: scope.roleId, spaceId: context.spaceId, userId: context.userId },
    select: { sourceThread: { select: { groupId: true } } },
  });
  const token = await deps.accessToken(server);
  if (!token) throw Error("Gmail is not connected.");
  const safe = createSafeRemoteFetch(deps.network?.fetch, deps.network?.resolveHostname);
  try {
    return await gmailReceivedFiles(
      (path) =>
        safe(new URL("https://gmail.googleapis.com/gmail/v1/users/me/" + path), {
          headers: { authorization: "Bearer " + token },
          redirect: "error",
          signal: context.signal,
        }),
      { prisma: deps.prisma, artifacts: deps.artifacts },
      { ...scope, botId: context.botId, groupId: role.sourceThread.groupId, runId: context.runId },
      { message: messageId, thread: z.string().min(1).parse(args.threadId), sender: mail.sender },
      context.signal,
      reauthorize,
    );
  } finally {
    await safe.close();
  }
}

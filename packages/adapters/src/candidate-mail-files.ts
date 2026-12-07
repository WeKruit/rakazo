import { randomUUID } from "node:crypto";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT, userConnectionAt } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { IsolationError } from "@rakazo/db";
import type { RecruitingToolDeps, RecruitingTurn } from "./agent-session/tools/recruiting/turn.js";
import { materialMail } from "./candidate-mail-materials.js";
import { saveEmailAttachments } from "./email-attachments.js";
import { GMAIL_RECEIVED_FILES } from "./gmail-received-files.js";
import { readInstantlyEmail, sameInstantlyAddresses } from "./instantly-reply.js";

export async function readMailFiles(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  original: { sourceId: string; providerMessageId: string },
) {
  const roleId = turn.thread.activeRecruitingRoleId;
  if (!roleId || !deps.connector || !deps.artifacts)
    throw new IsolationError("Read the original files in their role conversation.");
  const { mail } = await materialMail(deps.prisma, turn.actor, roleId, original);
  const server = await deps.prisma.mcpServer.findFirstOrThrow({
    where: {
      id: original.sourceId,
      spaceId: turn.actor.spaceId,
      userId: turn.actor.userId,
      enabled: true,
      transport: "streamable_http",
      endpoint: {
        in: [...(userConnectionAt(GMAIL_MCP_ENDPOINT) ? [GMAIL_MCP_ENDPOINT] : []), INSTANTLY_MCP_ENDPOINT],
      },
    },
    select: { revision: true, endpoint: true },
  });
  const gmail = server.endpoint === GMAIL_MCP_ENDPOINT;
  const tool = gmail ? GMAIL_RECEIVED_FILES : "native_instantly_get_email";
  for await (const event of deps.connector.execute(
    {
      tool,
      route: {
        connectorId: "mcp",
        resourceId: original.sourceId,
        resourceRevision: server.revision,
        toolName: tool,
      },
      args: gmail
        ? { messageId: original.providerMessageId, threadId: mail.providerThreadId }
        : { id: original.providerMessageId },
      executionId: randomUUID(),
    },
    turn.context,
  )) {
    if (event.type === "error")
      throw Error("The mail provider could not return these original files.");
    if (event.type !== "result") continue;
    if (gmail) {
      const data = event.data as { files?: { id: string }[] };
      if (!Array.isArray(data.files)) throw Error("Gmail did not return saved files.");
      return { files: data.files };
    }
    const body = mcpObject(event.data);
    const received = readInstantlyEmail(body?.result ?? body);
    if (
      !received ||
      received.id !== original.providerMessageId ||
      received.ue_type !== 2 ||
      received.thread_id !== mail.providerThreadId ||
      received.eaccount?.toLowerCase() !== mail.eaccount?.toLowerCase() ||
      !sameInstantlyAddresses(received.from_address_email, mail.sender)
    )
      throw new IsolationError("The provider returned a different original.");
    await materialMail(deps.prisma, turn.actor, roleId, original);
    return {
      files: await saveEmailAttachments(
        { prisma: deps.prisma, artifacts: deps.artifacts },
        {
          spaceId: turn.actor.spaceId,
          userId: turn.actor.userId,
          botId: turn.run.botId,
          groupId: turn.thread.groupId,
          runId: turn.run.id,
          sourceId: original.sourceId,
        },
        received,
        { download: true, signal: turn.context.signal },
      ),
    };
  }
  throw Error("No original file receipt was returned.");
}

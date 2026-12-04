import { type AskConnection } from "@rakazo/contracts";
import type { Prisma } from "./client.js";

type Db = Pick<Prisma.TransactionClient, "mcpServer" | "botMcpServer" | "message">;

/** The user's MCP server for a connect card, and whether this bot can already use it. */
export async function loadConnectServer(
  db: Db,
  scope: { spaceId: string; userId: string; botId: string },
  serverId: string,
) {
  const server = await db.mcpServer.findFirst({
    where: { id: serverId, spaceId: scope.spaceId, userId: scope.userId, enabled: true },
    select: { id: true, name: true, slug: true, secretId: true, transport: true, endpoint: true },
  });
  if (!server) return null;
  const assignment = await db.botMcpServer.findFirst({
    where: {
      botId: scope.botId,
      serverId: server.id,
      spaceId: scope.spaceId,
      userId: scope.userId,
    },
    select: { id: true },
  });
  // ponytail: a stored credential counts as connected; an expired OAuth token surfaces on the next call.
  const credential = Boolean(server.secretId) || server.transport === "stdio";
  const assigned = Boolean(assignment);
  return {
    id: server.id,
    name: server.name,
    slug: server.slug,
    endpoint: server.endpoint,
    transport: server.transport,
    credential,
    assigned,
    connected: credential && assigned,
  };
}

/** The same connection card stays actionable after its SDK turn has ended. */
export async function findAccountConnectAsk(
  db: Pick<Prisma.TransactionClient, "message">,
  input: { spaceId: string; userId: string; serverId: string },
) {
  const card = { kind: "ask", connection: { serverId: input.serverId } };
  return db.message.findFirst({
    where: {
      thread: {
        spaceId: input.spaceId,
        userId: input.userId,
        OR: [{ groupId: null }, { group: { archivedAt: null } }],
      },
      role: "bot",
      runId: { not: null },
      blocks: { array_contains: [card] },
      NOT: { blocks: { array_contains: [{ ...card, status: "answered", answer: "connected" }] } },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, threadId: true },
  });
}

export function connectAskBlock(connection: AskConnection) {
  return {
    kind: "ask" as const,
    text: `Connect ${connection.name}`,
    status: "pending" as const,
    connection,
  };
}

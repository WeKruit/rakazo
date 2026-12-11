import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

export async function accountMcpServers(prisma: PrismaClient, actor: Actor) {
  return await prisma.mcpServer.findMany({
    where: { userId: actor.userId, spaceId: actor.spaceId },
    select: {
      id: true,
      name: true,
      endpoint: true,
      transport: true,
      secretId: true,
      enabled: true,
      revision: true,
      assignments: {
        where: { userId: actor.userId, spaceId: actor.spaceId },
        select: { botId: true, allowAllTools: true, allowedTools: true },
      },
    },
  });
}

/**
 * The account's services and their sign-in state, read once for every role of one account read
 * (Home, the account pages) instead of once per role. Scoped to one request: a later request
 * reads them again, so a changed connection shows on the next read.
 */
export type AccountCorrespondenceReads = {
  servers?: ReturnType<typeof accountMcpServers>;
  signIn: Map<string, Promise<"none" | "connected" | "reconnect">>;
};

export function accountCorrespondenceReads(): AccountCorrespondenceReads {
  return { signIn: new Map() };
}

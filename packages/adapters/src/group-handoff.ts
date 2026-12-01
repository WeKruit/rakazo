import { neutralToolOperation, renderGroupMembersContext } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { unconnectedOutreachMail } from "./mcp-connector.js";

export async function loadGroupContext(
  prisma: PrismaClient,
  groupId: string,
  self: { id: string; name: string },
): Promise<string | undefined> {
  const group = await prisma.chatGroup.findUnique({
    where: { id: groupId },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: {
          bot: {
            select: {
              id: true,
              name: true,
              spawnKey: true,
              title: true,
              description: true,
              mcpServers: {
                where: { server: { enabled: true } },
                select: {
                  allowAllTools: true,
                  allowedTools: true,
                  server: {
                    select: {
                      name: true,
                      description: true,
                      endpoint: true,
                      transport: true,
                      secretId: true,
                    },
                  },
                },
                orderBy: { createdAt: "asc" },
              },
            },
          },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group) return undefined;
  return renderGroupMembersContext(
    group.name,
    group.members.map(({ bot: { mcpServers, spawnKey: _spawnKey, ...bot } }) => ({
      ...bot,
      // Read from the bot's real service assignments, so the roster never drifts from them.
      capabilities: mcpServers.flatMap(({ server, allowAllTools, allowedTools }) => {
        if (
          unconnectedOutreachMail(server) ||
          (!allowAllTools && Array.isArray(allowedTools) && !allowedTools.length)
        )
          return [];
        const tools =
          !allowAllTools && Array.isArray(allowedTools)
            ? allowedTools
                .filter((tool): tool is string => typeof tool === "string")
                .map(neutralToolOperation)
            : [];
        const about = server.description
          .trim()
          .split(/(?<=\.)\s/)[0]
          ?.slice(0, 120);
        return `${server.name}${about ? ` (${about})` : ""}${tools.length ? `: ${tools.join(", ")}` : ""}`;
      }),
    })),
    self,
  );
}

import type { MessageBlock } from "@rakazo/contracts";
import { neutralToolOperation, renderGroupMembersContext } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

/** A delegator's turn that reads a teammate's finished stage may end silently. */
export function isQuietStageReport(
  trigger: string,
  blocks: readonly MessageBlock[] | undefined,
  botId: string,
): boolean {
  return (
    trigger === "follow_up" &&
    Boolean(
      blocks?.some(
        (block) =>
          block.kind === "handoff" && block.toBotId === botId && block.report === "completed",
      ),
    )
  );
}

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
                  server: { select: { name: true, description: true } },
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
      capabilities: mcpServers.map(({ server, allowAllTools, allowedTools }) => {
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

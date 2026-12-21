import {
  builtinAgentSkillCatalog,
  createPersonalSkillsService,
  mapAgentSkill,
  skillsForAgent,
} from "@rakazo/adapters";
import type { Actor, AgentSkill, AgentSkillCatalogEntry } from "@rakazo/contracts";
import {
  missingSkillRequirement,
  recruitingAgentScope,
  skillRequirements,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { readSkillConversation } from "@rakazo/domain/accounts";

export function createAgentSkillsService(prisma: PrismaClient) {
  /**
   * Mark skills whose declared connections or secrets this account does not have. Tools depend on
   * the bot and run, so the run's own catalog checks those.
   */
  async function catalog(actor: Actor, skills: AgentSkill[]): Promise<AgentSkillCatalogEntry[]> {
    const needs = skills.map((skill) => skillRequirements(skill.content));
    const checked = needs.some((need) => need.mcp.length > 0 || need.secrets.length > 0);
    const [servers, secrets] = checked
      ? await Promise.all([
          prisma.mcpServer.findMany({
            where: { spaceId: actor.spaceId, userId: actor.userId, enabled: true },
            select: { slug: true },
          }),
          prisma.agentSecret.findMany({
            where: { spaceId: actor.spaceId },
            select: { name: true },
          }),
        ])
      : [[], []];
    const available = {
      mcp: new Set(servers.map((row) => row.slug.toLowerCase())),
      secrets: new Set(secrets.map((row) => row.name.toLowerCase())),
    };
    return skills.map(({ content: _content, ...entry }, index) => {
      const unavailable = checked ? missingSkillRequirement(needs[index]!, available) : undefined;
      return unavailable ? { ...entry, unavailable } : entry;
    });
  }

  return {
    ...createPersonalSkillsService(prisma),
    async list(
      actor: Actor,
      offset?: number,
      threadId?: string,
    ): Promise<AgentSkillCatalogEntry[]> {
      const conversation = threadId
        ? await readSkillConversation(prisma, actor, threadId)
        : undefined;
      if (conversation?.accountWide) return [];
      const scope =
        conversation &&
        recruitingAgentScope(
          conversation.bot ?? (conversation.roleId ? { name: "Main" } : {}),
          conversation.groupId,
          { deploymentOwner: actor.isDeploymentOwner },
        );
      const builtins = skillsForAgent(builtinAgentSkillCatalog(), scope);
      const where: Prisma.AgentSkillWhereInput = {
        ...(conversation?.publication ?? { spaceId: actor.spaceId, userId: actor.userId }),
        ...(scope ? { source: "user" } : {}),
      };
      if (offset !== undefined) {
        const prefix = builtins.slice(offset, offset + 200);
        const remaining = 200 - prefix.length;
        const rows = remaining
          ? await prisma.agentSkill.findMany({
              where,
              orderBy: [{ name: "asc" }, { id: "asc" }],
              take: remaining,
              skip: Math.max(0, offset - builtins.length),
            })
          : [];
        return catalog(actor, [...prefix, ...rows.map(mapAgentSkill)]);
      }
      const rows = await prisma.agentSkill.findMany({
        where,
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      return catalog(actor, [...builtins, ...rows.map(mapAgentSkill)]);
    },

    async listWithContent(actor: Actor): Promise<AgentSkill[]> {
      const rows = await prisma.agentSkill.findMany({
        where: { spaceId: actor.spaceId, userId: actor.userId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      return [...builtinAgentSkillCatalog(), ...rows.map(mapAgentSkill)];
    },
  };
}

export type AgentSkillsService = ReturnType<typeof createAgentSkillsService>;

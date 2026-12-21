import {
  builtinAgentSkillCatalog,
  createPersonalSkillsService,
  mapAgentSkill,
  skillsForAgent,
} from "@rakazo/adapters";
import type { Actor, AgentSkill, AgentSkillCatalogEntry } from "@rakazo/contracts";
import {
  mergeBuiltinSkills,
  missingSkillRequirement,
  RECRUITING_DEFAULT_SKILLS,
  RECRUITING_RETIRED_SKILL_NAMES,
  recruitingAgentScope,
  skillRequirements,
  withoutRecruitingSkillCopies,
} from "@rakazo/core";
import { Prisma, type PrismaClient } from "@rakazo/db";
import { readSkillConversation } from "@rakazo/domain/accounts";

/** Saved names are trimmed, so the page query can leave copies of these out by name. */
const RECRUITING_SKILL_NAMES = [
  ...RECRUITING_DEFAULT_SKILLS.map((skill) => skill.name),
  ...RECRUITING_RETIRED_SKILL_NAMES,
];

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
        // Builtins precede saved skills, except when an owned saved name overrides them.
        // Check only the finite builtin names; never load every saved skill to find overrides.
        // Recruiting skills always follow the release, so a same-named copy never overrides one.
        const names = withoutRecruitingSkillCopies(builtins).map((skill) =>
          skill.name.trim().toLowerCase(),
        );
        const overrides = names.length
          ? await prisma.$queryRaw<{ name: string }[]>(Prisma.sql`
          SELECT DISTINCT lower(btrim("name")) AS name FROM "agent_skills"
          WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
            AND lower(btrim("name")) IN (${Prisma.join(names)})
            ${conversation ? Prisma.sql`AND "enabled" AND (cardinality("roleIds") = 0 OR ${conversation.roleId}::text = ANY("roleIds"))` : Prisma.empty}
          LIMIT ${names.length}
        `)
          : [];
        const overridden = new Set(overrides.map((row) => row.name));
        const visible = builtins.filter(
          (skill) => !overridden.has(skill.name.trim().toLowerCase()),
        );
        const prefix = visible.slice(offset, offset + 200);
        const remaining = 200 - prefix.length;
        const rows = remaining
          ? await prisma.agentSkill.findMany({
              where: {
                ...where,
                NOT: { name: { in: RECRUITING_SKILL_NAMES, mode: "insensitive" } },
              },
              orderBy: [{ name: "asc" }, { id: "asc" }],
              take: remaining,
              skip: Math.max(0, offset - visible.length),
            })
          : [];
        return catalog(actor, [...prefix, ...rows.map(mapAgentSkill)]);
      }
      const rows = await prisma.agentSkill.findMany({
        where,
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      return catalog(
        actor,
        mergeBuiltinSkills(builtins, withoutRecruitingSkillCopies(rows.map(mapAgentSkill))),
      );
    },

    async listWithContent(actor: Actor): Promise<AgentSkill[]> {
      const rows = await prisma.agentSkill.findMany({
        where: { spaceId: actor.spaceId, userId: actor.userId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      return mergeBuiltinSkills(
        builtinAgentSkillCatalog(),
        withoutRecruitingSkillCopies(rows.map(mapAgentSkill)),
      );
    },
  };
}

export type AgentSkillsService = ReturnType<typeof createAgentSkillsService>;

import { ORPCError } from "@orpc/server";
import type { Actor, AgentSkill, AgentSkillRoleScope, AgentSkillSource } from "@rakazo/contracts";
import {
  buildSkillMd,
  findSkillByName,
  isRecruitingSkillName,
  isSkillReadOnly,
  parseSkillMd,
  type SkillSource,
  withoutRecruitingSkillCopies,
} from "@rakazo/core";
import { IsolationError, type PrismaClient } from "@rakazo/db";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.js";

type AgentSkillRow = {
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  enabled: boolean;
  roleIds: string[];
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

function asSource(value: string): AgentSkillSource {
  if (value === "builtin" || value === "plugin" || value === "user") return value;
  return "user";
}

export function mapAgentSkill(row: AgentSkillRow): AgentSkill {
  const source = asSource(row.source);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    content: row.content,
    source,
    readOnly: isSkillReadOnly(source as SkillSource),
    enabled: row.enabled,
    roleScope: row.roleIds.length ? { kind: "selected", roleIds: row.roleIds } : { kind: "all" },
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function builtinAgentSkillCatalog(): AgentSkill[] {
  return BUILTIN_AGENT_SKILLS.map((skill) => ({
    id: `builtin:${skill.name}`,
    name: skill.name,
    description: skill.description,
    content: skill.content,
    source: "builtin" as const,
    readOnly: true,
    enabled: true,
    roleScope: { kind: "all" },
    revision: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }));
}

export function resolveSkillContent(input: {
  content?: string;
  name?: string;
  description?: string;
  body?: string;
  prior?: { content: string };
}): { name: string; description: string; content: string } {
  const ensureContentLimit = (content: string): string => {
    if (content.length > 100_000) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Skill content must be at most 100000 characters.",
      });
    }
    return content;
  };

  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) {
      throw new ORPCError("BAD_REQUEST", { message: parsed.error });
    }
    return {
      name: parsed.name,
      description: parsed.description,
      content: ensureContentLimit(buildSkillMd(parsed)),
    };
  }

  const priorParsed = input.prior ? parseSkillMd(input.prior.content) : null;
  if (priorParsed && "error" in priorParsed) {
    throw new ORPCError("BAD_REQUEST", { message: priorParsed.error });
  }

  const name = (input.name ?? priorParsed?.name ?? "").trim();
  const description = (input.description ?? priorParsed?.description ?? "").trim();
  const body = input.body ?? priorParsed?.body ?? "";
  if (!name || !description) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Provide content (SKILL.md) or name + description (+ optional body)",
    });
  }
  let content: string;
  try {
    content = buildSkillMd({
      name,
      description,
      body,
      frontmatter: priorParsed && !("error" in priorParsed) ? priorParsed.frontmatter : undefined,
    });
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", {
      message: error instanceof Error ? error.message : "Invalid skill fields.",
    });
  }
  const validated = parseSkillMd(content);
  if ("error" in validated) {
    throw new ORPCError("BAD_REQUEST", { message: validated.error });
  }
  return {
    name: validated.name,
    description: validated.description,
    content: ensureContentLimit(buildSkillMd(validated)),
  };
}

export function createPersonalSkillsService(prisma: PrismaClient) {
  async function validatedRoleIds(actor: Actor, scope: AgentSkillRoleScope) {
    if (scope.kind === "all") return [];
    const ids = [...new Set(scope.roleIds)].sort();
    const count = await prisma.recruitingRole.count({
      where: { id: { in: ids }, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    });
    if (!ids.length || count !== ids.length) throw new IsolationError();
    return ids;
  }

  async function owned(actor: Actor, skillId: string) {
    const row = await prisma.agentSkill.findFirst({
      where: {
        id: skillId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    });
    if (!row) throw new IsolationError();
    return row;
  }

  async function atRevision(row: AgentSkillRow, revision: number) {
    if (row.revision === revision) return row;
    const saved = await prisma.agentSkillRevision.findUnique({
      where: { skillId_revision: { skillId: row.id, revision } },
    });
    if (!saved) throw new IsolationError();
    return { ...row, ...saved };
  }

  return {
    async get(
      actor: Actor,
      input: { skillId?: string; name?: string; revision?: number },
    ): Promise<AgentSkill> {
      if (input.skillId?.startsWith("builtin:")) {
        const builtin = builtinAgentSkillCatalog().find((skill) => skill.id === input.skillId);
        if (!builtin || (input.revision && input.revision !== builtin.revision))
          throw new IsolationError();
        return builtin;
      }
      if (input.skillId) {
        const row = await owned(actor, input.skillId);
        return mapAgentSkill(input.revision ? await atRevision(row, input.revision) : row);
      }
      const name = input.name?.trim() ?? "";
      const rows = await prisma.agentSkill.findMany({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      const row = findSkillByName(withoutRecruitingSkillCopies(rows), name);
      if (row) return mapAgentSkill(row);
      const builtin = findSkillByName(builtinAgentSkillCatalog(), name);
      if (!builtin) throw new IsolationError();
      return builtin;
    },

    async create(
      actor: Actor,
      input: {
        content?: string;
        name?: string;
        description?: string;
        body?: string;
        roleScope?: AgentSkillRoleScope;
        enabled?: boolean;
      },
    ): Promise<AgentSkill> {
      const resolved = resolveSkillContent(input);
      const roleIds = await validatedRoleIds(actor, input.roleScope ?? { kind: "all" });
      const clash = await prisma.agentSkill.findFirst({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          name: { equals: resolved.name, mode: "insensitive" },
        },
      });
      if (
        clash ||
        builtinAgentSkillCatalog().some(
          (s) => s.name.toLowerCase() === resolved.name.toLowerCase(),
        ) ||
        isRecruitingSkillName(resolved.name)
      ) {
        throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
      }
      try {
        const row = await prisma.agentSkill.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            name: resolved.name,
            description: resolved.description,
            content: resolved.content,
            source: "user",
            roleIds,
            enabled: input.enabled ?? true,
          },
        });
        return mapAgentSkill(row);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error as { code?: string }).code === "P2002"
        ) {
          throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
        }
        throw error;
      }
    },

    async update(
      actor: Actor,
      input: {
        skillId: string;
        content?: string;
        name?: string;
        description?: string;
        body?: string;
        roleScope?: AgentSkillRoleScope;
        enabled?: boolean;
        expectedRevision?: number;
        restoreRevision?: number;
      },
    ): Promise<AgentSkill> {
      const existing = await owned(actor, input.skillId);
      if (isSkillReadOnly(asSource(existing.source) as SkillSource)) {
        throw new ORPCError("BAD_REQUEST", { message: "Builtin and plugin skills are read-only." });
      }
      const roleIds = input.roleScope ? await validatedRoleIds(actor, input.roleScope) : undefined;
      const contentChanged = [input.content, input.name, input.description, input.body].some(
        (value) => value !== undefined,
      );
      const resolved = input.restoreRevision
        ? await atRevision(existing, input.restoreRevision)
        : contentChanged
          ? resolveSkillContent({ ...input, prior: existing })
          : existing;
      if (!findSkillByName([existing], resolved.name)) {
        const clash = await prisma.agentSkill.findFirst({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            name: { equals: resolved.name, mode: "insensitive" },
            NOT: { id: existing.id },
          },
        });
        if (
          clash ||
          builtinAgentSkillCatalog().some(
            (s) => s.name.toLowerCase() === resolved.name.toLowerCase(),
          ) ||
          isRecruitingSkillName(resolved.name)
        ) {
          throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
        }
      }
      // Mutate only owner-scoped user rows (never builtin/plugin), even if source was tampered.
      try {
        const [updated] = await prisma.agentSkill.updateManyAndReturn({
          where: {
            id: existing.id,
            spaceId: actor.spaceId,
            userId: actor.userId,
            source: "user",
            revision: input.expectedRevision ?? existing.revision,
          },
          data: {
            name: resolved.name,
            description: resolved.description,
            content: resolved.content,
            ...(roleIds !== undefined ? { roleIds } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            revision: { increment: 1 },
          },
        });
        if (!updated)
          throw new ORPCError("CONFLICT", {
            message: "This skill changed. Reopen it to edit the current revision.",
          });
        return mapAgentSkill(updated);
      } catch (error) {
        if (error instanceof IsolationError) throw error;
        if (
          error instanceof Error &&
          "code" in error &&
          (error as { code?: string }).code === "P2002"
        ) {
          throw new ORPCError("CONFLICT", { message: "A skill with that name already exists." });
        }
        throw error;
      }
    },

    async remove(actor: Actor, skillId: string, expectedRevision?: number): Promise<{ ok: true }> {
      const existing = await owned(actor, skillId);
      if (isSkillReadOnly(asSource(existing.source) as SkillSource)) {
        throw new ORPCError("BAD_REQUEST", { message: "Builtin and plugin skills are read-only." });
      }
      const deleted = await prisma.agentSkill.deleteMany({
        where: {
          id: existing.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
          source: "user",
          revision: expectedRevision ?? existing.revision,
        },
      });
      if (deleted.count !== 1)
        throw new ORPCError("CONFLICT", {
          message: "This skill changed. Reopen it to delete the current revision.",
        });
      return { ok: true };
    },
  };
}

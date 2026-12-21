import {
  buildSkillMd,
  findSkillByName,
  formatSkillRunPrompt,
  isRecruitingSkillName,
  isSkillReadOnly,
  mergeBuiltinSkills,
  parseSkillMd,
  type SkillRecord,
  type SkillSource,
  withoutRecruitingSkillCopies,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readSkillConversation } from "@rakazo/domain/accounts";
import { skillNameAtLocation } from "./agent-skills.js";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.js";
import { parsePlaybook } from "./teaching-session.js";

/** Match CreateAgentSkillInput / UpdateAgentSkillInput / parseSkillMd bounds. */
const MAX_SKILL_CONTENT_CHARS = 100_000;
const MAX_SKILL_NAME_CHARS = 80;
const MAX_SKILL_DESCRIPTION_CHARS = 2000;

type SkillOwner = {
  spaceId: string;
  userId: string;
  /** A bot's listing also holds the skills it was taught by demonstration. */
  botId?: string;
  /** Resolve runtime access from the authorized conversation, even when the same bot serves several roles. */
  threadId?: string;
};

type AgentSkillRow = {
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  revision: number;
};

function asSource(value: string): SkillSource {
  if (value === "builtin" || value === "plugin" || value === "user") return value;
  return "user";
}

function toRecord(row: AgentSkillRow): SkillRecord & { id: string } {
  const source = asSource(row.source);
  return {
    id: row.id,
    revision: row.revision,
    name: row.name,
    description: row.description,
    content: row.content,
    source,
    readOnly: isSkillReadOnly(source),
  };
}

function builtinRecords(): Array<SkillRecord & { id: string }> {
  return BUILTIN_AGENT_SKILLS.map((skill) => ({
    id: `builtin:${skill.name}`,
    name: skill.name,
    description: skill.description,
    content: skill.content,
    source: "builtin" as const,
    readOnly: true,
  }));
}

function rejectOversizedContent(content: string): string | undefined {
  if (content.length > MAX_SKILL_CONTENT_CHARS) {
    return `Skill content must be at most ${MAX_SKILL_CONTENT_CHARS} characters.`;
  }
  return undefined;
}

function rejectInvalidSkillFields(name: string, description: string): string | undefined {
  if (!name) return "Skill name is required.";
  if (!description) return "Skill description is required.";
  if (name.length > MAX_SKILL_NAME_CHARS) {
    return `Skill name must be at most ${MAX_SKILL_NAME_CHARS} characters.`;
  }
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    return `Skill description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.`;
  }
  return undefined;
}

/**
 * A skill taught by demonstration, read as an ordinary SKILL.md: its playbook is the body and its
 * "when to use" the description, so it is listed and read like any other skill. The saved row is
 * left as it is; it stays read-only here and is changed or removed from the teaching screen.
 */
function taughtRecord(row: {
  id: string;
  name: string;
  goal: string;
  playbook: unknown;
}): SkillRecord & { id: string } {
  const playbook = parsePlaybook(row.playbook);
  const name = (row.name.trim() || row.goal.trim()).slice(0, 80).trim() || "Taught skill";
  const description = (playbook.whenToUse.trim() || row.goal.trim() || name).slice(0, 2000);
  return {
    id: `taught:${row.id}`,
    name,
    description,
    content: buildSkillMd({ name, description, body: formatSkillRunPrompt(name, playbook) }),
    source: "user",
    readOnly: true,
  };
}

export async function listAgentSkillRecords(
  prisma: PrismaClient,
  owner: SkillOwner,
): Promise<Array<SkillRecord & { id: string }>> {
  const conversation = owner.threadId
    ? await readSkillConversation(prisma, owner, owner.threadId)
    : undefined;
  // Kruit's account-wide conversation has no role to publish the recruiter's skills to; it keeps
  // the maintained ones, and its scope (recruitingAgentScope) picks its own from them.
  if (conversation?.accountWide) return builtinRecords();
  const [rows, taught] = await Promise.all([
    prisma.agentSkill.findMany({
      where: conversation?.publication ?? { spaceId: owner.spaceId, userId: owner.userId },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
    owner.botId
      ? prisma.taughtSkill.findMany({
          where: { botId: owner.botId, spaceId: owner.spaceId, status: "saved" },
          orderBy: [{ name: "asc" }, { id: "asc" }],
          select: { id: true, name: true, goal: true, playbook: true },
        })
      : [],
  ]);
  const skills = mergeBuiltinSkills(
    builtinRecords(),
    withoutRecruitingSkillCopies(rows.map(toRecord)),
  );
  for (const row of taught) {
    const record = taughtRecord(row);
    if (!findSkillByName(skills, record.name)) skills.push(record);
  }
  return skills;
}

const RECRUITING_NAME_TAKEN =
  "That name belongs to a built-in recruiting skill; pick another name.";

async function findOwnedSkill(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: { skillId?: string; name?: string },
): Promise<(SkillRecord & { id: string }) | null> {
  const skills = await listAgentSkillRecords(prisma, owner);
  if (input.skillId) {
    return skills.find((skill) => skill.id === input.skillId) ?? null;
  }
  if (input.name) return findSkillByName(skills, input.name) ?? null;
  return null;
}

/** read_file of the location Pi's skill listing advertises: the stored skill, else undefined. */
export async function skillFileFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  path: string,
): Promise<{ path: string; content: string } | undefined> {
  const name = skillNameAtLocation(path);
  const skill = name ? await findOwnedSkill(prisma, owner, { name }) : undefined;
  return skill ? { path, content: skill.content } : undefined;
}

export async function skillCreateFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: { name?: string; description?: string; body?: string; content?: string },
): Promise<Record<string, unknown>> {
  let name = "";
  let description = "";
  let content = "";
  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    name = parsed.name;
    description = parsed.description;
    content = buildSkillMd(parsed);
  } else {
    name = String(input.name ?? "").trim();
    description = String(input.description ?? "").trim();
    const body = String(input.body ?? "").trim();
    if (!name || !description) {
      return {
        error: "Provide name and description (and optional body), or full SKILL.md content.",
      };
    }
    const invalid = rejectInvalidSkillFields(name, description);
    if (invalid) return { error: invalid };
    content = buildSkillMd({ name, description, body });
  }

  const oversized = rejectOversizedContent(content);
  if (oversized) return { error: oversized };

  if (isRecruitingSkillName(name)) return { error: RECRUITING_NAME_TAKEN };
  const existing = await findOwnedSkill(prisma, owner, { name });
  if (existing) return { error: `A skill named "${existing.name}" already exists.` };

  try {
    const row = await prisma.agentSkill.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description,
        content,
        source: "user",
      },
    });
    return {
      ok: true,
      id: row.id,
      name: row.name,
      description: row.description,
    };
  } catch {
    return { error: "Could not create skill (name may already exist)." };
  }
}

export async function skillUpdateFromTool(
  prisma: PrismaClient,
  owner: SkillOwner,
  input: {
    name?: string;
    skillId?: string;
    newName?: string;
    description?: string;
    body?: string;
    content?: string;
  },
): Promise<Record<string, unknown>> {
  const existing = await findOwnedSkill(prisma, owner, {
    skillId: input.skillId,
    name: input.name,
  });
  if (!existing) return { error: "Skill not found." };
  if (existing.readOnly || existing.source !== "user" || existing.id.startsWith("builtin:")) {
    return { error: "This skill is read-only here." };
  }

  let nextContent = existing.content;
  let nextName = existing.name;
  let nextDescription = existing.description;

  if (input.content?.trim()) {
    const parsed = parseSkillMd(input.content);
    if ("error" in parsed) return { error: parsed.error };
    nextName = parsed.name;
    nextDescription = parsed.description;
    nextContent = buildSkillMd(parsed);
  } else {
    const prior = parseSkillMd(existing.content);
    if ("error" in prior) return { error: prior.error };
    // `name` is only a lookup key (see findOwnedSkill above); renames require `newName`.
    nextName = String(input.newName ?? existing.name).trim() || existing.name;
    nextDescription =
      input.description !== undefined ? String(input.description).trim() : existing.description;
    const body = input.body !== undefined ? String(input.body) : prior.body;
    const invalidFields = rejectInvalidSkillFields(nextName, nextDescription);
    if (invalidFields) return { error: invalidFields };
    nextContent = buildSkillMd({
      name: nextName,
      description: nextDescription,
      body,
      frontmatter: prior.frontmatter,
    });
  }

  const invalid = rejectInvalidSkillFields(nextName, nextDescription);
  if (invalid) return { error: invalid };
  const oversized = rejectOversizedContent(nextContent);
  if (oversized) return { error: oversized };

  if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
    if (isRecruitingSkillName(nextName)) return { error: RECRUITING_NAME_TAKEN };
    const clash = await findOwnedSkill(prisma, owner, { name: nextName });
    if (clash && clash.id !== existing.id) {
      return { error: `A skill named "${clash.name}" already exists.` };
    }
  }

  try {
    // Re-scope mutate to owner + user source so a stale id cannot cross tenants.
    const updated = await prisma.agentSkill.updateMany({
      where: {
        id: existing.id,
        spaceId: owner.spaceId,
        userId: owner.userId,
        source: "user",
      },
      data: {
        name: nextName,
        description: nextDescription,
        content: nextContent,
        revision: { increment: 1 },
      },
    });
    if (updated.count !== 1) return { error: "Could not update skill." };
    return { ok: true, id: existing.id, name: nextName, description: nextDescription };
  } catch {
    return { error: "Could not update skill." };
  }
}

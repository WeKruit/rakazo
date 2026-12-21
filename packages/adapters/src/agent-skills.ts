import { posix } from "node:path";
import type { Skill } from "@earendil-works/pi-agent-core";
import { formatSkillInvocation, formatSkillsForSystemPrompt } from "@earendil-works/pi-agent-core";
import type { AgentSkillSelection } from "@rakazo/contracts";
import type { RecruitingAgentScope, SkillRecord } from "@rakazo/core";
import { expandSkillReferencesInPrompt, parseSkillMd } from "@rakazo/core";

/**
 * Skills reach the model through Pi's own Agent Skills support (pi-agent-core harness/skills.js,
 * harness/system-prompt.js): the agentskills.io listing of name, description and location, and
 * `formatSkillInvocation` for a skill the user invokes. Pi's listing says to read the skill file at
 * its location, so the conventional `skills/<name>/SKILL.md` is served by read_file from the
 * stored skill (skillFileFromTool), as a written SKILL.md is saved as one. A skill taught by
 * demonstration is listed and read the same way.
 */
const SKILLS_DIR = "skills/";
const SKILL_FILE = "/SKILL.md";
const skillLocation = (skill: SkillRecord) =>
  skill.source !== "builtin" && skill.id
    ? `${skill.source === "user" ? "personal" : skill.source}/${skill.id}/${skill.revision ?? 1}`
    : skill.name;

export function skillAtLocation(skill: SkillRecord, location: string): boolean {
  return skill.source !== "builtin"
    ? skillLocation(skill) === location
    : skill.name.toLowerCase() === location.toLowerCase();
}

/** Product title or saved skill identity and revision from the listed path. */
export function skillNameAtLocation(path: string): string | undefined {
  const normalized = posix.normalize(path.trim().replaceAll("\\", "/"));
  if (!normalized.endsWith(SKILL_FILE)) return undefined;
  const parts = normalized.slice(0, -SKILL_FILE.length).split("/");
  const source = parts.at(-3);
  if (parts.at(-4) === "skills" && (source === "personal" || source === "plugin"))
    return parts.slice(-3).join("/");
  return parts.at(-2) === "skills" ? parts.at(-1) : undefined;
}

/**
 * Whether a tool call reads a listed skill's file. The run loaded those instructions on purpose,
 * so the result stays whole in context, as Claude Code keeps an invoked skill's content.
 */
export function readsSkillFile(toolName: string, args: unknown): boolean {
  const path = (args as { path?: unknown } | null | undefined)?.path;
  return toolName === "read_file" && typeof path === "string" && !!skillNameAtLocation(path);
}

/**
 * A skill whose frontmatter says `disable-model-invocation: true` loads only when invoked by name
 * (`/Name`), as in Claude Code (https://code.claude.com/docs/en/skills) and Pi, whose loader sets
 * `disableModelInvocation` from it and whose listing leaves such a skill out (harness/skills.js,
 * harness/system-prompt.js).
 */
function piSkill(skill: SkillRecord): Skill {
  const parsed = parseSkillMd(skill.content);
  return {
    name: skill.name,
    description: skill.description,
    content: "error" in parsed ? skill.content : parsed.body.trim(),
    filePath: `${SKILLS_DIR}${skillLocation(skill)}${SKILL_FILE}`,
    disableModelInvocation:
      !("error" in parsed) && parsed.frontmatter["disable-model-invocation"] === true,
  };
}

/** Pi's skill listing for this run, or undefined when no skill is listed. */
export function formatAgentSkillsListing(entries: readonly SkillRecord[]): string | undefined {
  const listing = formatSkillsForSystemPrompt(
    entries.map((entry) => ({
      ...piSkill(entry),
      description: entry.unavailable
        ? `${entry.description} (Unavailable here: ${entry.unavailable}.)`
        : entry.description,
      content: "",
    })),
  );
  return listing || undefined;
}

/**
 * The skills an agent is listed, as a Claude Code subagent is given its `skills:`: the user's own
 * skills unless the scope says `userSkills: false`, and of the maintained ones only those in the
 * agent's `skills` list. A bot with no scope is listed every skill.
 */
export function skillsForAgent<T extends Pick<SkillRecord, "name" | "source">>(
  skills: readonly T[],
  scope: RecruitingAgentScope | undefined,
): T[] {
  if (!scope) return [...skills];
  const own = new Set(scope.skills.map((name) => name.trim().toLowerCase()));
  return skills.filter((skill) =>
    skill.source === "user"
      ? scope.userSkills !== false
      : skill.source === "builtin" && own.has(skill.name.trim().toLowerCase()),
  );
}

const invoke = (skill: SkillRecord, rest?: string) => formatSkillInvocation(piSkill(skill), rest);

/** A forced `/Name` at the start of a turn's prompt, as Pi's explicit skill invocation. */
export function expandForcedSkill(prompt: string, skills: readonly SkillRecord[]): string {
  return expandSkillReferencesInPrompt(prompt, skills, invoke);
}

/**
 * The skill a person's turn invokes with a forced `/Name` at its start, expanded as Pi's
 * explicit invocation; undefined when the turn names no known skill.
 */
export function forcedSkillInvocation(
  prompt: string,
  skills: readonly SkillRecord[],
  selection?: AgentSkillSelection,
): string | undefined {
  // An explicit pick can only expand its published revision, even after a rename or deletion.
  const expanded = selection
    ? expandSkillReferencesInPrompt(
        prompt,
        skills.filter((row) => row.id === selection.id && (row.revision ?? 1) === selection.revision),
        (row) => piSkill(row).content,
      )
    : expandForcedSkill(prompt, skills);
  return expanded === prompt ? undefined : expanded;
}

/** A routine's prompt when it fires: a forced `/Name` and its `@Name` mentions of known skills. */
export function expandRoutineSkills(prompt: string, skills: readonly SkillRecord[]): string {
  return expandSkillReferencesInPrompt(prompt, skills, invoke, { mentions: true });
}

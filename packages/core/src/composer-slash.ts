import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import { matchesSearchQuery } from "./search.js";

export const SLASH_ACTIONS = [
  { id: "chat-settings" as const, label: "Chat Settings" },
  { id: "settings-general" as const, label: "Settings: General" },
  { id: "settings-usage" as const, label: "Settings: Usage" },
] as const;

export type SlashActionId = (typeof SLASH_ACTIONS)[number]["id"];

/** Serialize composer chips + draft into the prompt text sent to the agent. */
export function serializeComposerPrompt(
  draft: string,
  skill: Pick<AgentSkillCatalogEntry, "name"> | null,
  mentions: Array<{ name: string }>,
): string {
  const body = draft;
  const mentionPrefix = mentions.map((member) => `@${member.name}`).join(" ");
  const afterSkill = [mentionPrefix, body].filter((part) => part.trim().length > 0).join(" ");
  if (!skill) return afterSkill;
  const command = `/${skill.name}`;
  return afterSkill.trim() ? `${command}\n${afterSkill}` : command;
}

export function truncateSlashDescription(value: string, max = 72): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export function skillLabel(skill: AgentSkillCatalogEntry): string {
  const source =
    skill.source === "user" ? "Personal" : skill.source === "builtin" ? "Built-in" : "Plugin";
  return `${skill.name} · ${source}`;
}

export function slashSkills(skills: readonly AgentSkillCatalogEntry[], query: string) {
  const text = query.trim().toLowerCase();
  const rank = (skill: AgentSkillCatalogEntry) =>
    (skill.name.toLowerCase() === text ? 0 : 2) + Number(skill.source !== "user");
  return skills
    .filter(
      (skill) =>
        skill.enabled &&
        !skill.unavailable &&
        (!text || matchesSearchQuery(text, skill.name, skill.description)),
    )
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 8);
}

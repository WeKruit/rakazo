import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSkillMd, parseSkillMd, type SkillRecord } from "@rakazo/core";

const pluginName = "kruit-recruiting";

/** Only a still-assigned copy of the installed procedure can run in an open SDK session. */
export function currentClaudeSkills(installed: readonly SkillRecord[], assigned: readonly SkillRecord[]) {
  const byId = new Map(assigned.map(skill => [skill.id ?? skill.name, skill]));
  return new Set(installed.filter(skill => {
    const current = byId.get(skill.id ?? skill.name);
    return current && current.source === skill.source && current.name === skill.name &&
      current.revision === skill.revision && current.content === skill.content;
  }));
}

/** Materialize only this session's assigned skills. The plugin name stays stable across workers. */
export async function writeClaudeSkills(directory: string, skills: readonly SkillRecord[]) {
  const manifest = join(directory, ".claude-plugin");
  await mkdir(manifest, { mode: 0o700 });
  await writeFile(join(manifest, "plugin.json"), JSON.stringify({ name: pluginName }), {
    mode: 0o600,
  });

  const slugs = skills.map((skill) =>
    (skill.source === "builtin" ? skill.name : "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, ""),
  );
  const qualifiedNames: string[] = [];
  for (const [index, skill] of skills.entries()) {
    const slug = slugs[index]!;
    const name =
      skill.source !== "builtin"
        ? `${skill.source === "user" ? "personal" : skill.source}-${createHash("sha256")
            .update(skill.id ?? skill.name)
            .digest("hex")
            .slice(0, 24)}`
        : slug && slug.length <= 64 && slugs.indexOf(slug) === slugs.lastIndexOf(slug)
          ? slug
          : `${slug.slice(0, 51) || "skill"}-${createHash("sha256").update(skill.name).digest("hex").slice(0, 12)}`;
    qualifiedNames.push(`${pluginName}:${name}`);
    const dir = join(directory, "skills", name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const parsed = parseSkillMd(skill.content);
    const content = buildSkillMd({
      name,
      description: skill.description,
      body: "error" in parsed ? skill.content : parsed.body,
      ...(!("error" in parsed) && parsed.frontmatter["disable-model-invocation"] === true
        ? { frontmatter: { "disable-model-invocation": true } }
        : {}),
    });
    await writeFile(join(dir, "SKILL.md"), content, { mode: 0o600 });
  }
  return qualifiedNames;
}

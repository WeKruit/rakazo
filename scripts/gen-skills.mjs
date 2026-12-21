import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildSkillMd, parseSkillMd } from "../packages/core/src/agent-skill.ts";

// SKILL.md is the authoring surface. Core needs an IO-free bundle on web, mobile and the worker.
const source = new URL("../packages/agent/skills/", import.meta.url);
const review = new URL("../docs/wekruit/handoff-2026-11-30/bakeoff/", import.meta.url);
const page = new URL("recruiting-instructions-proposed.md", review);
const files = new Map();
const catalog = new Map();
for (const entry of readdirSync(source, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = new URL(entry.name + "/SKILL.md", source);
  const parsed = parseSkillMd(readFileSync(file, "utf8"));
  if ("error" in parsed) throw new Error(file.pathname + " " + parsed.error);
  const { name, description, body } = parsed;
  if (catalog.has(name)) throw new Error("Duplicate skill " + name);
  catalog.set(name, { name, description, body });
  const plugin = new URL("bundle/plugin/skills/" + entry.name + "/SKILL.md", review);
  files.set(plugin, buildSkillMd({ name: entry.name, description, body }));
}

// Keep the numbered slots stable for the delivery checks. Only the English skill blocks are generated.
const skills = [];
const document = readFileSync(page, "utf8").replace(
  /^(### \d+\. (.+?) · [^\n]+\n\n\*\*模型原文\*\*\n\n)(?:>[^\n]*\n)+/gm,
  (_, heading, name) => {
    const skill = catalog.get(name);
    if (!skill) throw new Error("Unmatched skill title " + name);
    catalog.delete(name);
    skills.push(skill);
    const lines = (skill.description + "\n\n" + skill.body).split("\n");
    return heading + lines.map(line => (line ? "> " + line : ">")).join("\n") + "\n";
  },
);
if (catalog.size || !skills.length) throw new Error("Check skill slots " + [...catalog.keys()].join(", "));
files.set(page, document);
files.set(
  new URL("../packages/core/src/recruiting-skills.generated.ts", import.meta.url),
  "// Generated from packages/agent/skills by pnpm gen:skills.\n" +
    "export const RECRUITING_DEFAULT_SKILLS = " + JSON.stringify(skills, null, 2) + " as const;\n",
);
for (const [file, text] of files) {
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8") !== text) throw new Error("Run pnpm gen:skills to update " + file.pathname);
  } else {
    mkdirSync(new URL(".", file), { recursive: true });
    writeFileSync(file, text);
  }
}
console.log("Checked " + skills.length + " recruiting skills.");

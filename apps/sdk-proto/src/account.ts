import { randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Actor } from "@rakazo/contracts";
import {
  RECRUITER_LANGUAGE,
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bootstrapUserSpace, openRecruitingRoleInTransaction } from "@rakazo/db";

/** What the prototype maps the current tool names onto (the skills are kept word for word). */
const TOOL_NAMES = `Your tools here: ask_user is AskUserQuestion; the skills are the kruit-recruiting plugin's; recruiting_role, recruiting_candidates (this role's saved people), add_people (save people the recruiter gave you, by email or LinkedIn), calibration_round, recruiting_feedback, recruiting_scheduling (every booking), find_emails, ensure_sender, request_connection (the Connect card for Gmail or Calendar), send_outreach (Route 1, the outreach mailbox: one call with every recipient does ensure_role_campaign, add_shortlist_leads and activate_campaign at once, and its card listing every recipient is the one confirmation; ensure_sender returns sendsFrom outreach_mailbox here) and pause_campaign are the recruiting server's tools of that plugin; agent_run is the people-search server's; once connected, candidate replies are mcp__mail__list_emails, mcp__mail__get_email and mcp__mail__reply_to_email, and the recruiter's calendar is mcp__calendar__*. delegate_work and teammates do not exist here: do the work yourself. Account memory (/memories/account) is the file memory/account.md in this directory: read it with Read and save to it with Edit or Write; it is loaded below.`;

/**
 * A new account: a user, their space (the product's own bootstrap), and the account's working
 * directory with the maintained recruiting instructions as CLAUDE.md and the recruiting skills as
 * SKILL.md files (Agent Skills), which the SDK loads from `settingSources: ['project']`.
 */
/** The maintainer's product principles (rakazo AGENTS.md "Kruit product principles"), word for word. */
async function productPrinciples() {
  const agents = await readFile(new URL("../../../AGENTS.md", import.meta.url), "utf8");
  const start = agents.indexOf("## Kruit product principles");
  const end = agents.indexOf("\n## ", start + 10);
  return agents.slice(start, end).trim();
}

/**
 * The maintainer's design references (the state machine and the single-source-of-truth design),
 * loaded on demand as skills so every harness carries them without growing the main prompt.
 */
async function designReferences() {
  const read = (file: string) => readFile(new URL(`../reference/${file}`, import.meta.url), "utf8");
  return [
    {
      name: "Kruit state machine",
      description:
        "The maintainer's map of every state and transition (main chat, role, search, candidate, mail, interview, run) and the 43 test scenarios. Use when unsure what should happen next in a role, how an edge case is handled, or what a scenario expects.",
      body: await read("state-machine.md"),
    },
    {
      name: "Kruit single source of truth",
      description:
        "The maintainer's design for where each fact the recruiter sees comes from (list, counts, grades, reasons, requirements, rejections, progress). Use before stating any number, count, grade or progress to the recruiter.",
      body: await read("single-source-of-truth.md"),
    },
  ];
}

/**
 * The one instructions bundle every harness loads natively: INSTRUCTIONS (recruiter language, the
 * Main instructions, the product principles, the tool-name map, account memory) and the skills.
 */
export async function instructionBundle() {
  const main = RECRUITING_DEFAULT_BOTS.find((bot) => bot.key === "main");
  if (!main) throw new Error("no Main instructions");
  const instructions = `${RECRUITER_LANGUAGE}\n\n${main.instructions}\n\n${await productPrinciples()}\n\n${TOOL_NAMES}\n\n@memory/account.md\n`;
  const skills = [...RECRUITING_DEFAULT_SKILLS, ...(await designReferences())].map((skill) => ({
    name: slug(skill.name),
    file: `---\nname: ${slug(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
  }));
  return { instructions, skills };
}

/** The recruiting plugin's name (Claude Code plugin format: skills plus MCP servers). */
export const PLUGIN_NAME = "kruit-recruiting";

/**
 * The recruiting plugin, one directory shared by every account and harness: the skills and the two
 * MCP servers every role uses (the recruiting business tools and the people search). Per-session
 * values come from the environment (${KRUIT_RECRUITING_URL}, ${KRUIT_RECRUITING_TOKEN},
 * ${EXA_API_KEY}). Gmail and Calendar are the recruiter's own connections, not part of the plugin.
 */
export async function writePlugin(dir: string) {
  const { skills } = await instructionBundle();
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN_NAME, version: "0.1.0", description: "Kruit recruiting: the maintained recruiting skills, the recruiting business tools and the people search." }, null, 2),
  );
  await writeFile(
    join(dir, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          recruiting: { type: "http", url: "${KRUIT_RECRUITING_URL}", headers: { Authorization: "Bearer ${KRUIT_RECRUITING_TOKEN}" } },
          "people-search": { type: "http", url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run", headers: { Authorization: "Bearer ${EXA_API_KEY}" } },
        },
      },
      null,
      2,
    ),
  );
  for (const skill of skills) {
    await mkdir(join(dir, "skills", skill.name), { recursive: true });
    await writeFile(join(dir, "skills", skill.name, "SKILL.md"), skill.file);
  }
}

/** Writes a role conversation's CLAUDE.md under a directory (the skills come from the plugin). */
export async function writeBundle(dir: string) {
  const { instructions } = await instructionBundle();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "CLAUDE.md"), instructions);
}

/** The main chat's tool names (the product's account-wide Kruit instructions are kept word for word). */
const MAIN_TOOL_NAMES = `Your tools here: ask_user is AskUserQuestion; recruiting_candidates, new_role and delegate_work are mcp__recruiting__recruiting_candidates, mcp__recruiting__new_role and mcp__recruiting__delegate_work (delegate_work takes the roleId and the recruiter's words); archiving or restoring a role is mcp__recruiting__archive_role; replies, sequences and sends across roles are mcp__recruiting__recruiting_mail; show, interviews, shortlist, contacts, round and search_history do not exist here. A role's card is its title. Account memory (the memory tool) is the file memory/account.md in this directory: read it with Read and save to it with Edit or Write; it is loaded below.`;

/** The account's main conversation: the same bundle with the account-wide Kruit instructions. */
export async function writeMainBundle(dir: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "CLAUDE.md"),
    `${RECRUITER_LANGUAGE}\n\n${RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS}\n\n${await productPrinciples()}\n\n${MAIN_TOOL_NAMES}\n\n@memory/account.md\n`,
  );
}

export async function createAccount(prisma: PrismaClient, root: string, label: string) {
  const userId = randomUUID().replace(/-/g, "");
  const email = `${label}-${userId.slice(0, 8)}@sdk-proto.example.test`;
  await prisma.user.create({ data: { id: userId, name: label, email, emailVerified: true } });
  const { spaceId } = await bootstrapUserSpace(
    prisma,
    { id: userId },
    { signupsEnabled: "true", signupAllowlist: undefined },
    { claimDeploymentOwner: false },
  );
  const actor: Actor = { userId, spaceId, email, isDeploymentOwner: false };
  const cwd = join(root, "accounts", userId);
  await mkdir(join(cwd, "memory"), { recursive: true });
  await writeFile(join(cwd, "memory", "account.md"), "# Account memory\n");
  await writeBundle(cwd);
  // The main chat shares the account's memory file.
  await writeMainBundle(join(cwd, "main"));
  await symlink(join(cwd, "memory"), join(cwd, "main", "memory"));
  return { actor, cwd, mainCwd: join(cwd, "main") };
}

/** A role conversation: its thread row and its role, opened together (the product's own call). */
export async function openRoleConversation(prisma: PrismaClient, actor: Actor, title: string) {
  // A role conversation is a group conversation in the product's schema (threads_owner_chk).
  const group = await prisma.chatGroup.create({
    data: { id: randomUUID(), spaceId: actor.spaceId, userId: actor.userId, name: title },
  });
  const thread = await prisma.thread.create({
    data: { id: randomUUID(), spaceId: actor.spaceId, userId: actor.userId, groupId: group.id },
  });
  const role = await prisma.$transaction((tx) =>
    openRecruitingRoleInTransaction(tx as never, actor, { threadId: thread.id, title }),
  );
  return { threadId: thread.id, roleId: role.role.id, sessionId: randomUUID() };
}

function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

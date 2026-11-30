import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createArtifactStore, readActorArtifact } from "@rakazo/adapters";
import type { SourceDocument } from "./harness.ts";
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
function roleToolNames(nativePeerLead?: string) {
  const coordination = nativePeerLead
    ? `You own this role's work. Use read_send_receipts to verify the original human answer and the mailbox delivery before reporting the outcome of a send card. When a SendMessage includes a source:<UUID> reference, read its exact words, filename and fileContent with the recruiting server's artifact_read using the UUID. When Kruit gives you a request through SendMessage, do it here and send the actual result or clarification to the lead titled ${nativePeerLead} using native SendMessage. Discover it with ListAgents. Finish after the reply. Direct recruiter messages can be answered here.`
    : "delegate_work and teammates do not exist here: do the work yourself.";
  return `Your tools here: ask_user is AskUserQuestion; the skills are the kruit-recruiting plugin's; recruiting_role, recruiting_candidates (this role's saved people), add_people (save people the recruiter gave you, by email or LinkedIn), calibration_round, recruiting_feedback, recruiting_scheduling (every booking), find_emails, ensure_sender, request_connection (the Connect card for Gmail or Calendar), send_outreach (Route 1, the outreach mailbox: one call with every recipient does ensure_role_campaign, add_shortlist_leads and activate_campaign at once, and its card listing every recipient is the one confirmation; ensure_sender returns sendsFrom outreach_mailbox here) and pause_campaign are the recruiting server's tools of that plugin; agent_run is the people-search server's; once connected, candidate replies are mcp__mail__list_emails, mcp__mail__get_email and mcp__mail__reply_to_email, and the recruiter's calendar is mcp__calendar__*. ${coordination} Account memory (/memories/account) is the file memory/account.md in this directory: read it with Read and save to it with Edit or Write; it is loaded below.`;
}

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
export async function instructionBundle(nativePeerLead?: string) {
  const main = RECRUITING_DEFAULT_BOTS.find((bot) => bot.key === "main");
  if (!main) throw new Error("no Main instructions");
  const instructions = `${RECRUITER_LANGUAGE}\n\n${main.instructions}\n\n${await productPrinciples()}\n\n${roleToolNames(nativePeerLead)}\n\n@memory/account.md\n`;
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
export async function writePlugin(dir: string, scope: "role" | "account" = "role", includeSearch = true) {
  const { skills } = await instructionBundle();
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: scope === "role" ? PLUGIN_NAME : "kruit-guidance", version: "0.1.0", description: scope === "role" ? "Kruit recruiting skills and tools." : "Kruit state transitions and sources for account facts." }, null, 2),
  );
  await writeFile(
    join(dir, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: scope === "account" ? {} : {
          recruiting: { type: "http", url: "${KRUIT_RECRUITING_URL}", headers: { Authorization: "Bearer ${KRUIT_RECRUITING_TOKEN}" } },
          ...(includeSearch ? { "people-search": { type: "http", url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run", headers: { Authorization: "Bearer ${EXA_API_KEY}" } } } : {}),
        },
      },
      null,
      2,
    ),
  );
  for (const skill of skills) {
    if (scope === "account" && !["kruit-state-machine", "kruit-single-source-of-truth"].includes(skill.name)) continue;
    await mkdir(join(dir, "skills", skill.name), { recursive: true });
    await writeFile(join(dir, "skills", skill.name, "SKILL.md"), skill.file);
  }
}

/** Writes a role conversation's CLAUDE.md under a directory (the skills come from the plugin). */
export async function writeBundle(dir: string, nativePeerLead?: string) {
  const { instructions } = await instructionBundle(nativePeerLead);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "CLAUDE.md"), instructions);
}

/** The main chat's tool names (the product's account-wide Kruit instructions are kept word for word). */
function mainToolNames(nativePeers: boolean) {
  const coordination = nativePeers
    ? "use read_send_receipts for a send card’s original human answer and verified mailbox delivery. Read this account's role IDs and titles with mcp__recruiting__recruiting_candidates and open one with mcp__recruiting__new_role. The delegate_work instruction maps to native ListAgents and SendMessage. Address the intended session by the exact title role-<roleId> from the database. For an upload, send its exact source:<UUID> reference and the recruiter's verbatim clarification in that message. The role reads the original words and attachment using that reference. For other requests include the recruiter's original words and clarification. The receiving role does its own work and sends its answer back through SendMessage. When that answer arrives, tell the recruiter the outcome in this chat, without sending an acknowledgement to the role"
    : "recruiting_candidates, new_role and delegate_work are mcp__recruiting__recruiting_candidates, mcp__recruiting__new_role and mcp__recruiting__delegate_work (delegate_work takes roleId and message. The role sees only message. When the recruiter answers a clarification, include the original request and the clarification together in message, preserving their wording)";
  return `Your tools here: ask_user is AskUserQuestion; ${coordination}; archiving or restoring a role is mcp__recruiting__archive_role; replies, sequences and sends across roles are mcp__recruiting__recruiting_mail; show, interviews, shortlist, contacts, round and search_history do not exist here. The recruiter's chat list contains Kruit and each role by title. Refer to that title for the role's results and pending cards. Account preferences can be viewed or removed here in chat; this workspace has no separate preferences page. Account memory (the memory tool) is the file memory/account.md in this directory: read it with Read and save to it with Edit or Write; it is loaded below.`;
}

/** The account's main conversation: the same bundle with the account-wide Kruit instructions. */
export async function writeMainBundle(dir: string, nativePeers = false) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "CLAUDE.md"),
    `${RECRUITER_LANGUAGE}\n\n${RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS}\n\n${await productPrinciples()}\n\n${mainToolNames(nativePeers)}\n\n@memory/account.md\n`,
  );
}

export async function createAccount(prisma: PrismaClient, root: string, label: string, nativePeers = false) {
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
  if (nativePeers) {
    const config = join(cwd, ".claude-config");
    await mkdir(config, {mode: 0o700});
    await writeFile(join(config, "settings.json"), JSON.stringify({
      crossSessionInbound: "accept", isolatePeerMachines: true, remoteControlAtStartup: false,
      autoUploadSessions: false, daemonColdStart: "ask",
    }), {mode: 0o600});
  }
  await writeBundle(cwd, nativePeers ? `kruit-${actor.spaceId}` : undefined);
  // The main chat shares the account's memory file.
  await writeMainBundle(join(cwd, "main"), nativePeers);
  await symlink(join(cwd, "memory"), join(cwd, "main", "memory"));
  return { actor, cwd, mainCwd: join(cwd, "main") };
}

/** Save the original UI strings under one immutable artifact version. The upload fixture supplies
 * extracted text. Model output never enters this artifact. The role MCP reuses the product's
 * account-scoped, hash-checked reader after verifying that lead's delegation. */
export function recruiterSources(prisma: PrismaClient, actor: Actor, root: string) {
  const artifacts = createArtifactStore(root);
  return {
    async upload(source: SourceDocument) {
      const id = randomUUID();
      const context = { spaceId: actor.spaceId, userId: actor.userId, operationId: id,
        traceId: id, signal: new AbortController().signal };
      const bytes = Buffer.from(JSON.stringify(source), "utf8");
      const name = "recruiter-source.json", mimeType = "application/json";
      const stored = await artifacts.put({ name, mimeType, bytes }, context);
      try {
        await prisma.artifact.create({ data: { id, spaceId: actor.spaceId, userId: actor.userId, name,
          mimeType, size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"), storageKey: stored.id } });
      } catch (error) {
        await artifacts.remove(stored.id, context);
        throw error;
      }
      return id;
    },
    async read(artifactId: string): Promise<SourceDocument> {
      const { bytes } = await readActorArtifact({ prisma, artifacts }, actor, { artifactId });
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    },
  };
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

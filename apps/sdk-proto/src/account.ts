import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createArtifactStore, readActorArtifact } from "@rakazo/adapters";
import type { SourceDocument } from "./harness.ts";
import type { Actor } from "@rakazo/contracts";
import {
  buildSkillMd,
  RECRUITING_SHARED_INSTRUCTIONS,
  RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS,
  RECRUITING_DEFAULT_BOTS,
  RECRUITING_DEFAULT_SKILLS,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bootstrapUserSpace, openRecruitingRoleInTransaction } from "@rakazo/db";

/** Tool and peer addressing on the prototype harness. */
function roleToolNames(nativePeerLead?: string) {
  const peers = nativePeerLead
    ? `Use ListAgents and native SendMessage to reach the lead titled ${nativePeerLead}. artifact_read takes the UUID from a source:<UUID> reference and returns the original words, filename and fileContent.`
    : "This harness has no delegate_work or teammates.";
  return `AskUserQuestion is the question card. The kruit-recruiting plugin supplies this role's skills and the recruiting server. Its tools are recruiting_role, recruiting_candidates (saved people), add_people (email or LinkedIn), calibration_round, recruiting_feedback, recruiting_scheduling, find_emails, ensure_sender, request_connection (Gmail or Calendar), send_outreach and pause_campaign. agent_run belongs to the people-search server. send_outreach combines ensure_role_campaign, add_shortlist_leads and activate_campaign in one recipient approval. The connected mailbox exposes mcp__mail__list_emails, mcp__mail__get_email and mcp__mail__reply_to_email. Calendar operations use mcp__calendar__*. read_send_receipts reads the decision and mailbox outcome. ${peers} Account memory is memory/account.md, available through Read, Edit and Write.`;
}

/** Product instructions and Agent Skills, with the tool names for this harness. */
export function instructionBundle(nativePeerLead?: string) {
  const main = RECRUITING_DEFAULT_BOTS.find((bot) => bot.key === "main")!;
  const instructions = [RECRUITING_SHARED_INSTRUCTIONS, main.instructions, roleToolNames(nativePeerLead), "@memory/account.md\n"].join("\n\n");
  const skills = RECRUITING_DEFAULT_SKILLS.map((skill) => {
    const name = slug(skill.name);
    return { name, file: buildSkillMd({ ...skill, name }) };
  });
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
export async function writePlugin(dir: string, includeSearch = true) {
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN_NAME, version: "0.1.0", description: "Kruit recruiting skills and tools." }, null, 2),
  );
  await writeFile(
    join(dir, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          recruiting: { type: "http", url: "${KRUIT_RECRUITING_URL}", headers: { Authorization: "Bearer ${KRUIT_RECRUITING_TOKEN}" } },
          ...(includeSearch ? { "people-search": { type: "http", url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run", headers: { Authorization: "Bearer ${EXA_API_KEY}" } } } : {}),
        },
      },
      null,
      2,
    ),
  );
  const names = await writeBundleSkills(dir);
  return names.map((name) => `${PLUGIN_NAME}:${name}`);
}

export async function writeBundleSkills(dir: string) {
  const skillsDir = join(dir, "skills");
  await mkdir(skillsDir, { recursive: true });
  const { skills } = instructionBundle();
  // This directory is generated for the harness. An old reference skill left
  // here would still be discovered by the SDK after a bundle is rebuilt.
  const names = new Set(skills.map((skill) => skill.name));
  for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && !names.has(entry.name))
      await rm(join(skillsDir, entry.name), { recursive: true });
  }
  for (const skill of skills) {
    await mkdir(join(skillsDir, skill.name), { recursive: true });
    await writeFile(join(skillsDir, skill.name, "SKILL.md"), skill.file);
  }
  return [...names];
}

/** Writes a role conversation's CLAUDE.md under a directory (the skills come from the plugin). */
export async function writeBundle(dir: string, nativePeerLead?: string) {
  const { instructions } = instructionBundle(nativePeerLead);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "CLAUDE.md"), instructions);
}

/** The main chat's tool names (the product's account-wide Kruit instructions are kept word for word). */
function mainToolNames(nativePeers: boolean) {
  const coordination = nativePeers
    ? "ListAgents and native SendMessage reach a role by the address role-<roleId>. The receiving session reads the original upload using its source:<UUID> reference."
    : "mcp__recruiting__delegate_work takes roleId and message. Only message reaches the recipient.";
  return `AskUserQuestion is the question card. mcp__recruiting__recruiting_candidates lists this account's roles, mcp__recruiting__new_role opens a role and mcp__recruiting__archive_role archives or restores one. mcp__recruiting__recruiting_mail reads correspondence across roles and read_send_receipts reads human decisions and verified mailbox outcomes. ${coordination} Each role appears by title in the recruiter's chat list. Account memory is memory/account.md, available through Read, Edit and Write.`;
}

/** The account's main conversation: the same bundle with the account-wide Kruit instructions. */
export async function writeMainBundle(dir: string, nativePeers = false) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "CLAUDE.md"),
    `${RECRUITING_SHARED_INSTRUCTIONS}\n\n${RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS}\n\n${mainToolNames(nativePeers)}\n\n@memory/account.md\n`,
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
  const accountDir = join(root, "accounts", userId);
  const cwd = join(accountDir, "role");
  const mainCwd = join(accountDir, "main");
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
  await writeMainBundle(mainCwd, nativePeers);
  await symlink(join(cwd, "memory"), join(mainCwd, "memory"));
  return { actor, cwd, mainCwd };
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

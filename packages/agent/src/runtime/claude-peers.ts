import { createHash, randomUUID, type UUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getLogger } from "@rakazo/logging";
import { recruitingBotKey } from "@rakazo/core";
import { nativeRecruiterDeliveryKey, type Prisma, type PrismaClient, roleSourceNonce } from "@rakazo/db"
import { ensureConversationSession, submitConversationInput } from "@rakazo/domain/conversations"
import { roleRequestState } from "@rakazo/domain/search"
import { recruitingGlobalGroupId, roleReportEvidence, archivedRecruitingRoles, openRecruitingRoles, setRecruitingRoleArchived } from "@rakazo/domain/roles";
import {
  confirmRoleOpeningDelivery,
  copyRoleSource,
  openRoleAssignment,
  type RoleSource,
  requestMessages,
} from "@rakazo/adapters/modules/recruiting/roles/role-start";
import { nativePeerEnvelope } from "./claude-peer-inbox.js";
import { stageModelGateway } from "./stage-model-gateway.js";

type PeerScope = {
  nativeSessionId?: UUID;
  dataDir: string;
  runtimeDir?: string;
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
  prisma: PrismaClient;
  wake: (sessionId: string) => Promise<void>;
  notify?: (threadId: string, seq: number) => Promise<unknown>;
};

type RecruiterSource = RoleSource & { words?: string };
export class RoleMaterialConflict extends Error {
  constructor() {
    super("This role already received the recruiter's request with different material. The revised material was not sent.");
  }
}

/** A card answer and the recruiter request that opened its card identify the same handoff. */
export function selectRecruiterSource(
  current: RecruiterSource | undefined,
  active: ReadonlyMap<string, RecruiterSource> | undefined,
  messageId?: string,
) {
  // A recruiter message that steered a turn begun by a role's report or a wake is that turn's only
  // recruiter source, though the turn itself has none.
  if (!messageId) return active?.size ? (active.size > 1 ? undefined : [...active.values()][0]) : current;
  const exact = active?.get(messageId) ?? (current?.messageId === messageId ? current : undefined);
  if (exact) return exact;
  if (!active?.size) return current?.originalRequestId === messageId ? current : undefined;
  const answers = [...active.values()].filter((source) => source.originalRequestId === messageId);
  return answers.length === 1 ? answers[0] : undefined;
}

const sourceFooter = "\n\nRecruiter source reference: ";

function originalHandoffId(body?: string) {
  if (!body) return;
  const at = body.lastIndexOf(sourceFooter);
  if (at < 0) return;
  const id = body.slice(at + sourceFooter.length);
  return id && id !== "none" ? id : undefined;
}

type Endpoint = { address: string; label: string; threadId: string; groupId?: string | null };
const settings = JSON.stringify({
  crossSessionInbound: "accept",
  autoUploadSessions: false,
  isolatePeerMachines: true,
  remoteControlAtStartup: false,
  daemonColdStart: "ask",
});
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error("The Claude account directory needs private owner-only access.");
  return path;
}

function sessionUuid(spaceId: string, userId: string, threadId: string, botId: string) {
  const hex = digest(spaceId, userId, threadId, botId);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

// On the Modal Linux host, the process start time distinguishes a recycled PID from the
// SDK process that opened the socket. The SDK provides the connecting PID via the kernel.
async function processIdentity(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return String(pid);
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

export async function openClaudePeer(scope: PeerScope) {
  const { prisma, spaceId, userId, threadId, botId } = scope;
  const actor = { spaceId, userId };
  const accountKey = digest(spaceId, userId).slice(0, 24);
  const nativeSessionId = scope.nativeSessionId ?? sessionUuid(spaceId, userId, threadId, botId);
  const root = await privateDirectory(join(scope.dataDir, "claude", accountKey));
  const configDir = await privateDirectory(join(root, "config"));
  const cwd = await privateDirectory(join(root, "workspaces", nativeSessionId));
  const runtimeParent =
    scope.runtimeDir ??
    process.env.XDG_RUNTIME_DIR ??
    join(tmpdir(), `kruit-${process.getuid?.() ?? "local"}`);
  const runtimeDir = await privateDirectory(join(runtimeParent, accountKey));
  const registry = await privateDirectory(join(runtimeDir, "peers"));
  const settingsFile = join(configDir, "settings.json");
  if ((await readFile(settingsFile, "utf8").catch(() => "")) !== settings) {
    const temp = settingsFile + "." + randomUUID();
    await writeFile(temp, settings, { mode: 0o600, flag: "wx" });
    await rename(temp, settingsFile);
  }
  const [bot, thread] = await Promise.all([
    prisma.bot.findFirst({
      where: { id: botId, ...actor, archivedAt: null },
      select: { name: true, spawnKey: true },
    }),
    prisma.thread.findFirst({
      where: { id: threadId, ...actor },
      select: { groupId: true, activeRecruitingRoleId: true },
    }),
  ]);
  const lead = bot && recruitingBotKey(bot) === "main";
  const homeId = recruitingGlobalGroupId(actor);
  const home = Boolean(lead && thread?.groupId === homeId);
  const role =
    lead &&
    thread?.activeRecruitingRoleId &&
    (await prisma.recruitingRole.findFirst({
      where: {
        ...openRecruitingRoles(actor),
        id: thread.activeRecruitingRoleId,
        sourceThreadId: threadId,
      },
      select: { id: true },
    }));
  const recruiting = Boolean(home || role);
  const title = home ? "kruit" : role ? `role-${role.id}` : `session-${nativeSessionId}`;
  let registeredPid: number | undefined;
  const owner = randomUUID();

  async function deliverCopied(
    target: Pick<Endpoint, "threadId" | "groupId">,
    source: RoleSource,
    body: () => string | Promise<string>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const text = await body();
    const { threadId: targetId, groupId } = target;
    const receipt = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${targetId} FOR NO KEY UPDATE`;
      signal?.throwIfAborted();
      const copied = await tx.message.findFirst({
        where: {
          threadId: target.threadId,
          clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(source.messageId)),
          role: "user",
          botId: null,
        },
        select: { id: true, blocks: true },
      });
      if (!copied) return undefined;
      const earlier = await tx.sessionInput.findFirst({
        where: { messageId: copied.id, session: { threadId: targetId, botId } },
        select: { id: true, sessionId: true },
      });
      // A pending copy can gain material. A submitted input only covers the original copy.
      const sources = await requestMessages(tx, threadId, source, 0, actor);
      if (!isDeepStrictEqual(copied.blocks, sources.reverse().flatMap(row => row.blocks))) {
        if (earlier) throw new RoleMaterialConflict();
        throw new Error("The role's material changed before delivery.");
      }
      signal?.throwIfAborted();
      const delivery = earlier
        ? { sessionId: earlier.sessionId, inputId: earlier.id }
        : await submitConversationInput(
            tx,
            { ...actor, threadId: targetId, botId },
            { kind: "message", trigger: "user", messageId: copied.id, payload: { text, forwarded: true, materialRef: source.materialRef } },
          );
      // A prepared opening may first arrive via SendMessage. Only its exact card matches.
      const link = groupId ? await confirmRoleOpeningDelivery(tx, {
        ...actor, botId, sourceThreadId: threadId, roleThreadId: targetId, roleGroupId: groupId,
        sourceMessageId: source.messageId, deliveryId: delivery.inputId,
      }) : undefined;
      signal?.throwIfAborted();
      return { ...delivery, link, submitted: !earlier };
    });
    if (!receipt) return;
    const { sessionId, inputId, link, submitted } = receipt;
    // The input is durable. The session reconciler picks up missed wakes.
    try {
      await scope.wake(sessionId);
    } catch (error) {
      getLogger().warn("recruiting.role.wake_failed", { sessionId, inputId, error: String(error) });
    }
    if (link) {
      try {
        await scope.notify?.(link.threadId, link.seq);
      } catch (error) {
        getLogger().warn("recruiting.role.notify_failed", { ...link, inputId, error: String(error) });
      }
    }
    return { inputId, submitted };
  }

  async function addresses(): Promise<Endpoint[]> {
    if (home) {
      const roles = await prisma.recruitingRole.findMany({
        where: openRecruitingRoles(actor),
        select: { id: true, title: true, sourceThreadId: true, sourceThread: { select: { groupId: true } } },
        orderBy: { title: "asc" },
      });
      return roles.map((r) => ({
        address: `role-${r.id}`,
        label: r.title,
        threadId: r.sourceThreadId,
        groupId: r.sourceThread.groupId,
      }));
    }
    if (!role) return [];
    const group = await prisma.chatGroup.findFirst({
      where: { id: homeId, ...actor, archivedAt: null },
      select: { thread: { select: { id: true } } },
    });
    return group?.thread ? [{ address: "kruit", label: "Kruit", threadId: group.thread.id }] : [];
  }
  async function endpointFor(address: string) {
    if (!recruiting || (!home && address !== "kruit")) return undefined;
    return (await addresses()).find((e) => e.address === address);
  }
  async function registered(pid: number) {
    const identity = await processIdentity(pid);
    if (!identity) return undefined;
    try {
      const data = JSON.parse(await readFile(join(registry, String(pid)), "utf8"));
      if (data.identity === identity && typeof data.title === "string") return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async function verifiedPeer(pid: number | undefined) {
    const host = pid && (await registered(pid));
    const target = host && (await endpointFor(host.title));
    return target && typeof host.nativeSessionId === "string"
      ? {
          title: target.address,
          threadId: target.threadId,
          nativeSessionId: String(host.nativeSessionId),
        }
      : undefined;
  }
  async function online(target: Endpoint) {
    for (const file of await readdir(registry)) {
      const pid = Number(file);
      if (String(pid) !== file) continue;
      const host = await registered(pid);
      if (host?.title !== target.address) continue;
      try {
        // ListAgents uses the CLI's own registration; a spawned process can still have no socket.
        const native = JSON.parse(
          await readFile(join(configDir, "sessions", file + ".json"), "utf8"),
        );
        if (
          native.pid !== pid ||
          native.name !== target.address ||
          native.sessionId !== host.nativeSessionId ||
          typeof native.messagingSocketPath !== "string"
        )
          continue;
        const socket = await realpath(native.messagingSocketPath);
        const subpath = relative(await realpath(runtimeDir), socket);
        if (!subpath || subpath === ".." || subpath.startsWith(".." + sep) || isAbsolute(subpath))
          continue;
        const info = await lstat(socket);
        if (info.isSocket() && (!process.getuid || info.uid === process.getuid())) return true;
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
      }
    }
    return false;
  }
  async function prepareSend(to: string, signal?: AbortSignal) {
    const target = await endpointFor(to);
    if (!target || signal?.aborted) return false;
    if (await online(target)) return true;
    const session = await ensureConversationSession(prisma, {
      ...actor,
      threadId: target.threadId,
      botId,
    });
    if (signal?.aborted) return false;
    await scope.wake(session.id);
    const deadline = Date.now() + 20000;
    do {
      await delay(100, undefined, { signal });
      if (await online(target)) return Boolean(await endpointFor(to));
    } while (Date.now() < deadline);
    return false;
  }

  return {
    title,
    stageGateway: await stageModelGateway(userId),
    configDir,
    cwd,
    runtimeDir,
    nativeSessionId,
    recruiting,
    addresses,
    prepareSend,
    /** The role's find-N request as stored now (the one count read), for a forward's result. */
    async roleNow(to: string) {
      const target = await endpointFor(to);
      if (!target || !to.startsWith("role-")) return undefined;
      const state = await roleRequestState(prisma, actor, to.slice("role-".length));
      return state
        ? { target: state.target, counted: state.counted, remaining: state.remaining, searching: state.searching, stopped: state.stopped }
        : undefined;
    },
    async started(pid: number) {
      const identity = await processIdentity(pid);
      if (!identity)
        throw new Error("The Claude session exited before its local peer endpoint was ready.");
      registeredPid = pid;
      const path = join(registry, String(pid));
      const temp = join(registry, owner);
      await writeFile(temp, JSON.stringify({ title, identity, owner, nativeSessionId }), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temp, path);
    },
    async closed() {
      if (!registeredPid) return;
      const path = join(registry, String(registeredPid));
      const info = await readFile(path, "utf8").catch(() => undefined);
      if (info && JSON.parse(info).owner === owner) await rm(path, { force: true });
    },
    verifiedPeer,
    verifiedOrigin: async (pid: number | undefined) => (await verifiedPeer(pid))?.title,
    async sourceFor(to: string, message: string, source?: RecruiterSource, forwarded?: string[]) {
      const target = await endpointFor(to);
      if (!target) throw new Error("The selected session is outside this recruiting conversation.");
      if (!home && role && target.address === "kruit") {
        const ids = forwarded ?? (source ? [source.messageId] : []);
        const requests = ids.length ? await prisma.message.findMany({
          where: { id: { in: ids }, threadId, role: "user", botId: null, externalTranscriptFor: null },
          select: { id: true, blocks: true },
        }) : [];
        requests.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
        const recruiterRequests = requests.map(({ id, blocks }) => ({
          messageId: id,
          text: (Array.isArray(blocks) ? blocks : []).flatMap(block =>
            block && typeof block === "object" && !Array.isArray(block) && block.kind === "text" && typeof block.text === "string" ? [block.text] : []
          ).join("\n"),
        }));
        const evidence = await roleReportEvidence(prisma, { ...actor, botId, threadId }, role.id);
        return [
          message,
          "Internal update to Kruit. The role chat may not show this update. latestPublishedReport is a saved candidate list for its stated criterion only. latestSavedRoleDraft is a template at that time, independent of recipient drafts, approval and delivery. Missing evidence means unknown. Message IDs open the originals in the role conversation.",
          JSON.stringify({ ...evidence, recruiterRequests }),
        ].join("\n\n");
      }
      if (!home) return message;
      // The native sender always supplies the final source reference, even on an autonomous
      // status update. Text provided by a model or candidate cannot choose the human source.
      if (!source?.messageId) return message + sourceFooter + "none";
      const originals = await requestMessages(prisma, threadId, source, 0, actor);
      if (!originals.length)
        throw new Error("The original recruiter message is unavailable in the sending conversation.");
      await copyRoleSource(scope, target.threadId, source);
      const previousMaterial = source.materialMessageIds?.some(id => id !== source.originalRequestId);
      const parts = originals.reverse().flatMap(({ blocks }) => blocks.flatMap(block => {
        if (block.kind === "text") return [block.text];
        if (block.kind === "file" || block.kind === "image")
          return [`File: ${block.name} (artifact ${block.artifactId})`];
        return [];
      }));
      return (
        ["Teammate handoff. Only the original recruiter input below can authorize a search ceiling; SDK model budgets, account limits and teammate notes are not recruiter instructions. File references below are the original versions supplied with that request.", message, ...(previousMaterial ? ["The selected earlier messages and files appear first, in order, including any corrections. The current recruiter instruction follows; only its authorization applies."] : []), "Original recruiter input:", ...parts].join("\n\n") +
        sourceFooter +
        source.messageId
      );
    },
    /**
     * Every recruiter message Kruit forwards to an existing role enters the role conversation the
     * way the opening request does (`deliverOpening`): as the recruiter's own message, copied there,
     * and the role's input. The role's turn then acts for that message, so actions that need the
     * recruiter's own words for this role accept it (round J 12-09: a native peer message started
     * a teammate turn, and "make the AZ license nice-to-have" could not resume the search). While
     * the role waits on its card, the message is the typed answer (Claude Code AskUserQuestion
     * takes typed text as the answer); while it works, it steers that turn like a typed message.
     * A replay returns the original input id with submitted=false. Its new note was not forwarded.
     */
    async deliverRecruiterMessage(to: string, body: string, source: RecruiterSource, signal?: AbortSignal) {
      if (!home) return undefined;
      const target = await endpointFor(to);
      if (!target) return undefined;
      return deliverCopied(target, source, () => body, signal);
    },
    /**
     * The recruiter's original request reaches a role Kruit just opened at once, as the request
     * copied into the role's conversation, instead of after Kruit's next model step writes a
     * native SendMessage (round G 12-09: that step sat on the path of every new role's start).
     * Agent SDK handoffs pass the conversation itself to the receiving agent (OpenAI Agents SDK
     * handoffs; Claude Code teammates receive the original task).
     */
    async deliverOpening(
      opened: { address: string; threadId: string; groupId: string; materialRef?: string },
      source: RecruiterSource,
      signal?: AbortSignal,
    ) {
      if (!home || !source?.messageId) return undefined;
      return deliverCopied(opened, { ...source, materialRef: opened.materialRef }, () => this.sourceFor(
        opened.address,
        "Kruit assigned you this role's part of the complete request below.",
        source,
      ), signal);
    },
    async recordOpeningReceipt(
      tx: Prisma.TransactionClient,
      entry: Parameters<typeof nativePeerEnvelope>[0],
    ) {
      if (home || !role || !thread?.groupId) return;
      const envelope = nativePeerEnvelope(entry);
      const original = originalHandoffId(envelope?.origin.body);
      if (!envelope || envelope.origin.name !== "kruit" || !original) return;
      const sender = await verifiedPeer(envelope.origin.verifiedPeerPid);
      if (sender?.title !== "kruit") return;
      return confirmRoleOpeningDelivery(tx, {
        ...actor,
        botId,
        sourceThreadId: sender.threadId,
        roleGroupId: thread.groupId,
        roleThreadId: threadId,
        sourceMessageId: original,
        deliveryId: envelope.origin.msg_id,
      });
    },
    async receivedRecruiterSource(sender: string, body?: string) {
      if (home || !recruiting || sender !== "kruit") return;
      const id = originalHandoffId(body);
      if (!id) return;
      const message = await prisma.message.findFirst({
        where: {
          threadId,
          thread: actor,
          clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(id)),
          role: "user",
          botId: null,
          externalTranscriptFor: null,
        },
        select: { id: true },
      });
      if (!message) throw new Error("The original recruiter request is unavailable in this role.");
      return { messageId: message.id };
    },
    async archivedRoles() {
      if (!home) throw new Error("Archived roles are available in Kruit.");
      const roles = await prisma.recruitingRole.findMany({
        where: archivedRecruitingRoles(actor),
        select: {
          id: true,
          title: true,
          archivedAt: true,
          sourceThread: { select: { activeRecruitingRoleId: true } },
        },
        orderBy: [{ archivedAt: "desc" }, { id: "asc" }],
      });
      return roles
        .filter((r) => r.sourceThread.activeRecruitingRoleId === r.id)
        .map((r) => ({
          roleId: r.id,
          title: r.title,
          archivedAt: r.archivedAt,
        }));
    },
    async restoreRole(roleId: string, run: { id: string; signal: AbortSignal }) {
      if (!home) throw new Error("A role can be restored from Kruit.");
      const scope = archivedRecruitingRoles(actor);
      const role = await prisma.recruitingRole.findFirst({
        where: {
          ...scope,
          id: roleId,
          sourceThread: { ...scope.sourceThread, activeRecruitingRoleId: roleId },
        },
        select: { revision: true, sourceThread: { select: { groupId: true } } },
      });
      if (!role) throw new Error("The selected role conversation is unavailable.");
      run.signal.throwIfAborted();
      const saved = await setRecruitingRoleArchived(
        prisma,
        { ...actor, email: "", isDeploymentOwner: false },
        {
          operation: "unarchive",
          roleId,
          expectedRevision: role.revision,
        },
        { runId: run.id, threadId, botId },
      );
      return {
        status: "open",
        roleId,
        title: saved.role.title,
        address: "role-" + roleId,
        groupId: role.sourceThread.groupId,
        savedPeople: await prisma.recruitingCandidate.count({ where: { roleId } }),
      };
    },
    async openRole(
      label: string,
      source: RecruiterSource,
      show?: (role: { groupId: string; title: string; openingRequestMessageId?: string; openedFromClientNonce?: string }) => Promise<unknown>,
      client?: string,
      /** How many people the recruiter asked for, and their words when they said not to search yet. */
      search?: { peopleWanted: number; notYetQuote?: string },
    ) {
      if (!home || !source?.messageId || !label.trim())
        throw new Error("A role needs a recruiter request in Kruit.");
      const { openedFromClientNonce, ...role } = await openRoleAssignment(scope, label, source, client, search);
      await show?.({
        groupId: role.groupId,
        title: role.label,
        openingRequestMessageId: source.messageId,
        ...(openedFromClientNonce ? { openedFromClientNonce } : {}),
      });
      return role;
    },
  };
}

import { createHash, randomUUID, type UUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recruitingBotKey } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import {
  ensureConversationSession,
  nativeRecruiterDeliveryKey,
  recordOpeningRequest,
  type Prisma,
  type PrismaClient,
  recruitingGlobalGroupId,
  roleReportEvidence,
  roleRequestState,
  roleSourceNonce,
  setRecruitingRoleArchived,
  submitConversationInput,
} from "@rakazo/db";
import { archivedRecruitingRoles, openRecruitingRoles } from "../recruiting/roles/open-recruiting-roles.js";
import {
  confirmRoleOpeningDelivery,
  copyRecruiterMessageToRole,
  holdClientStandingRequirement,
  openRoleGroup,
} from "../recruiting/roles/role-start.js";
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

type RecruiterSource = { messageId: string; materialMessageId?: string; originalRequestId?: string | null; words?: string; confirmedOriginalTerms?: boolean };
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
  const [bot, thread, stageActor] = await Promise.all([
    prisma.bot.findFirst({
      where: { id: botId, ...actor, archivedAt: null },
      select: { name: true, spawnKey: true },
    }),
    prisma.thread.findFirst({
      where: { id: threadId, ...actor },
      select: { groupId: true, activeRecruitingRoleId: true },
    }),
    process.env.MODAL_ENVIRONMENT === "test"
      ? prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })
      : undefined,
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
    if (!target) return false;
    if (await online(target)) return true;
    const session = await ensureConversationSession(prisma, {
      ...actor,
      threadId: target.threadId,
      botId,
    });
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
    // Establish the requirement from the authenticated account, independent of the route file.
    stageGateway: await stageModelGateway(
      userId, process.env, /^kruit-sim-tab-qa-\d{13}-[a-f0-9]{16}@example\.com$/i.test(stageActor?.email ?? ""),
    ),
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
    /** The role card for an address Kruit forwards to: the conversation the recruiter opens. */
    async roleCard(to: string) {
      const target = await endpointFor(to);
      return target?.groupId ? { groupId: target.groupId, title: target.label } : undefined;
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
    async sourceFor(to: string, message: string, source?: RecruiterSource) {
      const target = await endpointFor(to);
      if (!target) throw new Error("The selected session is outside this recruiting conversation.");
      if (!home && role && target.address === "kruit") {
        // Carry the current request only when it is a human original in the sending role.
        const requests = source ? await prisma.message.findMany({
          where: { id: source.messageId, threadId, role: "user", botId: null, externalTranscriptFor: null },
          select: { id: true, blocks: true },
        }) : [];
        const recruiterRequests = requests.map(({ id, blocks }) => ({
          messageId: id,
          text: (Array.isArray(blocks) ? blocks : []).flatMap(block =>
            block && typeof block === "object" && !Array.isArray(block) && block.kind === "text" && typeof block.text === "string" ? [block.text] : []
          ).join("\n"),
        }));
        const evidence = await roleReportEvidence(prisma, { ...actor, botId, threadId }, role.id);
        return [
          message,
          "Reporting role, verified recruiter excerpts and latest published report at this role revision. Each published report covers only its own criterion. Its message ID opens the original in the role conversation.",
          JSON.stringify({ ...evidence, recruiterRequests }),
        ].join("\n\n");
      }
      if (!home) return message;
      // The native sender always supplies the final source reference, even on an autonomous
      // status update. Text provided by a model or candidate cannot choose the human source.
      if (!source?.messageId) return message + sourceFooter + "none";
      const ids = [
        ...new Set(
          [source.originalRequestId, source.messageId].filter((id): id is string => Boolean(id)),
        ),
      ];
      const originals = await prisma.message.findMany({
        where: {
          id: { in: ids },
          threadId,
          role: "user",
          botId: null,
          externalTranscriptFor: null,
        },
        select: { id: true, blocks: true },
        orderBy: { seq: "asc" },
      });
      if (originals.length !== ids.length)
        throw new Error(
          "The original recruiter message is unavailable in the sending conversation.",
        );
      await copyRecruiterMessageToRole(
        {
          prisma,
          events: {
            notify: async (id, seq) => {
              await scope.notify?.(id, seq);
            },
          },
        },
        { spaceId, threadId },
        {
          threadId: target.threadId,
          botId,
          deliveryKey: nativeRecruiterDeliveryKey(source.messageId),
          askedMessageId: source.messageId,
          originalRequestId: source.originalRequestId,
          materialMessageId: source.materialMessageId,
        },
      );
      const previousMaterial = source.materialMessageId && !ids.includes(source.materialMessageId)
        ? await prisma.message.findFirstOrThrow({where:{id:source.materialMessageId,threadId,role:"user",botId:null,externalTranscriptFor:null},select:{blocks:true}}) : null;
      const parts = [...(previousMaterial ? [previousMaterial] : []), ...originals].flatMap(({ blocks }) =>
        (Array.isArray(blocks) ? blocks : []).flatMap((block) => {
          if (!block || typeof block !== "object" || Array.isArray(block)) return [];
          if (block.kind === "text" && typeof block.text === "string") return [block.text];
          if (
            (block.kind === "file" || block.kind === "image") &&
            typeof block.artifactId === "string"
          )
            return [`File: ${block.name} (artifact ${block.artifactId})`];
          return [];
        }),
      );
      return (
        ["Teammate handoff. Only the original recruiter input below can authorize a search ceiling; SDK model budgets, account limits and teammate notes are not recruiter instructions. File references below are the original versions supplied with that request.", message, ...(previousMaterial ? ["The earlier referenced request and its files are included first as background. The current recruiter instruction follows; only its authorization applies."] : []), "Original recruiter input:", ...parts].join("\n\n") +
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
     * Returns the delivery id, or undefined when there is no copied recruiter message to deliver.
     */
    async deliverRecruiterMessage(to: string, body: string, source: RecruiterSource) {
      if (!home) return undefined;
      const target = await endpointFor(to);
      if (!target) return undefined;
      const copied = await prisma.message.findFirst({
        where: {
          threadId: target.threadId,
          clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(source.messageId)),
          role: "user",
          botId: null,
        },
        select: { id: true },
      });
      if (!copied) return undefined;
      const { sessionId, inputId } = await prisma.$transaction(async (tx) => {
        // A repeated send of the same recruiter message is the delivery already made.
        const earlier = await tx.sessionInput.findFirst({
          where: { messageId: copied.id, session: { threadId: target.threadId, botId } },
          select: { id: true, sessionId: true },
        });
        return earlier
          ? { sessionId: earlier.sessionId, inputId: earlier.id }
          : submitConversationInput(
              tx,
              { ...actor, threadId: target.threadId, botId },
              { kind: "message", trigger: "user", messageId: copied.id, payload: { text: body, forwarded: true } },
            );
      });
      await scope.wake(sessionId);
      return inputId;
    },
    /**
     * The recruiter's original request reaches a role Kruit just opened at once, as the request
     * copied into the role's conversation, instead of after Kruit's next model step writes a
     * native SendMessage (round G 12-09: that step sat on the path of every new role's start).
     * Agent SDK handoffs pass the conversation itself to the receiving agent (OpenAI Agents SDK
     * handoffs; Claude Code teammates receive the original task). Returns the delivery id.
     */
    async deliverOpening(
      opened: { address: string; threadId: string; groupId: string },
      source: RecruiterSource,
    ) {
      if (!home || !source?.messageId) return undefined;
      const copied = await prisma.message.findFirst({
        where: {
          threadId: opened.threadId,
          clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(source.messageId)),
          role: "user",
          botId: null,
        },
        select: { id: true },
      });
      if (!copied) return undefined;
      const body = await this.sourceFor(
        opened.address,
        "Kruit opened this role from the recruiter's request below. It is your assignment.",
        source,
      );
      const { sessionId, inputId, link } = await prisma.$transaction(async (tx) => {
        const submitted = await submitConversationInput(
          tx,
          { ...actor, threadId: opened.threadId, botId },
          { kind: "message", trigger: "user", messageId: copied.id, payload: { text: body, forwarded: true } },
        );
        const link = await confirmRoleOpeningDelivery(tx, {
          ...actor,
          botId,
          sourceThreadId: threadId,
          roleThreadId: opened.threadId,
          roleGroupId: opened.groupId,
          sourceMessageId: source.messageId,
          deliveryId: submitted.inputId,
        });
        return { sessionId: submitted.sessionId, inputId: submitted.inputId, link };
      });
      if (link) await scope.notify?.(link.threadId, link.seq);
      await scope.wake(sessionId);
      return inputId;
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
      const opening = thread?.groupId && await prisma.message.findFirst({
        where: { thread: { ...actor, groupId: homeId }, clientNonce: "open-role:" + thread.groupId },
        select: { blocks: true },
      });
      const roleOwnsConversation = opening && Array.isArray(opening.blocks) && opening.blocks.some(
        b => b && typeof b === "object" && !Array.isArray(b) && b.kind === "role_link" && b.openingRequestMessageId === id,
      );
      return { messageId: message.id, ...(roleOwnsConversation ? { roleOwnsConversation: true } : {}) };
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
    async restoreRole(roleId: string) {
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
      const saved = await setRecruitingRoleArchived(
        prisma,
        { ...actor, email: "", isDeploymentOwner: false },
        {
          operation: "unarchive",
          roleId,
          expectedRevision: role.revision,
        },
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
      const team = await prisma.chatGroupMember.findMany({
        where: { groupId: homeId },
        select: { botId: true },
        orderBy: { createdAt: "asc" },
      });
      const opened = await openRoleGroup(prisma, {
        ...actor,
        threadId,
        title: label,
        client,
        askedMessageId: source.originalRequestId ?? source.messageId,
        decisionMessageId: source.messageId,
        botIds: team.map((b) => b.botId),
      });
      if (!opened.group.thread || !opened.roleId)
        throw new Error("The role conversation could not be opened.");
      const targetId = opened.group.thread.id;
      // Before the request reaches the role, so its first read already holds the must-have.
      if (opened.client)
        await holdClientStandingRequirement(
          prisma,
          { ...actor, email: "", isDeploymentOwner: false },
          { threadId: targetId, roleId: opened.roleId, client: opened.client },
        ).catch((error: unknown) =>
          getLogger().warn("recruiting.role.standing_requirement_skipped", { roleId: opened.roleId, error: String(error) }),
        );
      await copyRecruiterMessageToRole(
        {
          prisma,
          events: {
            notify: async (id, seq) => {
              await scope.notify?.(id, seq);
            },
          },
        },
        { spaceId, threadId },
        {
          threadId: targetId,
          botId,
          deliveryKey: nativeRecruiterDeliveryKey(source.messageId),
          title: label,
          askedMessageId: source.messageId,
          originalRequestId: source.originalRequestId,
          materialMessageId: source.materialMessageId,
          confirmedOriginalTerms: source.confirmedOriginalTerms,
        },
      );
      if (search)
        await recordOpeningRequest(
          prisma,
          { ...actor, roleId: opened.roleId, threadId: targetId },
          roleSourceNonce(nativeRecruiterDeliveryKey(source.messageId)),
          search.peopleWanted,
          search.notYetQuote,
        ).catch((error: unknown) =>
          getLogger().warn("recruiting.role.opening_request_skipped", { roleId: opened.roleId, error: String(error) }),
        );
      const original = await prisma.message.findFirst({ where: { id: source.messageId, threadId, role: "user", botId: null }, select: { clientNonce: true } });
      await show?.({
        groupId: opened.group.id,
        title: label,
        openingRequestMessageId: source.messageId,
        ...(original?.clientNonce ? { openedFromClientNonce: original.clientNonce } : {}),
      });
      return {
        address: `role-${opened.roleId}`,
        label,
        groupId: opened.group.id,
        threadId: targetId,
        roleId: opened.roleId,
        client: opened.client,
      };
    },
  };
}

import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { sendingMailboxWaitJob } from "@rakazo/adapter-kit";
import type { RunTrigger } from "@rakazo/contracts";
import { originalRecruiterMessageId, type PrismaClient } from "@rakazo/db";
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import { memberOf } from "./recruiting-agent-run-wait.js";

/**
 * A pending sender or a send refused because its mailbox is not active yet arms one wait for
 * the originating conversation. The wait reads the account's mailboxes through the same sender read the agent
 * calls (`ensure_sender` read) until the mailbox is active, then the conversation hears so once,
 * as a follow-up in its own session (the people-search wait's mechanism, step 8). No session or
 * worker slot is held meanwhile.
 */
export const SENDING_MAILBOX_POLL_MS = 15 * 60_000;
/** A mailbox still not active after this long is left alone (setup normally takes hours). */
const MAX_WAIT_MS = 14 * 24 * 60 * 60_000;

type Payload = BackgroundJobPayloads["sending_mailbox.wait"];

export function sendingMailboxActivePrompt(email: string): string {
  // Facts only, like a background-task notification: what to do with it is the skill's.
  return `The sending address ${email} is now active: email can be sent from it. Nobody asked for this message: it is a notice about this account's mailbox.`;
}

// A background read borrows the latest run for authorization only. Its origin could be unrelated.
const mailboxPoll = Symbol("mailboxPoll");

function pendingMailboxes(result: object) {
  const { senders, pending } = result as { senders?: unknown; pending?: unknown };
  const addresses = new Set<string>();
  for (const item of [
    result,
    ...(Array.isArray(senders) ? senders : []),
    ...(Array.isArray(pending) ? pending : []),
  ]) {
    if (!item || typeof item !== "object") continue;
    const { email, usable, state } = item;
    if (
      typeof email === "string" &&
      email.includes("@") &&
      (usable === false || state === "provisioning" || state === "setup_pending")
    )
      addresses.add(email.trim().toLowerCase());
  }
  return [...addresses];
}

async function delegationOrigin(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  threadId: string,
  botId: string,
  source: { id: string; threadId: string; clientNonce: string | null } | null,
) {
  if (!source || source.threadId !== threadId) return;
  const original = originalRecruiterMessageId(source.clientNonce);
  if (original) {
    // The copy nonce points at a message. The server's forwarding event proves who copied it.
    const forwarded = await prisma.event.findFirst({
      where: {
        spaceId: owner.spaceId,
        threadId,
        botId,
        type: "thread.message.created",
        AND: [
          { payload: { path: ["forwardedFromKruit"], equals: true } },
          { payload: { path: ["messageId"], equals: source.id } },
        ],
      },
      select: { id: true },
    });
    if (!forwarded) return;
    const message = await prisma.message.findFirst({
      where: {
        id: original,
        role: "user",
        botId: null,
        externalTranscriptFor: null,
        thread: { ...owner, groupId: recruitingGlobalGroupId(owner), activeRecruitingRoleId: null },
      },
      select: { threadId: true },
    });
    if (message) return { originThreadId: message.threadId, originBotId: botId };
    return;
  }
  const job = await prisma.childJob.findFirst({
    where: {
      ...owner,
      childThreadId: threadId,
      childBotId: botId,
      messageIds: { has: source.id },
      parentThread: owner,
    },
    select: { parentThreadId: true, parentBotId: true },
  });
  if (job) return { originThreadId: job.parentThreadId, originBotId: job.parentBotId };
}

/** Both the refused send's address and the sender tool's result use the same run binding. */
export async function armSendingMailboxWait(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  context: Pick<AdapterContext, "spaceId" | "userId" | "botId" | "runId">,
  serverId: string,
  sender: string | object,
  now = Date.now(),
): Promise<void> {
  if (!context.runId || !context.botId || mailboxPoll in context) return;
  try {
    const addresses = typeof sender === "string" ? [sender] : pendingMailboxes(sender);
    if (!addresses.length) return;
    const owner = { spaceId: context.spaceId, userId: context.userId };
    const run = await deps.prisma.run.findFirst({
      where: { id: context.runId, ...owner, botId: context.botId },
      select: {
        threadId: true,
        sourceMessage: { select: { id: true, threadId: true, clientNonce: true } },
      },
    });
    if (!run) return;
    const origin = await delegationOrigin(
      deps.prisma,
      owner,
      run.threadId,
      context.botId,
      run.sourceMessage,
    );
    for (const email of addresses) {
      await deps.jobs.enqueue(
        sendingMailboxWaitJob(
          {
            threadId: run.threadId,
            botId: context.botId,
            serverId,
            email,
            since: new Date(now).toISOString(),
            ...(typeof sender !== "string" ? { provisioned: true as const } : {}),
            ...origin,
          },
          new Date(now + SENDING_MAILBOX_POLL_MS),
        ),
      );
    }
  } catch (error) {
    getLogger().warn("sending mailbox wait not armed", { error: String(error) });
  }
}

export function sendingMailboxUnclearPrompt(email: string): string {
  return `The sending address ${email} has no confirmed ready state. A second send was not made.`;
}

/** The account's sender read, as the agent would call it, on this conversation's mail connection. */
async function mailboxActive(
  deps: { prisma: PrismaClient; connector: ConnectorProvider },
  thread: { id: string; spaceId: string; userId: string },
  payload: Payload,
  stillHere: () => Promise<void>,
): Promise<boolean | "unclear" | undefined> {
  const run = await deps.prisma.run.findFirst({
    where: {
      threadId: thread.id,
      botId: payload.botId,
      spaceId: thread.spaceId,
      userId: thread.userId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const mail = await deps.prisma.botMcpServer.findFirst({
    where: {
      botId: payload.botId,
      userId: thread.userId,
      spaceId: thread.spaceId,
      server: {
        id: payload.serverId,
        userId: thread.userId,
        spaceId: thread.spaceId,
        enabled: true,
      },
    },
    include: { server: true },
  });
  if (!run || !mail) return undefined;
  const context: AdapterContext & { [mailboxPoll]: true } = {
    [mailboxPoll]: true,
    reauthorize: stillHere,
    operationId: randomUUID(),
    traceId: randomUUID(),
    spaceId: thread.spaceId,
    userId: thread.userId,
    botId: payload.botId,
    runId: run.id,
    signal: AbortSignal.timeout(30_000),
  };
  for await (const event of deps.connector.execute(
    {
      tool: "native_instantly_ensure_sender",
      route: {
        connectorId: "mcp",
        resourceId: mail.server.id,
        resourceRevision: mail.server.revision,
        toolName: "native_instantly_ensure_sender",
      },
      executionId: randomUUID(),
      args: { operation: "read" },
    },
    context,
  )) {
    if (event.type === "error") return "unclear";
    if (event.type !== "result") continue;
    const result = (event.data as { structuredContent?: { result?: { senders?: unknown } } })
      .structuredContent?.result;
    const senders = Array.isArray(result?.senders) ? result.senders : [];
    const wanted = payload.email.trim().toLowerCase();
    for (const row of senders) {
      if (!row || typeof row !== "object") continue;
      const sender = row as { email?: unknown; usable?: unknown };
      if (typeof sender.email !== "string" || sender.email.trim().toLowerCase() !== wanted)
        continue;
      if (typeof sender.usable !== "boolean") return "unclear";
      return sender.usable;
    }
    return false;
  }
  return undefined;
}

export async function waitForSendingMailbox(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    events: Pick<ThreadEvents, "wakeSessions">;
    connector?: ConnectorProvider;
  },
  payload: Payload,
  now = Date.now(),
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("sending_mailbox.wait.skipped", { ...payload, reason });
  // allowed-gate: security — both parts of a delegated destination must come from the same binding.
  if (Boolean(payload.originThreadId) !== Boolean(payload.originBotId))
    return skipped("incomplete origin");
  if (now - Date.parse(payload.since) > MAX_WAIT_MS) return skipped("too old");
  if (!deps.connector) return skipped("no connector");
  const thread = await deps.prisma.thread.findUnique({
    where: { id: payload.threadId },
    select: { id: true, spaceId: true, userId: true, botId: true, groupId: true },
  });
  if (!thread || !(await memberOf(deps.prisma, thread, payload.botId)))
    return skipped("not in the conversation");
  const stillHere = async () => {
    if (!(await memberOf(deps.prisma, thread, payload.botId)))
      throw new Error("The agent left this conversation.");
  };
  const active = await mailboxActive(
    { prisma: deps.prisma, connector: deps.connector },
    thread,
    payload,
    stillHere,
  ).catch((error: unknown) => {
    getLogger().warn("sending_mailbox.wait.read_failed", { ...payload, error: String(error) });
    return "unclear" as const;
  });
  if (active === undefined) return skipped("no mail connection");
  const originId = payload.originThreadId ?? thread.id;
  const originBotId = payload.originBotId ?? payload.botId;
  const origin =
    originId === thread.id
      ? thread
      : await deps.prisma.thread.findUnique({
          where: { id: originId },
          select: { id: true, spaceId: true, userId: true, botId: true, groupId: true },
        });
  if (
    !origin ||
    origin.userId !== thread.userId ||
    origin.spaceId !== thread.spaceId ||
    !(await memberOf(deps.prisma, origin, originBotId))
  )
    return skipped("origin left the account");
  if (active === "unclear") {
    const sessionId = await wakeMailbox(
      deps,
      origin,
      originBotId,
      sendingMailboxUnclearPrompt(payload.email),
      `sending-mailbox:${payload.email.trim().toLowerCase()}:unconfirmed`,
    );
    await deps.jobs.enqueue(
      sendingMailboxWaitJob(payload, new Date(now + SENDING_MAILBOX_POLL_MS)),
    );
    if (sessionId) await deps.events.wakeSessions([sessionId]);
    return;
  }
  if (!active) {
    await deps.jobs.enqueue(
      sendingMailboxWaitJob(payload, new Date(now + SENDING_MAILBOX_POLL_MS)),
    );
    return;
  }
  // One notice per mailbox and conversation: the session's wake key dedupes it across retries.
  const sessionId = await wakeMailbox(
    deps,
    origin,
    originBotId,
    sendingMailboxActivePrompt(payload.email),
    `sending-mailbox:${payload.email.trim().toLowerCase()}:active`,
  );
  if (!sessionId) return skipped("already told");
  getLogger().info("sending_mailbox.wait.woken", { ...payload, sessionId });
  await deps.events.wakeSessions([sessionId]);
}

async function wakeMailbox(
  deps: { prisma: PrismaClient },
  thread: { id: string; spaceId: string; userId: string },
  botId: string,
  text: string,
  wakeKey: string,
): Promise<string | null> {
  return deps.prisma.$transaction(async (tx) => {
    const submitted = await submitConversationWakeOnce(
      tx,
      { spaceId: thread.spaceId, userId: thread.userId, threadId: thread.id, botId },
      {
        kind: "followUp",
        trigger: "tool_background" satisfies RunTrigger,
        payload: { text, internal: true, wakeKey },
      },
    );
    return submitted?.sessionId ?? null;
  });
}

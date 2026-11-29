import { MessageBlock } from "@rakazo/contracts";
import {
  botMessageHopExhausted,
  nextBotMessageHop,
  recruitingBotKey,
  renderGroupMembersContext,
  waitingApprovalCards,
  waitingApprovalNote,
} from "@rakazo/core";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  IsolationError,
  lockOwnedGroup,
  type PrismaClient,
  submitConversationInput,
  touchGroupUpdatedAt,
  waitingCardBlocks,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { CHILD_JOB_REQUEST_NONCE } from "./child-jobs.js";
import type { ExecutorDeps } from "./executor.js";

export const NO_ROLE_HANDOFF =
  "Not handed off: this conversation has no role yet, so the sourcing teammate has nowhere to save the people it finds.";

/**
 * Gives a child job to a teammate in this same conversation (delegate_work in a group): a visible
 * hand-off, and the teammate's session gets the work. Its result comes back once through
 * child-jobs.ts, when nothing more runs here.
 */
export async function handoffToGroupBot(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
  groupId: string,
  input: {
    /** The teammate, by id or exact name. */
    agent: string;
    message: string;
    /** One delivery per request and teammate, whichever turn gives it. */
    deliveryKey: string;
  },
): Promise<{ error: string } | { ok: true; botId: string; given: string; alreadyGiven?: true }> {
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      try {
        await lockOwnedGroup(tx, run, groupId);
      } catch (error) {
        if (error instanceof IsolationError)
          return { error: "group is no longer available" } as const;
        throw error;
      }
      const [group, activeSource] = await Promise.all([
        tx.chatGroup.findFirst({
          where: { id: groupId, archivedAt: null, thread: { id: run.threadId } },
          include: {
            members: {
              where: { bot: { archivedAt: null } },
              include: { bot: { select: { id: true, name: true, spawnKey: true } } },
              orderBy: { createdAt: "asc" },
            },
          },
        }),
        tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            userId: run.userId,
            status: "running",
          },
          select: { id: true, sourceMessage: { select: { blocks: true } } },
        }),
      ]);
      if (!group || !activeSource) return { error: "source run is no longer active" } as const;
      if (!group.members.some((member) => member.bot.id === run.botId)) {
        return { error: "source bot is no longer a group member" } as const;
      }

      // A member's id or exact name (models sometimes pass a name where an id goes).
      const requested = input.agent.trim();
      const target =
        group.members.find((member) => member.bot.id === requested) ??
        group.members.find((member) => member.bot.name.toLowerCase() === requested.toLowerCase());
      if (!requested) return { error: "Pass agent: the teammate who owns the work." } as const;
      if (!target) return { error: "No member of this conversation has that name." } as const;
      const targetId = target.bot.id;
      if (targetId === run.botId) return { error: "cannot hand off to yourself" } as const;
      const deliveryKey = `${CHILD_JOB_REQUEST_NONCE}${input.deliveryKey}:${targetId}`;
      const existing = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: run.threadId, clientNonce: deliveryKey } },
        select: { id: true },
      });
      // This request was already given to that teammate; its input was submitted with it.
      if (existing)
        return {
          ok: true as const,
          botId: targetId,
          name: target.bot.name,
          replayed: true as const,
        };
      const targetKey = recruitingBotKey(target.bot);
      // A search stage saves people into the conversation's role; without one the sourcing
      // teammate has nowhere to put them, so the coordinator sets the role up first.
      const source = group.members.find((member) => member.bot.id === run.botId);
      if (source && recruitingBotKey(source.bot) === "main" && targetKey === "sourcer") {
        const thread = await tx.thread.findUnique({
          where: { id: run.threadId },
          select: { activeRecruitingRoleId: true },
        });
        if (!thread?.activeRecruitingRoleId) return { error: NO_ROLE_HANDOFF } as const;
      }

      let sourceBlocks: MessageBlock[] = [];
      if (activeSource.sourceMessage) {
        const parsedSource = MessageBlock.array().safeParse(activeSource.sourceMessage.blocks);
        if (!parsedSource.success) {
          return { error: "cannot verify the group handoff chain" } as const;
        }
        sourceBlocks = parsedSource.data;
      }
      const sourceHandoff = sourceBlocks.find(
        (block): block is Extract<MessageBlock, { kind: "handoff" }> => block.kind === "handoff",
      );
      // A returned stage may go back to its owner as a correction; anything else is a bounce.
      if (sourceHandoff?.fromBotId === targetId && !sourceHandoff.report) {
        return {
          error:
            "Not handed off: this stage came from that teammate, and a stage is not handed back to its sender.",
        } as const;
      }
      const hop = nextBotMessageHop(sourceHandoff?.hop);
      if (botMessageHopExhausted(hop)) {
        return {
          error:
            "group handoff limit reached for this chain; finish the current stage in the shared thread instead",
        } as const;
      }

      // The sender's words about a card are not its state: the next bot reads the cards' own record.
      const approvalNote = waitingApprovalNote(
        waitingApprovalCards(await waitingCardBlocks(tx, run.threadId)),
      );
      const text = approvalNote ? `${input.message}\n\n${approvalNote}` : input.message;
      const handoffBlock: MessageBlock = {
        kind: "handoff",
        fromBotId: run.botId,
        toBotId: targetId,
        text,
        hop,
        // Every child job returns to the agent that gave it.
        reportBack: true,
      };
      const message = await createThreadMessageInTransaction(tx, {
        threadId: run.threadId,
        role: "bot",
        blocks: [handoffBlock],
        botId: run.botId,
        runId: run.id,
        clientNonce: deliveryKey,
      });
      const submitted = await submitConversationInput(
        tx,
        { spaceId: run.spaceId, userId: run.userId, threadId: run.threadId, botId: targetId },
        {
          kind: "message",
          trigger: "follow_up",
          messageId: message.id,
          payload: { text, internal: true },
        },
      );
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        type: "group.handoff",
        runId: run.id,
        payload: {
          messageId: message.id,
          fromBotId: run.botId,
          toBotId: targetId,
          text: text,
        },
      });
      await touchGroupUpdatedAt(tx, groupId);
      return {
        ok: true as const,
        botId: targetId,
        name: target.bot.name,
        sessionId: submitted.sessionId,
        eventSeq: event.seq,
      };
    }),
  );
  if (committed.error !== undefined) return { error: committed.error };
  if (!committed.replayed) {
    await deps.events.notify(run.threadId, committed.eventSeq).catch((error) => {
      getLogger().error("group handoff realtime notification", error);
    });
    await deps.events.wakeSessions([committed.sessionId]);
  }
  return {
    ok: true as const,
    botId: committed.botId,
    given: committed.name,
    ...(committed.replayed ? { alreadyGiven: true as const } : {}),
  };
}

/** A delegator's turn that reads a teammate's finished stage may end silently. */
export function isQuietStageReport(
  trigger: string,
  blocks: readonly MessageBlock[] | undefined,
  botId: string,
): boolean {
  return (
    trigger === "follow_up" &&
    Boolean(
      blocks?.some(
        (block) =>
          block.kind === "handoff" && block.toBotId === botId && block.report === "completed",
      ),
    )
  );
}

export async function loadGroupContext(
  prisma: PrismaClient,
  groupId: string,
  self: { id: string; name: string },
): Promise<string | undefined> {
  const group = await prisma.chatGroup.findUnique({
    where: { id: groupId },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: {
          bot: {
            select: {
              id: true,
              name: true,
              spawnKey: true,
              title: true,
              description: true,
              mcpServers: {
                where: { server: { enabled: true } },
                select: {
                  allowAllTools: true,
                  allowedTools: true,
                  server: { select: { name: true, description: true } },
                },
                orderBy: { createdAt: "asc" },
              },
            },
          },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group) return undefined;
  return renderGroupMembersContext(
    group.name,
    group.members.map(({ bot: { mcpServers, spawnKey: _spawnKey, ...bot } }) => ({
      ...bot,
      // Read from the bot's real service assignments, so the roster never drifts from them.
      capabilities: mcpServers.map(({ server, allowAllTools, allowedTools }) => {
        const tools =
          !allowAllTools && Array.isArray(allowedTools)
            ? allowedTools.filter((tool): tool is string => typeof tool === "string")
            : [];
        const about = server.description
          .trim()
          .split(/(?<=\.)\s/)[0]
          ?.slice(0, 120);
        return `${server.name}${about ? ` (${about})` : ""}${tools.length ? `: ${tools.join(", ")}` : ""}`;
      }),
    })),
    self,
  );
}

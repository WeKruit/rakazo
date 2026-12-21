import type { Actor, Bot, BotSection, MessageBlock, SpaceBot } from "@rakazo/contracts";
import { BOT_COLORS, disabledBuiltinToolSet, RecruitingClientCompanyChangeSchema } from "@rakazo/contracts";
import { BACKGROUND_RUN_TRIGGERS, isBackgroundRunTrigger, recruitingLinkedinCompanyUrl, userVisibleMessages } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { ComputerMode } from "@rakazo/db";
import { ensureComputerRecord, parseComputerMode } from "@rakazo/db";
import { createThreadMessageInTransaction } from "@rakazo/db";
import { BotSectionNameConflictError, IsolationError } from "@rakazo/db";
import { lockSpaceForContentCreation } from "../conversations/spaces.js";
import {
  activeRunSelection,
  latestThreadBotRuns,
  latestThreadMessages,
  previewFromBlocks,
} from "@rakazo/db";
import { withTransactionRetry } from "@rakazo/db";

/** Newest messages loaded for sidebar preview; enough to skip a short peer-run tail. */
const SIDEBAR_PREVIEW_MESSAGE_WINDOW = 16;

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function isSpawnKeyConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const target = (error as { meta?: { target?: string[] | string } }).meta?.target;
  if (target == null) return true;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some((field) => field === "spawnKey" || field.includes("spawnKey"));
}

function rosterRunErrorId(
  latestRun: { id: string; status: string } | undefined,
  activeRun: { status: string } | undefined,
): string | null {
  if (
    latestRun?.status !== "failed" ||
    activeRun?.status === "waiting_input" ||
    activeRun?.status === "waiting_takeover"
  ) {
    return null;
  }
  return latestRun.id;
}

function mapBot(
  bot: {
    id: string;
    spaceId: string;
    name: string;
    title: string;
    description: string;
    instructions: string;
    color: string;
    notifyOnFinish: boolean;
    pinned: boolean;
    sectionId: string | null;
    archivedAt: Date | null;
    parentBotId: string | null;
    memoryScope: string | null;
    createdAt: Date;
    updatedAt: Date;
    thread: { id: string; unread: boolean } | null;
    computer: { scope: string } | null;
    voiceId?: string | null;
    autoSpeak?: boolean;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
    teamChatAmbientEnabled?: boolean;
    teamChatRules?: string;
    disabledBuiltinTools?: string[];
    webhookSecretId?: string | null;
    spawnKey?: string | null;
  },
  preview = "",
  status = "idle",
  runErrorId: string | null = null,
): Bot {
  if (!bot.thread) {
    throw new IsolationError("Bot is missing its thread");
  }
  return {
    id: bot.id,
    spaceId: bot.spaceId,
    name: bot.name,
    title: bot.title,
    description: bot.description,
    instructions: bot.instructions,
    color: bot.color,
    notifyOnFinish: bot.notifyOnFinish,
    pinned: bot.pinned,
    sectionId: bot.sectionId,
    archivedAt: bot.archivedAt?.toISOString() ?? null,
    unread: bot.thread.unread,
    parentBotId: bot.parentBotId,
    memoryScope: bot.memoryScope as "isolated" | "shared" | null,
    threadId: bot.thread.id,
    preview,
    status,
    runErrorId,
    computerMode: bot.computer ? parseComputerMode(bot.computer.scope) : "team",
    createdAt: bot.createdAt.toISOString(),
    updatedAt: bot.updatedAt.toISOString(),
    voiceId: bot.voiceId ?? null,
    autoSpeak: bot.autoSpeak ?? false,
    modelProvider: bot.modelProvider ?? null,
    modelId: bot.modelId ?? null,
    thinkingLevel: (bot.thinkingLevel as Bot["thinkingLevel"]) ?? null,
    teamChatAmbientEnabled: bot.teamChatAmbientEnabled ?? false,
    teamChatRules: bot.teamChatRules ?? "",
    // Older rows may name tools since merged or retired: shown, and saved back, as current tools.
    disabledBuiltinTools: [...disabledBuiltinToolSet(bot.disabledBuiltinTools ?? [])],
    webhookConfigured: Boolean(bot.webhookSecretId),
    spawnKey: bot.spawnKey ?? null,
  };
}

export async function createBotInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: {
    name: string;
    title: string;
    description: string;
    instructions: string;
    notifyOnFinish: boolean;
    color: string;
    parentBotId?: string | null;
    computerMode?: ComputerMode;
    spawnKey?: string;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
    disabledBuiltinTools?: string[];
    initialMessage?: { role: "user" | "bot" | "system"; blocks: MessageBlock[]; runId?: string };
  },
  kind: string,
) {
  await lockSpaceForContentCreation(tx, {
    spaceId: actor.spaceId,
    userId: actor.userId,
  });
  const positions = await tx.bot.aggregate({
    where: { spaceId: actor.spaceId, userId: actor.userId },
    _max: { position: true },
  });
  const teamComputer = await ensureComputerRecord(tx, {
    mode: "team",
    spaceId: actor.spaceId,
    userId: actor.userId,
    kind,
  });
  const created = await tx.bot.create({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      name: input.name,
      title: input.title,
      description: input.description,
      instructions: input.instructions,
      notifyOnFinish: input.notifyOnFinish,
      color: input.color,
      position: (positions._max.position ?? -1) + 1,
      parentBotId: input.parentBotId ?? null,
      computerId: teamComputer.id,
      spawnKey: input.spawnKey,
      modelProvider: input.modelProvider ?? null,
      modelId: input.modelId ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      disabledBuiltinTools: input.disabledBuiltinTools ?? [],
    },
  });
  const thread = await tx.thread.create({
    data: {
      spaceId: actor.spaceId,
      botId: created.id,
      userId: actor.userId,
    },
  });
  if (input.initialMessage) {
    await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      ...input.initialMessage,
    });
  }
  if (input.computerMode === "dedicated") {
    const dedicated = await ensureComputerRecord(tx, {
      mode: "dedicated",
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: created.id,
      kind,
    });
    await tx.bot.update({ where: { id: created.id }, data: { computerId: dedicated.id } });
  }
  await tx.memoryDocument.create({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: created.id,
      scope: "bot",
      path: "MEMORY.md",
      content: `# ${input.name}\n\n`,
    },
  });
  return tx.bot.findFirstOrThrow({
    where: { id: created.id },
    include: { thread: true, computer: true },
  });
}

/** A web address without scheme, "www." or trailing slash, so one company's links compare equal. */
export function siteKey(url: string | null) {
  if (!url) return null;
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

/** Share one scoped filing path between manual moves and atomic role creation. */
export async function createBotSectionInTransaction(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { botId?: string; groupId?: string; name: string; opening?: { clientUrl?: string } },
) {
  const target = input.botId
    ? await tx.bot.findFirst({
        where: {
          id: input.botId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
        },
        select: { id: true },
      })
    : await tx.chatGroup.findFirst({
        where: {
          id: input.groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
        },
        select: { id: true },
      });
  if (!target) throw new IsolationError();

  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const clientUrl = input.opening?.clientUrl;
  const linkedinUrl = recruitingLinkedinCompanyUrl(clientUrl);
  const matches = await tx.botSection.findMany({
    where: { ...owner, name: { equals: input.name, mode: "insensitive" } },
    select: {
      name: true,
      recruitingClientCompany: clientUrl
        ? { select: { spaceId: true, userId: true, website: true, linkedinUrl: true } }
        : false,
    },
  });
  let name = matches[0]?.name ?? input.name;
  if (input.opening && matches.length) {
    // Spelling alone cannot disambiguate an automatic filing.
    if (clientUrl) {
      const key = siteKey(linkedinUrl ?? clientUrl);
      const identified = matches.filter(({ recruitingClientCompany: company }) =>
        company && company.spaceId === owner.spaceId && company.userId === owner.userId &&
        (siteKey(company.website) === key || siteKey(recruitingLinkedinCompanyUrl(company.linkedinUrl)) === key),
      );
      if (identified.length !== 1) throw new BotSectionNameConflictError();
      name = identified[0]!.name;
    } else if (matches.length > 1) throw new BotSectionNameConflictError();
  } else if (matches.length > 1) {
    // Manual moves can select the exact spelling of a legacy client.
    if (!matches.some(match => match.name === input.name)) throw new BotSectionNameConflictError();
    name = input.name;
  }
  const aggregate = await tx.botSection.aggregate({
    where: { spaceId: actor.spaceId, userId: actor.userId },
    _max: { position: true },
  });
  const created = await tx.botSection.createMany({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      name,
      position: (aggregate._max.position ?? -1) + 1,
    },
    skipDuplicates: true,
  });
  const section = await tx.botSection.findUniqueOrThrow({
    where: {
      spaceId_userId_name: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name,
      },
    },
  });
  if (clientUrl && created.count) {
    const identity = RecruitingClientCompanyChangeSchema.parse(linkedinUrl ? { linkedinUrl } : { website: clientUrl });
    await tx.recruitingClientCompany.create({ data: { ...owner, sectionId: section.id, ...identity } });
  }
  if (input.botId) {
    await tx.bot.update({ where: { id: target.id }, data: { sectionId: section.id } });
  } else {
    await tx.chatGroup.update({
      where: { id: target.id },
      data: { sectionId: section.id },
    });
  }
  return {
    id: section.id,
    name: section.name,
    position: section.position,
    createdAt: section.createdAt.toISOString(),
    updatedAt: section.updatedAt.toISOString(),
  } satisfies BotSection;
}

export function createRepos(prisma: PrismaClient) {
  async function listBotSectionsForSpaces(
    actor: Actor,
    spaceIds: string[],
    page?: { offset: number },
  ): Promise<Array<BotSection & { spaceId: string }>> {
    if (spaceIds.length === 0) return [];
    const sections = await prisma.botSection.findMany({
      ...(page ? { take: 200, skip: page.offset } : {}),
      where: { spaceId: { in: spaceIds }, userId: actor.userId },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    return sections.map((section) => ({
      id: section.id,
      spaceId: section.spaceId,
      name: section.name,
      position: section.position,
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    }));
  }

  async function listSpaceBotsForSpaces(
    actor: Actor,
    spaceIds: string[],
    page?: { offset: number },
  ): Promise<SpaceBot[]> {
    if (spaceIds.length === 0) return [];
    const bots = await prisma.bot.findMany({
      ...(page ? { take: 200, skip: page.offset } : {}),
      where: {
        spaceId: { in: spaceIds },
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        name: true,
        title: true,
        color: true,
        notifyOnFinish: true,
        pinned: true,
        sectionId: true,
        updatedAt: true,
        parentBotId: true,
        thread: { select: { id: true, unread: true } },
        runs: activeRunSelection,
      },
      orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    const threadIds = bots.flatMap((bot) => (bot.thread ? [bot.thread.id] : []));
    const [latestMessages, latestRuns] = await Promise.all([
      latestThreadMessages(prisma, threadIds, { take: 1 }),
      latestThreadBotRuns(prisma, threadIds),
    ]);
    return bots.map((bot) => {
      if (!bot.thread) throw new IsolationError("Bot is missing its thread");
      return {
        id: bot.id,
        spaceId: bot.spaceId,
        name: bot.name,
        title: bot.title,
        color: bot.color,
        notifyOnFinish: bot.notifyOnFinish,
        pinned: bot.pinned,
        sectionId: bot.sectionId,
        unread: bot.thread.unread,
        parentBotId: bot.parentBotId,
        preview: previewFromBlocks(latestMessages.get(bot.thread.id)?.[0]?.blocks),
        status: bot.runs[0]?.status ?? "idle",
        runErrorId: rosterRunErrorId(latestRuns.get(bot.thread.id), bot.runs[0]),
        updatedAt: bot.updatedAt.toISOString(),
      };
    });
  }

  return {
    async listBotSections(actor: Actor): Promise<BotSection[]> {
      return listBotSectionsForSpaces(actor, [actor.spaceId]);
    },

    listBotSectionsForSpaces,

    /** Puts a chat or role under a client, reusing the client of the same name in any letter case. */
    async createBotSection(
      actor: Pick<Actor, "spaceId" | "userId">,
      input: { botId?: string; groupId?: string; name: string },
    ) {
      return prisma.$transaction((tx) => createBotSectionInTransaction(tx, actor, input));
    },

    async updateBotSection(actor: Actor, input: { sectionId: string; name: string }) {
      const existing = await prisma.botSection.findFirst({
        where: {
          id: input.sectionId,
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      });
      if (!existing) throw new IsolationError();
      if (existing.name === input.name) {
        return {
          id: existing.id,
          name: existing.name,
          position: existing.position,
          createdAt: existing.createdAt.toISOString(),
          updatedAt: existing.updatedAt.toISOString(),
        } satisfies BotSection;
      }
      try {
        const section = await prisma.botSection.update({
          where: { id: existing.id },
          data: { name: input.name },
        });
        return {
          id: section.id,
          name: section.name,
          position: section.position,
          createdAt: section.createdAt.toISOString(),
          updatedAt: section.updatedAt.toISOString(),
        } satisfies BotSection;
      } catch (error) {
        if (isUniqueViolation(error)) throw new BotSectionNameConflictError();
        throw error;
      }
    },

    async listBots(
      actor: Actor,
      options: { archived?: boolean; offset?: number; limit?: number } = {},
    ): Promise<Bot[]> {
      const bots = await prisma.bot.findMany({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: options.archived ? { not: null } : null,
        },
        include: {
          thread: true,
          runs: activeRunSelection,
          computer: { select: { scope: true } },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        ...(options.limit === undefined
          ? {}
          : { take: Math.min(200, Math.max(1, options.limit)), skip: options.offset ?? 0 }),
      });
      const threadIds = bots.flatMap((bot) => (bot.thread ? [bot.thread.id] : []));
      const [latestMessages, latestRuns] = await Promise.all([
        latestThreadMessages(prisma, threadIds, { take: SIDEBAR_PREVIEW_MESSAGE_WINDOW }),
        latestThreadBotRuns(prisma, threadIds),
      ]);
      const candidateRunIds = [
        ...new Set(
          bots.flatMap((bot) =>
            (latestMessages.get(bot.thread?.id ?? "") ?? []).flatMap((message) =>
              message.runId ? [message.runId] : [],
            ),
          ),
        ),
      ];
      const checkedRunIds = new Set<string>();
      const peerRunIds = new Set<string>();
      const backgroundRunIds = new Set<string>();
      const classifyRunIds = async (ids: string[]) => {
        const missing = ids.filter((id) => !checkedRunIds.has(id));
        if (missing.length === 0) return;
        const rows = await prisma.run.findMany({
          where: {
            id: { in: missing },
            trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] },
          },
          select: { id: true, trigger: true },
        });
        for (const row of rows) {
          if (isBackgroundRunTrigger(row.trigger)) backgroundRunIds.add(row.id);
          else peerRunIds.add(row.id);
        }
        for (const id of missing) checkedRunIds.add(id);
      };
      await classifyRunIds(candidateRunIds);
      return Promise.all(
        bots.map(async (bot) => {
          let messages: Array<{ seq: number; blocks: unknown; runId: string | null }> =
            latestMessages.get(bot.thread?.id ?? "") ?? [];
          let preview = "";
          for (let attempt = 0; attempt < 5; attempt++) {
            const windowRunIds = [
              ...new Set(messages.flatMap((message) => (message.runId ? [message.runId] : []))),
            ].filter((runId) => !checkedRunIds.has(runId));
            if (windowRunIds.length > 0) {
              await classifyRunIds(windowRunIds);
            }
            const visible = userVisibleMessages(
              messages.map((message) => ({
                ...message,
                blocks: message.blocks as MessageBlock[],
                runId: message.runId ?? undefined,
              })),
              {
                knownPeerRunIds: peerRunIds,
                backgroundRunIds,
                includeDelegatedReplyText: false,
              },
            );
            preview = previewFromBlocks(visible[0]?.blocks);
            if (preview || messages.length === 0 || !bot.thread || attempt === 4) break;
            const oldest = messages[messages.length - 1];
            if (!oldest) break;
            messages = await prisma.message.findMany({
              where: { threadId: bot.thread.id, seq: { lt: oldest.seq } },
              orderBy: { seq: "desc" },
              take: SIDEBAR_PREVIEW_MESSAGE_WINDOW,
            });
            if (messages.length === 0) break;
          }
          return mapBot(
            bot,
            preview,
            bot.runs[0]?.status ?? "idle",
            rosterRunErrorId(bot.thread ? latestRuns.get(bot.thread.id) : undefined, bot.runs[0]),
          );
        }),
      );
    },

    listSpaceBotsForSpaces,

    async getBot(actor: Actor, botId: string, options: { includeArchived?: boolean } = {}) {
      const bot = await prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: { thread: true, computer: true },
      });
      if (!bot) throw new IsolationError();
      return bot;
    },

    async createBot(
      actor: Actor,
      input: {
        name: string;
        title: string;
        description: string;
        instructions: string;
        notifyOnFinish: boolean;
        color?: string;
        parentBotId?: string | null;
        computerMode?: ComputerMode;
        spawnKey?: string;
        modelProvider?: string | null;
        modelId?: string | null;
        thinkingLevel?: string | null;
        disabledBuiltinTools?: string[];
        initialMessage?: {
          role: "user" | "bot" | "system";
          blocks: MessageBlock[];
          runId?: string;
        };
      },
    ): Promise<Bot> {
      let color = input.color;
      if (color === undefined) {
        const count = await prisma.bot.count({
          where: { spaceId: actor.spaceId, userId: actor.userId },
        });
        color = BOT_COLORS[count % BOT_COLORS.length] ?? BOT_COLORS[0];
      }
      let modelProvider = input.modelProvider ?? null;
      let modelId = input.modelId ?? null;
      let thinkingLevel = input.thinkingLevel ?? null;
      let disabledBuiltinTools = input.disabledBuiltinTools ?? [];
      if (input.parentBotId) {
        const parent = await prisma.bot.findFirst({
          where: {
            id: input.parentBotId,
            spaceId: actor.spaceId,
            userId: actor.userId,
          },
        });
        if (!parent) throw new IsolationError();
        if (!modelId) {
          modelProvider = parent.modelProvider ?? null;
          modelId = parent.modelId ?? null;
        }
        if (thinkingLevel == null) thinkingLevel = parent.thinkingLevel ?? null;
        if (input.disabledBuiltinTools === undefined) {
          disabledBuiltinTools = parent.disabledBuiltinTools;
        }
      }
      const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
      const envKind = process.env.SANDBOX_PROVIDER ?? "docker";
      const kind =
        envKind === "docker" && settings?.computerHost === "this-mac" ? "desktop" : envKind;
      const insertBot = () =>
        prisma.$transaction((tx) =>
          createBotInTransaction(
            tx,
            actor,
            {
              ...input,
              color,
              modelProvider,
              modelId,
              thinkingLevel,
              disabledBuiltinTools,
            },
            kind,
          ),
        );

      const findBySpawnKey = async () => {
        if (!input.spawnKey) return null;
        return prisma.bot.findUnique({
          where: {
            spaceId_spawnKey: {
              spaceId: actor.spaceId,
              spawnKey: input.spawnKey,
            },
          },
          include: { thread: true, computer: true },
        });
      };

      let bot: Awaited<ReturnType<typeof insertBot>>;
      try {
        bot = await insertBot();
      } catch (error) {
        if (!input.spawnKey || !isSpawnKeyConflict(error)) throw error;
        const existing = await findBySpawnKey();
        if (!existing || existing.userId !== actor.userId) throw error;
        if (!existing.archivedAt) {
          bot = existing;
        } else {
          // Free the key from the archived bot so empty-space onboarding
          // creates a fresh first bot (stale thread/runtime must not return).
          await prisma.bot.update({
            where: { id: existing.id },
            data: { spawnKey: null },
          });
          try {
            bot = await insertBot();
          } catch (retryError) {
            if (!isSpawnKeyConflict(retryError)) throw retryError;
            const winner = await findBySpawnKey();
            if (!winner || winner.userId !== actor.userId || winner.archivedAt) throw retryError;
            bot = winner;
          }
        }
      }
      return mapBot(bot);
    },

    async reorderBots(actor: Actor, botIds: string[]): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const bots = await tx.bot.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
          },
          select: { id: true },
        });
        const existing = new Set(bots.map((bot) => bot.id));
        if (existing.size !== botIds.length || botIds.some((id) => !existing.has(id))) {
          throw new IsolationError();
        }
        // ponytail: rosters are small; switch to one SQL CASE update only if this becomes hot.
        await Promise.all(
          botIds.map((id, position) => tx.bot.update({ where: { id }, data: { position } })),
        );
      });
    },

    async setBotComputer(actor: Actor, botId: string, mode: ComputerMode): Promise<Bot> {
      const bot = await prisma.bot.findFirst({
        where: { id: botId, spaceId: actor.spaceId, userId: actor.userId },
        include: { computer: true },
      });
      if (!bot?.computer) throw new IsolationError();
      const kind = bot.computer.kind;
      // Keep ensure + bot link in one transaction so a capped quota lock covers
      // both steps (a computer row alone does not count until a live bot refs it).
      const updated = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          const computer = await ensureComputerRecord(tx, {
            mode,
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId,
            kind,
          });
          return tx.bot.update({
            where: { id: botId },
            data: { computerId: computer.id },
            include: { thread: true, computer: true },
          });
        }),
      );
      return mapBot(updated);
    },
  };
}

import type { MessageBlock } from "@rakazo/contracts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  isAttachmentImageMimeType,
} from "@rakazo/contracts";
import { createSpaceForMember, InvalidSpaceNameError, SpaceLimitError } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { attachedImageArtifactIds, resolveUpdateBotAvatar } from "@rakazo/adapters/modules/bot-avatar";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { archiveSpawnedBot, spawnBot } from "@rakazo/adapters/modules/child-bots";
import { completionEmailTool, recordCompletionEmailChoice } from "@rakazo/adapters/modules/completion-email";
import { publishMessage } from "../../runtime/run-projection.js";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// Spaces, spawned bots, this bot's own profile and the completion email (moved from the executor
// closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function botAdminTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("create_space"), "internal", async (args, call) => {
      const { deps } = services;
      const { run } = await services.operation(call);
      try {
        const space = await createSpaceForMember(deps.prisma, {
          currentSpaceId: run.spaceId,
          userId: run.userId,
          name: String(args.name ?? ""),
        });
        return { ok: true, spaceId: space.id, name: space.name };
      } catch (error) {
        if (error instanceof SpaceLimitError || error instanceof InvalidSpaceNameError) {
          return { error: error.message };
        }
        throw error;
      }
    }),
    defineBuiltin(tool("spawn_bot"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot, thread } = await services.operation(call);
      const computerModeArg = args.computer_mode;
      let computerMode: "team" | "dedicated" | undefined;
      if (computerModeArg != null && computerModeArg !== "") {
        const value = String(computerModeArg);
        if (value !== "team" && value !== "dedicated") {
          return {
            error: 'computer_mode must be "team" or "dedicated".',
          };
        }
        computerMode = value;
      }
      const spawned = await spawnBot(deps, {
        spawnedBy: {
          id: bot.id,
          name: bot.name,
          spaceId: bot.spaceId,
          userId: run.userId,
        },
        runId: run.id,
        spawnKey: call.invocationId,
        name: String(args.name ?? ""),
        title: args.title ? String(args.title) : undefined,
        instructions: args.instructions ? String(args.instructions) : undefined,
        prompt: args.prompt ? String(args.prompt) : undefined,
        computerMode,
      });
      if ("error" in spawned) return spawned;
      try {
        await publishMessage(deps, run, "bot", [
          {
            kind: "child_bot",
            botId: spawned.botId,
            name: spawned.name,
            title: spawned.title,
            status: "created",
          },
        ]);
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          type: "bot.spawned",
          payload: { childBotId: spawned.botId, name: spawned.name },
        });
      } catch (error) {
        getLogger().error("spawned bot notification", error);
      }
      return spawned;
    }),
    defineBuiltin(completionEmailTool, "internal", async (args, call) => {
      const { deps } = services;
      const { run, thread } = await services.operation(call);
      return await recordCompletionEmailChoice(
        deps.prisma,
        { spaceId: run.spaceId, userId: run.userId },
        thread.id,
        args,
      );
    }),
    defineBuiltin(tool("update_bot"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot, thread, context } = await services.operation(call);
      const parsed = parseUpdateBotPatch(args);
      if ("error" in parsed) return parsed;
      const patch = parsed.patch;
      const wantsImage = args.artifact_id !== undefined || args.use_attached_image === true;
      let sourceImageArtifactIds: string[] = [];
      if (wantsImage && run.sourceMessageId) {
        const source = await deps.prisma.message.findUnique({
          where: { id: run.sourceMessageId },
          select: { blocks: true, threadId: true },
        });
        if (source?.threadId === thread.id) {
          sourceImageArtifactIds = attachedImageArtifactIds(source.blocks as MessageBlock[]);
        }
      }
      const avatar = await resolveUpdateBotAvatar({
        color: args.color,
        artifactId: args.artifact_id,
        useAttachedImage: args.use_attached_image,
        sourceImageArtifactIds,
        loadArtifact: async (id) => {
          if (!deps.artifacts) return null;
          const row = await deps.prisma.artifact.findFirst({
            where: { id, spaceId: run.spaceId, userId: run.userId },
            select: { mimeType: true, storageKey: true },
          });
          if (!row || !isAttachmentImageMimeType(row.mimeType)) return null;
          try {
            return await deps.artifacts.get(row.storageKey, context);
          } catch {
            return null;
          }
        },
      });
      if ("error" in avatar && avatar.error !== "missing") {
        return { error: avatar.error };
      }
      if ("color" in avatar) patch.color = avatar.color;
      if (Object.keys(patch).length === 0) {
        return {
          error:
            "Provide at least one of name, title, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
        };
      }
      const updated = await deps.prisma.bot.update({
        where: { id: bot.id },
        data: patch,
        select: {
          id: true,
          name: true,
          title: true,
          description: true,
          color: true,
          notifyOnFinish: true,
        },
      });
      try {
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          type: "bot.updated",
          payload: {
            botId: updated.id,
            name: updated.name,
            title: updated.title,
            description: updated.description,
          },
        });
      } catch (error) {
        getLogger().error("bot.updated notification", error);
      }
      return {
        ok: true,
        botId: updated.id,
        name: updated.name,
        title: updated.title,
        description: updated.description,
        avatar: updated.color.startsWith("data:image/") ? "image" : updated.color,
        notifyOnFinish: updated.notifyOnFinish,
      };
    }),
    defineBuiltin(tool("archive_bot"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot, thread, context } = await services.operation(call);
      const archived = await archiveSpawnedBot(
        deps,
        {
          spawnedByBotId: bot.id,
          userId: run.userId,
          spaceId: run.spaceId,
          confirmName: String(args.confirm_name ?? args.confirmName ?? ""),
          botId: args.bot_id ? String(args.bot_id) : args.botId ? String(args.botId) : undefined,
        },
        context,
      );
      if ("error" in archived) return archived;

      try {
        await publishMessage(deps, run, "bot", [
          {
            kind: "child_bot",
            botId: archived.botId,
            name: archived.name,
            status: "archived",
          },
        ]);
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          type: "bot.archived",
          payload: { childBotId: archived.botId, name: archived.name },
        });
      } catch (error) {
        getLogger().error("archived bot notification", error);
      }
      return archived;
    }),
  ];
}

type UpdateBotPatch = {
  name?: string;
  title?: string;
  description?: string;
  color?: string;
  notifyOnFinish?: boolean;
};

function hasUpdateBotAvatarArgs(args: Record<string, unknown>): boolean {
  return (
    args.color !== undefined || args.artifact_id !== undefined || args.use_attached_image === true
  );
}

export function parseUpdateBotPatch(
  args: Record<string, unknown>,
): { error: string } | { patch: UpdateBotPatch } {
  const patch: UpdateBotPatch = {};
  if (args.name !== undefined) patch.name = String(args.name);
  if (args.title !== undefined) patch.title = String(args.title);
  if (args.description !== undefined) patch.description = String(args.description);
  const notifyRaw = args.notifyOnFinish !== undefined ? args.notifyOnFinish : args.notify_on_finish;
  if (notifyRaw !== undefined) {
    if (typeof notifyRaw !== "boolean") {
      return { error: "notifyOnFinish must be true or false." };
    }
    patch.notifyOnFinish = notifyRaw;
  }
  if (Object.keys(patch).length === 0 && !hasUpdateBotAvatarArgs(args)) {
    return {
      error:
        "Provide at least one of name, title, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
    };
  }
  if (patch.name !== undefined) {
    const nextName = patch.name.trim();
    if (!nextName) return { error: "name cannot be empty." };
    if (nextName.length > BOT_NAME_MAX_LENGTH) {
      return {
        error: `name must be at most ${BOT_NAME_MAX_LENGTH} characters.`,
      };
    }
    patch.name = nextName;
  }
  if (patch.title !== undefined) {
    const nextTitle = patch.title.trim();
    if (nextTitle.length > BOT_TITLE_MAX_LENGTH) {
      return {
        error: `title must be at most ${BOT_TITLE_MAX_LENGTH} characters.`,
      };
    }
    patch.title = nextTitle;
  }
  if (patch.description !== undefined) {
    const nextDescription = patch.description.trim();
    if (nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return {
        error: `description must be at most ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      };
    }
    patch.description = nextDescription;
  }
  return { patch };
}

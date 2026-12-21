import { ByteLimitError } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import {
  attachmentExtensionForMimeType,
  inferAttachmentMimeType,
  redactSecrets,
} from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { roleMessageTextBlocks } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import { skillNameAtLocation } from "@rakazo/adapters/modules/agent-skills";
import { readActorArtifact, roleArtifactAccess } from "@rakazo/adapters/modules/artifact-read";
import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import { displayBotWorkspacePath, resolveBotWorkspacePath } from "@rakazo/adapters/modules/computer-support";
import type { PlotSpec } from "@rakazo/adapters/modules/plot-tool";
import {
  assertPlotDataWithinLimits,
  PLOT_TOOL_GUIDE,
  parsePlotData,
  plotSvgToPng,
  renderPlotSpecToSvg,
  searchChartCatalog,
} from "@rakazo/adapters/modules/plot-tool";
import { renderRoleDocumentPdf } from "@rakazo/adapters/modules/recruiting/roles/role-document-pdf";
import { skillFileFromTool } from "@rakazo/adapters/modules/skill-tools";
import { attachWorkspaceFileToThread, selectMessageText } from "@rakazo/adapters/modules/thread-artifacts";
import { textContentArg } from "@rakazo/adapters/modules/tool-text";
import { publishMessage } from "../../runtime/run-projection.js";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";
import { recordComputerAction, registerWorkspaceFile } from "./workspace.js";

// Files in the bot's workspace: list, read, write, attach and charts (moved from the executor
// closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);
const MAX_MODEL_FILE_BYTES = 250_000;

export function fileTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("list_files"), "read", async (args, call) => {
      const { deps } = services;
      const { bot, context, computer } = await services.operation(call);
      const requestedPath = String(args.path ?? "");
      const entries = await deps.sandbox.listFiles(
        await computer.get(),
        resolveBotWorkspacePath(computer.mode, bot.id, requestedPath),
        context,
      );
      return {
        path: requestedPath,
        entries: entries.map((entry) => ({
          ...entry,
          path: displayBotWorkspacePath(computer.mode, bot.id, requestedPath, entry.path),
        })),
      };
    }),
    defineBuiltin(tool("read_file"), "read", async (args, call) => {
      const { deps } = services;
      const { run, bot, context, secrets, computer } = await services.operation(call);
      const filePath = String(args.path ?? "");
      const listedSkill = await skillFileFromTool(
        deps.prisma,
        { spaceId: run.spaceId, userId: run.userId, botId: bot.id, threadId: run.threadId },
        filePath,
      );
      if (listedSkill) return listedSkill;
      if (skillNameAtLocation(filePath))
        return { error: "Skill unavailable in this conversation." };
      const storedPath = resolveBotWorkspacePath(computer.mode, bot.id, filePath);
      let bytes: Uint8Array;
      try {
        bytes = await deps.sandbox.readFile(await computer.get(), storedPath, context, {
          maxBytes: MAX_MODEL_FILE_BYTES,
        });
      } catch (error) {
        if (error instanceof ByteLimitError) {
          return {
            error: "file is too large for model context",
            path: filePath,
          };
        }
        throw error;
      }
      if (bytes.byteLength > MAX_MODEL_FILE_BYTES) {
        return {
          error: "file is too large for model context",
          path: filePath,
          size: bytes.byteLength,
        };
      }
      try {
        return {
          path: filePath,
          content: redactSecrets(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            secrets.values,
          ),
        };
      } catch {
        return {
          error: "file is not UTF-8 text; use open_path to inspect it",
          path: filePath,
        };
      }
    }),
    defineBuiltin(tool("write_file"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run, bot, context, computer, thread } = env;
      let original: Awaited<ReturnType<typeof readActorArtifact>> | undefined;
      if (typeof args.artifactId === "string") {
        const artifactId = args.artifactId;
        if (!deps.artifacts) return { error: "Artifact storage is unavailable." };
        try {
          original = await readActorArtifact(
            { prisma: deps.prisma, artifacts: deps.artifacts },
            { spaceId: run.spaceId, userId: run.userId },
            { artifactId, ...(thread.activeRecruitingRoleId ? { authorize: (file) => roleArtifactAccess(deps.prisma, run, thread)(file, artifactId) } : {}) },
          );
        } catch (error) {
          return {
            error:
              error instanceof IsolationError
                ? "Artifact is unavailable."
                : "Saved artifact could not be read or verified.",
          };
        }
        if (original.bytes.byteLength > ATTACHMENT_MAX_BYTES)
          return {
            error: "Artifact exceeds the 10 MiB file limit.",
          };
      }
      const filePath = String(
        args.path ??
          (original
            ? `attachments/${original.row.id}${attachmentExtensionForMimeType(original.row.mimeType)}`
            : "notes/result.txt"),
      );
      const content = original?.bytes ?? new TextEncoder().encode(textContentArg(args.content, ""));
      computer.markDirty();
      try {
        await deps.sandbox.writeFile(
          await computer.get(),
          {
            path: resolveBotWorkspacePath(computer.mode, bot.id, filePath),
            content,
          },
          context,
        );
      } catch (error) {
        await recordComputerAction(services, call, env, "write_file", filePath, {
          error: error instanceof Error ? error.message : "could not write file",
        });
        throw error;
      }
      await recordComputerAction(services, call, env, "write_file", filePath, {
        bytes: content.byteLength,
      });
      // A written SKILL.md or .mcp.json takes effect now, through the same paths as the tools.
      const registered = original
        ? {}
        : await registerWorkspaceFile(services, call, filePath, textContentArg(args.content, ""));
      return {
        ...registered,
        ok: true,
        path: filePath,
        ...(original
          ? {
              artifactId: original.row.id,
              version: original.row.version,
              sha256: original.row.hash,
            }
          : {}),
      };
    }),
    defineBuiltin(tool("render_plot"), "internal", async (args, call) => {
      const { deps } = services;
      const { run, bot, context, computer } = await services.operation(call);
      if (args.charts !== undefined) {
        const query = typeof args.charts === "string" ? args.charts : undefined;
        return {
          charts: searchChartCatalog(query),
          note: "Each spec is a complete runnable example: substitute your rows and column names, then call render_plot with it.",
        };
      }
      if (args.help === true || !args.spec || typeof args.spec !== "object") {
        return { guide: PLOT_TOOL_GUIDE };
      }
      try {
        let rows = Array.isArray(args.data) ? (args.data as unknown[]) : undefined;
        const dataPath =
          typeof args.data_path === "string" && args.data_path ? args.data_path : undefined;
        if (!rows && dataPath) {
          const bytes = await deps.sandbox.readFile(
            await computer.get(),
            resolveBotWorkspacePath(computer.mode, bot.id, dataPath),
            context,
            { maxBytes: ATTACHMENT_MAX_BYTES },
          );
          rows = parsePlotData(dataPath, new TextDecoder().decode(bytes));
        }
        assertPlotDataWithinLimits(args.spec as PlotSpec, rows);
        // jsdom and sharp load lazily so chart-free runs never pay for them.
        const { JSDOM } = await import("jsdom");
        const svg = renderPlotSpecToSvg(args.spec as PlotSpec, rows, new JSDOM("").window.document);
        const png = await plotSvgToPng(svg);
        const outPath =
          typeof args.path === "string" && args.path ? args.path : `charts/plot-${Date.now()}.png`;
        computer.markDirty();
        await deps.sandbox.writeFile(
          await computer.get(),
          {
            path: resolveBotWorkspacePath(computer.mode, bot.id, outPath),
            content: png,
          },
          context,
        );
        let attached = false;
        const chartName = outPath.split("/").pop() ?? "chart";
        const chartRows = rows ?? (args.spec as { data?: unknown[] }).data ?? [];
        const chartSpec = { ...(args.spec as Record<string, unknown>) };
        delete chartSpec.data;
        const chartFits =
          Array.isArray(chartRows) &&
          JSON.stringify({ spec: chartSpec, data: chartRows }).length <= 200_000;
        if (args.attach !== false && chartFits) {
          // Live inline chart: the client re-renders the validated spec
          // and the PNG stays on disk as the exportable copy.
          await publishMessage(deps, run, "bot", [
            {
              kind: "chart",
              name: chartName,
              spec: chartSpec,
              data: chartRows,
            },
          ]);
          attached = true;
        } else if (args.attach !== false && deps.artifacts) {
          const result = await attachWorkspaceFileToThread(
            { prisma: deps.prisma, artifacts: deps.artifacts },
            {
              spaceId: run.spaceId,
              userId: run.userId,
              botId: bot.id,
              runId: run.id,
              filePath: outPath,
              bytes: png,
              operationId: call.invocationId,
            },
          );
          await publishMessage(deps, run, "bot", [result.block]);
          attached = true;
        }
        return { ok: true, path: outPath, attached };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        getLogger().error(`render_plot failed for bot ${bot.id}: ${message}`);
        return {
          error: message,
          hint: 'Call render_plot with {"charts": true} for runnable example specs, or {"help": true} for the full guide.',
        };
      }
    }),
    defineBuiltin(tool("attach_file"), "internal", async (args, call) => {
      const { deps } = services;
      const env = await services.operation(call);
      const { run, bot, thread, context, computer } = env;
      const filePath = String(args.path ?? "");
      const failAttach = async (error: string) => {
        await recordComputerAction(services, call, env, "attach_file", filePath, { error });
        return { error, path: filePath };
      };
      const fromMessage = args.sourceMessageId !== undefined;
      if (!deps.artifacts) {
        if (fromMessage) throw new Error("Artifact storage unavailable.");
        return failAttach("artifact storage unavailable");
      }
      let bytes: Uint8Array;
      if (fromMessage) {
        if (
          !thread.groupId ||
          !thread.activeRecruitingRoleId ||
          !/^[^/\\]+\.(?:md|txt|csv|tsv|json|pdf)$/i.test(filePath)
        )
          throw new Error("Saving message text requires a role and a .md, .txt, .csv, .tsv, .json or .pdf filename.");
        if (typeof args.sourceMessageId !== "string" || !args.sourceMessageId)
          throw new Error("A saved message ID is required.");
        const { firstLine, lastLine } = args;
        if (
          (firstLine !== undefined || lastLine !== undefined) &&
          (typeof firstLine !== "string" || typeof lastLine !== "string")
        )
          throw new Error("Supply both firstLine and lastLine to select an excerpt.");
        const blocks = await roleMessageTextBlocks(
          deps.prisma,
          { ...run, channelId: env.channelId, searchBeforeSeq: env.historySearchBeforeSeq },
          thread.activeRecruitingRoleId,
          args.sourceMessageId,
          run.sourceMessageId,
        );
        if (!blocks.length) throw new Error("Message unavailable in this role.");
        const selected = selectMessageText(
          blocks,
          typeof firstLine === "string" && typeof lastLine === "string"
            ? { firstLine, lastLine }
            : undefined,
        );
        if (/\.pdf$/i.test(filePath)) {
          const main = await deps.prisma.bot.findFirst({
            where: {
              id: bot.id,
              spaceId: run.spaceId,
              userId: run.userId,
              spawnKey: `recruiting:${run.userId}:main`,
            },
            select: { id: true },
          });
          if (!main) throw new Error("The role lead creates candidate-facing PDFs.");
          bytes = await renderRoleDocumentPdf(
            selected,
            args.sourceFormat === "text" ? "text" : "markdown",
          );
        } else bytes = new TextEncoder().encode(selected);
      } else {
        if (args.firstLine !== undefined || args.lastLine !== undefined)
          throw new Error("A message excerpt needs sourceMessageId.");
        const storedPath = resolveBotWorkspacePath(computer.mode, bot.id, filePath);
        try {
          bytes = await deps.sandbox.readFile(await computer.get(), storedPath, context, {
            maxBytes: ATTACHMENT_MAX_BYTES,
          });
        } catch {
          return failAttach("file not found or unreadable");
        }
      }
      const mimeType = inferAttachmentMimeType(filePath);
      if (!mimeType) return failAttach("unsupported attachment type");
      try {
        const attached = await attachWorkspaceFileToThread(
          { prisma: deps.prisma, artifacts: deps.artifacts },
          {
            spaceId: run.spaceId,
            userId: run.userId,
            botId: bot.id,
            groupId: thread.groupId ?? undefined,
            runId: run.id,
            filePath,
            bytes,
            operationId: call.invocationId,
            name: typeof args.name === "string" ? args.name : undefined,
            description: typeof args.description === "string" ? args.description : undefined,
          },
        );
        await publishMessage(deps, run, "bot", [attached.block]);
        if (!fromMessage) await recordComputerAction(services, call, env, "attach_file", filePath);
        return {
          ok: true,
          artifactId: attached.artifactId,
          path: filePath,
        };
      } catch (error) {
        if (fromMessage) throw error;
        return failAttach(error instanceof Error ? error.message : "could not attach file");
      }
    }),
  ];
}

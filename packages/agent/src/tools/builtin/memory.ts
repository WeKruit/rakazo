import { HistoryReadInputSchema, HistorySearchInputSchema } from "@rakazo/contracts";
import { IsolationError, readHistory, searchHistory } from "@rakazo/db"
import { recordUsage } from "@rakazo/domain/billing"
import { unitVector } from "@rakazo/domain/conversations";
import { artifactReadFromTool, readActorArtifact, roleArtifactAccess } from "@rakazo/adapters/modules/artifact-read";
import { builtinAgentTools } from "../../../tools/registry.js";
import { redactConnectorPayload } from "@rakazo/adapters/modules/connector-safety";
import { requireMcpToolAssignment } from "@rakazo/adapters/modules/mcp-connector";
import { runMemoryCommand } from "@rakazo/adapters/modules/memory/memory-tools";
import { writeScratchpadFromTool } from "@rakazo/adapters/modules/memory/scratchpad-tools";
import { taskCatalogFromTool } from "@rakazo/adapters/modules/task-catalog";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { defineBuiltin, orThrow, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// Memory, notes, saved files and history (moved from the executor closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function memoryTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("memory"), "internal", async (args, call) => {
      const { bot, thread, run, context } = await services.operation(call);
      return orThrow(
        await runMemoryCommand(
          services.deps.memory,
          {
            botId: bot.id,
            ...(services.deps.webOrigin ? {
              accountMemoryPage: new URL(
                thread.groupId ? `/app/g/${encodeURIComponent(thread.groupId)}?settings=memory` : "/app?settings=memory",
                services.deps.webOrigin,
              ).href,
            } : {}),
            ...(thread.groupId ? { groupId: thread.groupId } : {}),
            runId: run.id,
            threadId: thread.id,
            ...(thread.activeRecruitingRoleId && thread.groupId
              ? {
                  ...(services.deps.webOrigin ? {
                    roleMemoryPage: new URL(
                      `/app?view=roles&detail=${encodeURIComponent(thread.activeRecruitingRoleId)}`,
                      services.deps.webOrigin,
                    ).href,
                  } : {}),
                  resolveDraftVersion: async (artifactId: string) => {
                    const { prisma, artifacts } = services.deps;
                    if (!artifacts) throw new Error("Artifact storage is unavailable.");
                    const { row, bytes } = await readActorArtifact({ prisma, artifacts }, run, {
                      artifactId,
                      authorize: (file) => roleArtifactAccess(prisma, run, thread)(file, artifactId),
                    });
                    if (
                      !["text/markdown", "text/plain"].includes(row.mimeType.split(";")[0] ?? "") ||
                      !bytes.byteLength
                    )
                      throw new Error("Select the saved text version of the draft.");
                    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
                    return { id: row.id, version: row.version, hash: row.hash };
                  },
                }
              : {}),
            // The recruiter's main chat keeps only what holds for every role (account memory).
            ...(thread.groupId?.startsWith("recruiting-global-")
              ? { writable: ["user" as const] }
              : {}),
          },
          args,
          context,
        ),
      );
    }),
    defineBuiltin(tool("scratchpad"), "internal", async (args, call) => {
      const { run, bot } = await services.operation(call);
      return orThrow(
        await writeScratchpadFromTool(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          items: args.items,
        }),
      );
    }),
    defineBuiltin(tool("task_catalog"), "read", async (_args, call) => {
      const { run, bot, thread, tools } = await services.operation(call);
      return orThrow(
        await taskCatalogFromTool(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          ...(thread.groupId ? { threadId: thread.id } : {}),
          tools,
        }),
      );
    }),
    defineBuiltin(tool("artifact_read"), "read", async (args, call) => {
      const { deps } = services;
      const { run, secrets, thread } = await services.operation(call);
      if (!deps.artifacts) throw new Error("Artifact storage is unavailable.");
      return orThrow(
        redactConnectorPayload(
          await artifactReadFromTool(
            { prisma: deps.prisma, artifacts: deps.artifacts },
            { spaceId: run.spaceId, userId: run.userId },
            args,
            thread.activeRecruitingRoleId
              ? roleArtifactAccess(deps.prisma, run, thread)
              : undefined,
          ),
          secrets.values,
        ),
      );
    }),
    ...(["search_history", "read_history"] as const).map((name) =>
      defineBuiltin(tool(name), "read", async (args, call) => {
        const { deps } = services;
        const { run, context, secrets, channelId, historySearchBeforeSeq } =
          await services.operation(call);
        const scope = {
          spaceId: run.spaceId,
          userId: run.userId,
          threadId: run.threadId,
          botId: run.botId,
          channelId,
          searchBeforeSeq: historySearchBeforeSeq,
        };
        const embedder = deps.embedder;
        const response =
          name === "search_history"
            ? await searchHistory(
                deps.prisma,
                scope,
                HistorySearchInputSchema.parse(args),
                embedder
                  ? async (query) => {
                      const result = await embedder.embed([query]);
                      await recordUsage(
                        deps.prisma,
                        {
                          type: "usage",
                          provider: embedder.provider,
                          model: embedder.model,
                          inputTokens: result.tokens,
                          outputTokens: 0,
                          totalTokens: result.tokens,
                          costUsd: result.costUsd,
                          costSource: "catalog-estimate",
                        },
                        {
                          spaceId: run.spaceId,
                          userId: run.userId,
                          botId: run.botId,
                          runId: run.id,
                          operationKind: "retrieval",
                        },
                      ).catch(() => undefined);
                      const vector = result.vectors[0];
                      return vector ? { model: embedder.model, vector: unitVector(vector) } : null;
                    }
                  : undefined,
              )
            : await readHistory(
                deps.prisma,
                scope,
                HistoryReadInputSchema.parse(args),
                async (route) => {
                  try {
                    await requireMcpToolAssignment(deps.prisma, context, route, route.toolName);
                    return true;
                  } catch (error) {
                    if (error instanceof IsolationError) return false;
                    throw error;
                  }
                },
              );
        const redacted = redactConnectorPayload(response, secrets.values);
        // Redaction can expand short synthetic credentials; never let Pi clip the JSON.
        if (Buffer.byteLength(JSON.stringify(redacted), "utf8") > 11_000)
          throw new Error(
            "Redacted history exceeds the response budget. Retry with limit 1 or a narrower linked run.",
          );
        return orThrow(redacted);
      }),
    ),
  ];
}

import type { ComputerCommand, MessageBlock } from "@rakazo/contracts";
import { findSkillByName, isSkillFilePath, parseSkillMd, redactSecrets } from "@rakazo/core";
import type { McpServer, Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { skillAtLocation, skillNameAtLocation } from "@rakazo/adapters/modules/agent-skills";
import {
  buildMcpCredentialBlob,
  isMcpConfigPath,
  mcpConfigFileServers,
  needsOAuthProbe,
  parseMcpServerToolArgs,
} from "@rakazo/adapters/modules/mcp-server-tool";
import { assertSafeRemoteUrl } from "@rakazo/adapters/modules/remote-mcp";
import {
  listAgentSkillRecords,
  skillCreateFromTool,
  skillUpdateFromTool,
} from "@rakazo/adapters/modules/skill-tools";
import { actorMayUsePrivateEndpoint } from "@rakazo/adapters/modules/web/private-endpoint";
import { persistMessageInTransaction } from "../../runtime/run-projection.js";
import type { ToolCall } from "../../../tools/_kit/contract.js";
import { isUniqueViolation } from "./define.js";
import type { BuiltinOperation, BuiltinServices } from "./services.js";

// Workspace helpers the file and developer tools share (moved from the executor closure).

/** Registers an MCP server the agent named, with its approval card (moved from executor.ts). */
export async function addMcpServer(
  services: BuiltinServices,
  call: ToolCall,
  toolArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { deps } = services;
  const { run, bot } = await services.operation(call);
  const parsed = parseMcpServerToolArgs(toolArgs);
  if (!parsed) {
    return {
      error:
        "Invalid MCP server details. Required: name, transport (streamable_http|sse|stdio); endpoint for remote transports; command for stdio.",
    };
  }
  if (parsed.endpoint) {
    try {
      await assertSafeRemoteUrl(parsed.endpoint, deps.secretHttp?.resolveHostname, {
        allowPrivateEndpoint: await actorMayUsePrivateEndpoint(
          deps.prisma,
          run.userId,
          deps.mcpAllowPrivateEndpoint === true,
        ),
      });
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "Invalid MCP endpoint",
      };
    }
  }
  if (!deps.secretStore) {
    return {
      error: "Secret storage is not available in this deployment.",
    };
  }
  const credentialBlob = buildMcpCredentialBlob(parsed);
  let storedCredential: { id: string; ciphertext: string } | null = null;
  if (credentialBlob) {
    storedCredential = await deps.secretStore.put(credentialBlob, {
      operationId: call.invocationId,
      traceId: call.invocationId,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: bot.id,
      signal: new AbortController().signal,
    });
  }
  const oauthLikely = needsOAuthProbe(parsed);
  let serverRow: McpServer;
  let approvalEventSeq: number | undefined;
  try {
    const created = await deps.prisma.$transaction(async (tx) => {
      if (storedCredential) {
        await tx.secret.create({
          data: {
            id: storedCredential.id,
            userId: run.userId,
            spaceId: run.spaceId,
            kind: "mcp",
            ciphertext: storedCredential.ciphertext,
          },
        });
      }
      const server = await tx.mcpServer.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          slug: parsed.slug,
          name: parsed.name,
          description: parsed.description,
          transport: parsed.transport,
          endpoint: parsed.endpoint ?? null,
          command: parsed.command ?? null,
          args: parsed.args as unknown as Prisma.InputJsonValue,
          env: Object.fromEntries(Object.keys(parsed.env).map((key) => [key, true])),
          headers: Object.fromEntries(Object.keys(parsed.headers).map((key) => [key, true])),
          secretId: storedCredential?.id,
          enabled: true,
        },
      });
      if (!parsed.assignToSelf) return { server };
      const blocks: MessageBlock[] = [
        {
          kind: "mcp_approval",
          name: server.name,
          serverId: server.id,
          transport: parsed.transport,
          endpoint: parsed.endpoint ?? null,
          needsOAuth: oauthLikely,
          status: "pending",
        },
      ];
      const committed = await persistMessageInTransaction(tx, run, "bot", blocks);
      return { server, eventSeq: committed.eventSeq };
    });
    serverRow = created.server;
    approvalEventSeq = created.eventSeq;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return {
        error: `An MCP server named "${parsed.name}" already exists.`,
      };
    }
    throw error;
  }
  if (approvalEventSeq !== undefined) {
    await deps.events.notify(run.threadId, approvalEventSeq).catch((error) => {
      getLogger().error("MCP approval realtime notification", error);
    });
  }
  return {
    ok: true,
    server_id: serverRow.id,
    assigned_to_self: false,
    next_step: parsed.assignToSelf
      ? oauthLikely
        ? "An approval card was posted. The user must authorize and approve it before its tools become available."
        : "An approval card was posted. The user must approve it before its tools become available."
      : "The server was registered without assigning it to this bot.",
  };
}

/** A written SKILL.md or .mcp.json takes effect now, through the same paths as the tools. */
export async function registerWorkspaceFile(
  services: BuiltinServices,
  call: ToolCall,
  filePath: string,
  text: string,
): Promise<Record<string, unknown>> {
  const { deps } = services;
  if (isSkillFilePath(filePath)) {
    const { run, bot, thread } = await services.operation(call);
    // Recruiting publishes only through recruiting_personal_skills. The file stays a file.
    if (call.scope.roleId || thread.activeRecruitingRoleId || thread.groupId?.startsWith("recruiting-global-"))
      return {};
    const owner = { spaceId: run.spaceId, userId: run.userId, botId: bot.id, threadId: run.threadId };
    const parsed = parseSkillMd(text);
    if ("error" in parsed) return { skill: { error: parsed.error } };
    const existing = findSkillByName(await listAgentSkillRecords(deps.prisma, owner), parsed.name);
    const location = skillNameAtLocation(filePath);
    if (location?.includes("/") && (!existing || !skillAtLocation(existing, location)))
      return { skill: { error: "This skill is unavailable at the requested revision." } };
    const saved =
      existing?.source === "user" && existing.id && !existing.id.startsWith("builtin:")
        ? await skillUpdateFromTool(deps.prisma, owner, {
            skillId: existing.id,
            expectedRevision: existing.revision,
            content: text,
          })
        : await skillCreateFromTool(deps.prisma, owner, {
            content: text,
          });
    return { skill: saved };
  }
  if (isMcpConfigPath(filePath)) {
    const servers = mcpConfigFileServers(text);
    if (!Array.isArray(servers)) return { mcp: servers };
    const results: Array<Record<string, unknown>> = [];
    for (const server of servers)
      results.push({
        name: server.name,
        ...(await addMcpServer(services, call, server)),
      });
    return { mcp: results };
  }
  return {};
}

/** One entry of the terminal's Activity view. */
export function appendComputerCommand(
  services: BuiltinServices,
  env: BuiltinOperation,
  payload: ComputerCommand,
) {
  const { run, bot, thread } = env;
  return (
    services.deps.events
      .append({
        spaceId: run.spaceId,
        threadId: thread.id,
        botId: bot.id,
        runId: run.id,
        type: "computer.command",
        payload,
      })
      // The Activity feed is a view; losing an entry must not fail the tool.
      .catch((error: unknown) => getLogger().error("computer command event", error))
  );
}

/** Record a finished file/app action for the terminal's Activity view. */
export function recordComputerAction(
  services: BuiltinServices,
  call: ToolCall,
  env: BuiltinOperation,
  kind: Exclude<ComputerCommand["kind"], "shell">,
  target: string,
  outcome: { error?: string; bytes?: number } = {},
) {
  const { secrets } = env;
  return appendComputerCommand(services, env, {
    executionId: call.invocationId,
    kind,
    command: redactSecrets(target, secrets.values),
    cwd: ".",
    status: "done",
    exitCode: outcome.error ? 1 : 0,
    output: outcome.error ? redactSecrets(outcome.error, secrets.values) : "",
    ...(outcome.bytes === undefined ? {} : { bytes: outcome.bytes }),
  });
}

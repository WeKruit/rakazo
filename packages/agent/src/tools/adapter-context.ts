import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { loadRunConnections } from "../runtime/session-tools.js";
import type { ToolCall, ToolScope } from "../../tools/_kit/contract.js";

// The adapter context of a runner tool call: the same records the executor's run setup read
// (stored connections, Composio's live list when it must be re-read, the account-wide
// conversation), built from the call's scope so any worker can serve any call.

export interface AdapterContextDeps {
  prisma: PrismaClient;
  listConnectedPluginSlugs?: (userId: string) => Promise<string[]>;
}

export type AdapterContextFor = (
  scope: Omit<ToolScope, "roleId"> & { roleId?: string | null },
  call?: ToolCall,
) => Promise<AdapterContext>;

export function adapterContextFor(deps: AdapterContextDeps): AdapterContextFor {
  return async (scope, call) => {
    const account = { spaceId: scope.spaceId, userId: scope.userId };
    const [thread, stored] = await Promise.all([
      deps.prisma.thread.findFirst({
        where: { id: scope.threadId, ...account },
        select: { groupId: true },
      }),
      deps.prisma.connection.findMany({
        where: account,
        select: {
          id: true,
          connectorId: true,
          provider: true,
          providerRef: true,
          displayName: true,
          status: true,
        },
      }),
    ]);
    const { connectedPlugins, connectedComposio } = await loadRunConnections(deps, account, stored);
    // Discovery at session load has no call; its id is the session's.
    const operationId = call?.operationId ?? scope.sessionId;
    return {
      operationId,
      traceId: operationId,
      ...account,
      botId: scope.botId,
      ...(call ? { runId: call.operationId } : {}),
      accountWideConversation: thread?.groupId?.startsWith("recruiting-global-") === true,
      signal: call?.signal ?? new AbortController().signal,
      connectedConnections: connectedPlugins.map((row) => ({
        id: row.id,
        connectorId: row.connectorId,
        externalId: row.provider,
        displayName: row.displayName,
        providerRef: row.providerRef ?? undefined,
      })),
      connectedProviders: connectedComposio.map((row) => row.provider),
    };
  };
}

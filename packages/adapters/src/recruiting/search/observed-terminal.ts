import type { ArtifactStore, JobPublisher } from "@rakazo/adapter-kit";
import {
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  catalogApprovalDetails,
} from "@rakazo/core";
import { type Prisma, type PrismaClient } from "@rakazo/db"
import { uncollectedRecruitingSearches } from "@rakazo/domain/search";
import { savedRows } from "../../recruiting-tools.js";
import { finishWorkEstimate } from "../../work-estimate.js";
import { ExaRunBinding } from "./exa-evidence.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import { mcpObject, recordAgentRunCost } from "./research.js";
import {
  observedRecruitingResults,
  settleRecruitingSearchReceipt,
} from "./terminal-collection.js";

const marker = "__rakazoCatalogTool";

/** Keep the terminal GET under the original native route and actor, even if no model can run.
 * The first receipt wins, including one collected concurrently by the ordinary connector. */
export async function observeRecruitingTerminal(
  prisma: PrismaClient,
  observer:
    | { kind: "worker"; artifacts: ArtifactStore; jobs?: Pick<JobPublisher, "enqueue"> }
    | { kind: "stop" },
  scope: { threadId: string; botId: string; spaceId: string; userId: string },
  creationKey: string,
  providerRunId: string,
  returned: unknown,
) {
  const receipt = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id=${scope.threadId} AND "spaceId"=${scope.spaceId} AND "userId"=${scope.userId} FOR NO KEY UPDATE`;
    // An explicit Stop can settle a confirmed cancellation even while the request is paused.
    // Any people in an already completed search still belong to the ordinary collection path.
    if (observer.kind === "stop" && mcpObject(returned)?.status !== "cancelled") return;
    if (
      observer.kind === "worker" &&
      !(await uncollectedRecruitingSearches(tx, 1, creationKey)).length
    )
      return;
    const creation = await tx.externalEffect.findFirst({
      where: {
        idempotencyKey: creationKey,
        spaceId: scope.spaceId,
        recruitingExaSource: true,
        run: { userId: scope.userId, botId: scope.botId, threadId: scope.threadId },
      },
      select: { id: true, runId: true, kind: true, request: true, result: true },
    });
    const original = creation?.result as {
      recruitingSearchBinding?: unknown;
      recruitingTerminalEffectId?: string;
    } | null;
    const binding = ExaRunBinding.safeParse(original?.recruitingSearchBinding).data;
    if (
      !creation ||
      !binding ||
      binding.creationKey !== creationKey ||
      providerRunId !== binding.runId ||
      mcpObject(returned)?.id !== providerRunId
    )
      return;
    if (
      observer.kind === "stop" &&
      (binding.candidateKeys.length || !binding.requestId ||
        !(await tx.recruitingSearchRequest.findFirst({
          where: {
            roleId: binding.roleId,
            sourceMessageId: binding.requestId,
            stoppedAt: { not: null },
            role: { sourceThreadId: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
          },
          select: { roleId: true },
        })))
    )
      return;
    const route =
      boundDirectApprovalDetails(creation.request, marker)?.route ??
      catalogApprovalDetails(creation.request, marker)?.route;
    if (!route || route.connectorId !== "mcp" || route.toolName !== "agent_run") return;
    const server = await tx.mcpServer.findFirst({
      where: {
        id: route.resourceId,
        userId: scope.userId,
        spaceId: scope.spaceId,
        transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
      select: { slug: true, endpoint: true, transport: true },
    });
    if (!server) return;
    if (!original?.recruitingTerminalEffectId) {
      const observed = await tx.externalEffect.upsert({
        where: { idempotencyKey: "recruiting-terminal:" + creation.id },
        update: {},
        create: {
          spaceId: scope.spaceId,
          runId: creation.runId,
          kind: creation.kind,
          status: "completed",
          idempotencyKey: "recruiting-terminal:" + creation.id,
          request: boundDirectApprovalRequest(
            route,
            { runId: providerRunId },
            marker,
          ) as Prisma.InputJsonValue,
          result: {
            ...(returned as object),
            recruitingSearchBinding: binding,
          } as Prisma.InputJsonValue,
        },
        select: { id: true, recruitingExaSource: true },
      });
      if (!observed.recruitingExaSource)
        throw new Error("The terminal search route is no longer verifiable.");
      await tx.$executeRaw`UPDATE external_effects SET result=result || jsonb_build_object('recruitingTerminalEffectId',${observed.id}::text)
        WHERE id=${creation.id} AND NOT result ? 'recruitingTerminalEffectId'`;
    }
    const [winner] = await tx.$queryRaw<
      { id: string; result: Prisma.JsonValue }[]
    >`SELECT e.id,e.result FROM external_effects c JOIN external_effects e ON e.id=c.result->>'recruitingTerminalEffectId'
      JOIN runs owner ON owner.id=e."runId" AND owner."threadId"=${scope.threadId} AND owner."userId"=${scope.userId} AND owner."botId"=${scope.botId}
      WHERE c.id=${creation.id} AND e."spaceId"=c."spaceId" AND e."recruitingExaSource" AND e.status='completed'
        AND coalesce(e.result->'providerResult',e.result)#>>'{recruitingSearchBinding,creationKey}'=${creationKey}
        AND coalesce(e.result->'providerResult',e.result)#>>'{recruitingSearchBinding,runId}'=${providerRunId}`;
    if (!winner) throw new Error("The terminal search receipt could not be verified.");
    return { winner, server, runId: creation.runId, creationId: creation.id, binding };
  });
  if (!receipt) return;
  await finishWorkEstimate(prisma, scope.spaceId, providerRunId);
  const result = receipt.winner.result;
  const provider =
    result && typeof result === "object" && "providerResult" in result
      ? result.providerResult
      : result;
  await recordAgentRunCost(
    prisma,
    { ...scope, runId: receipt.runId },
    receipt.server,
    "agent_run",
    provider,
  );
  if (observer.kind === "stop" && mcpObject(provider)?.status === "cancelled") {
    await prisma.$transaction((tx) =>
      settleRecruitingSearchReceipt(tx, scope, receipt.binding, receipt.winner.id, false),
    );
  } else if (observer.kind === "worker" && mcpObject(provider)?.status === "completed") {
    const collection = await observedRecruitingResults(
      { prisma, artifacts: observer.artifacts, jobs: observer.jobs },
      receipt.winner.id,
    );
    if (collection.state !== "obsolete")
      await prisma.$transaction(async (tx) => {
        if (collection.state === "empty")
          await settleRecruitingSearchReceipt(tx, scope, receipt.binding, receipt.winner.id, true);
        await tx.$executeRaw`UPDATE external_effects SET result=result || '{"recruitingResultsSaved":true}'::jsonb
          WHERE id=${receipt.creationId} AND result->>'recruitingTerminalEffectId'=${receipt.winner.id} AND NOT result ? 'recruitingResultsSaved'`;
      });
    if (collection.state === "saved" || collection.state === "empty")
      return { effectId: receipt.winner.id, rows: collection.state === "saved" ? savedRows(collection.output) : [] };
  }
  return { effectId: receipt.winner.id };
}

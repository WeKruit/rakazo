import { DEFAULT_SEARCH_WAVE_MAX_USD, type RecruitingRequestBudget } from "@rakazo/contracts";
import { Prisma, type PrismaClient } from "./client.js";

type Reader = Pick<PrismaClient, "$queryRaw">;

/** Only accepted grants and native original creations belong to this request. Charges come
 * from the existing provider receipt ledger; pending reservations consume the same ceiling. */
export async function readRecruitingSearchBudgets(
  db: Reader,
  owner: { userId: string; spaceId: string },
  roleIds: readonly string[],
): Promise<Map<string, RecruitingRequestBudget & { requestId: string }>> {
  if (!roleIds.length) return new Map();
  const rows = await db.$queryRaw<
    {
      roleId: string;
      requestId: string;
      approved: number | null;
      held: number;
      spent: number;
      started: Date | null;
    }[]
  >(Prisma.sql`
   WITH requests AS (
     SELECT DISTINCT ON(r.id) r.id,q."sourceMessageId" AS req,r."sourceThreadId" AS thread
     FROM recruiting_roles r JOIN recruiting_search_requests q ON q."roleId"=r.id
     WHERE r.id IN (${Prisma.join([...new Set(roleIds)])}) AND r."spaceId"=${owner.spaceId} AND r."userId"=${owner.userId}
     ORDER BY r.id,q."sourceSeq" DESC
   ), effects AS(
     SELECT q.id,q.req,e.kind,e.request,e.result,e.status,e."recruitingReservedUsd" AS held,e."idempotencyKey" AS key,
       COALESCE(e.result->'recruitingSearchBinding',e.result#>'{pendingRecruitingSearch,binding}') AS binding,e."createdAt"
     FROM requests q JOIN runs n ON n."threadId"=q.thread AND n."userId"=${owner.userId} AND n."spaceId"=${owner.spaceId}
     JOIN external_effects e ON e."runId"=n.id AND e."spaceId"=n."spaceId"
     WHERE (e.kind='recruiting_research' AND e.request->>'operation'='set_search_budget') OR e."recruitingReservedUsd" IS NOT NULL OR (e."recruitingExaSource" AND e.result ? 'recruitingSearchBinding')
   ), native AS (
     SELECT * FROM effects e WHERE e.binding->>'roleId'=e.id AND e.binding->>'requestId'=e.req AND e.binding->>'creationKey'=e.key
   )
   SELECT q.id AS "roleId",q.req AS "requestId",
     (SELECT max((e.request->>'totalUsd')::float8) FROM effects e WHERE e.id=q.id AND (e.kind='recruiting_research' AND e.request->>'operation'='set_search_budget')
       AND e.status='completed' AND e.result->>'requestId'=q.req AND e.request->>'requestId'=q.req AND e.result->>'budgetRoleId'=q.id
       AND e.request->>'currency'='USD' AND jsonb_typeof(e.request->'totalUsd')='number') AS approved,
     coalesce((SELECT sum(held) FROM native e WHERE e.id=q.id),0)::float8 AS held,
     coalesce((SELECT sum(u."costUsd") FROM usage_records u JOIN native e ON u."callId"=concat('credits:',u.provider,':',e.binding->>'runId')
       WHERE e.id=q.id AND e.binding->>'runId' IS NOT NULL AND u."userId"=${owner.userId} AND u."spaceId"=${owner.spaceId}
       AND u."usageSource"='provider_receipt' AND u.unit='credits'),0)::float8 AS spent,
     (SELECT min(e."createdAt") FROM native e WHERE e.id=q.id AND e.status='completed' AND e.binding->>'runId' IS NOT NULL) AS started
   FROM requests q`);
  return new Map(
    rows.map((r) => [
      r.roleId,
      {
        requestId: r.requestId,
        approvedTotalUsd: r.approved,
        defaultWaveMaxUsd: DEFAULT_SEARCH_WAVE_MAX_USD,
        settledUsd: r.spent,
        reservedUsd: r.held,
        firstStartedAt: r.started?.toISOString() ?? null,
      },
    ]),
  );
}

import { Prisma } from "./client.js";

export const RECRUITING_SEARCH_WAIT_MS = 12 * 60 * 60_000;

/** A native input is delivered to an operation before that operation necessarily succeeds.
 * The original key remains the delivery identity across worker restarts and redelivery. */
export function terminalDeliveryAttemptSql(
  threadId: Prisma.Sql,
  botId: Prisma.Sql,
  key: Prisma.Sql,
) {
  return Prisma.sql`SELECT i.id, (count(*) OVER())::int AS attempts, i."operationId", n.status, n."completedAt", n."modelProvider", n."modelId",
    i.payload->>'wakeKey' AS "wakeKey", n."stopKind",
    (n."stopKind"='model_blocked' OR (n."modelProvider"='anthropic' AND n.error ~ '^API Error: (400|401|402|403|404|422)( |$)')) IS TRUE AS blocked
    FROM conversation_sessions s JOIN session_inputs i ON i."sessionId"=s.id
    LEFT JOIN runs n ON n.id=i."operationId" AND n."threadId"=s."threadId" AND n."botId"=s."botId"
      AND n."spaceId"=s."spaceId" AND n."userId"=s."userId" AND i."deliveredAt" IS NOT NULL
    WHERE s."threadId"=${threadId} AND s."botId"=${botId} AND
      (i.payload->>'wakeKey'=${key} OR i.payload->>'recruitingTerminalKey'=${key})
    ORDER BY i.seq DESC LIMIT 1`;
}

/** The model can have refused the creating turn before the provider finishes. A new
 * terminal notification does not itself establish that this same model is available. */
export function priorModelBlockSql(threadId: Prisma.Sql, botId: Prisma.Sql, since: Prisma.Sql) {
  return Prisma.sql`EXISTS(SELECT 1 FROM runs blocked
    WHERE blocked."threadId"=${threadId} AND blocked."botId"=${botId}
      AND blocked.status='failed' AND blocked."completedAt">=${since}
      AND (blocked."stopKind"='model_blocked' OR (blocked."modelProvider"='anthropic' AND blocked.error ~ '^API Error: (400|401|402|403|404|422)( |$)'))
      AND NOT EXISTS(SELECT 1 FROM runs ok JOIN usage_records u ON u."runId"=ok.id AND u.unit='tokens' AND u."outputTokens">0
        AND u.provider=blocked."modelProvider" AND u.model=blocked."modelId"
        WHERE ok."threadId"=blocked."threadId" AND ok."botId"=blocked."botId" AND ok."spaceId"=blocked."spaceId"
          AND ok."userId"=blocked."userId" AND ok.status='completed' AND ok."completedAt">blocked."completedAt"
          AND ok."modelId"=blocked."modelId" AND ok."modelProvider"=blocked."modelProvider"))`;
}

export async function nextTerminalDeliveryKey(
  tx: Prisma.TransactionClient,
  scope: { threadId: string; userId: string; spaceId: string; botId: string },
  key: string,
  now: Date,
  createdAt: Date,
): Promise<string | undefined> {
  const [last] = await tx.$queryRaw<
    Array<{
      id: string;
      attempts: number;
      status: string | null;
      completedAt: Date | null;
      modelId: string | null;
      modelProvider: string | null;
      wakeKey: string;
      blocked: boolean;
      stopKind: string | null;
    }>
  >(
    terminalDeliveryAttemptSql(
      Prisma.sql`${scope.threadId}`,
      Prisma.sql`${scope.botId}`,
      Prisma.sql`${key}`,
    ),
  );
  if (!last) {
    const [prior] = await tx.$queryRaw<{ blocked: boolean }[]>(
      Prisma.sql`SELECT ${priorModelBlockSql(Prisma.sql`${scope.threadId}`, Prisma.sql`${scope.botId}`, Prisma.sql`${createdAt}`)} AS blocked`,
    );
    return prior?.blocked ? undefined : key;
  }
  if (
    (last.status !== "failed" && last.status !== "completed") ||
    !last.completedAt ||
    (last.stopKind && last.stopKind !== "model_blocked")
  )
    return;
  // A session operation may finish without publishing the original search. Its durable input
  // count supplies Graphile's exponential backoff even after the polling job has completed.
  const backoffMs = Math.max(120_000, 1_000 * Math.exp(Math.min(last.attempts, 10)));
  if (
    !last.blocked &&
    now.getTime() - createdAt.getTime() < RECRUITING_SEARCH_WAIT_MS &&
    now.getTime() - last.completedAt.getTime() >= backoffMs
  )
    return key + ":retry:" + last.id;
  if (last.modelProvider && last.modelId) {
    const recovered = await tx.run.findFirst({
      where: {
        ...scope,
        status: "completed",
        completedAt: { gt: last.completedAt },
        modelId: last.modelId,
        modelProvider: last.modelProvider,
        usageRecords: {
          some: {
            provider: last.modelProvider,
            model: last.modelId,
            unit: "tokens",
            outputTokens: { gt: 0 },
          },
        },
      },
      orderBy: { completedAt: "desc" },
      select: { id: true },
    });
    if (recovered) return key + ":after:" + recovered.id;
  }
}

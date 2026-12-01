import type { Prisma } from "./client.js";
import { accountSpend } from "./usage.js";

export type RecruitingSearchBudget = { minimum: number; maximum: number };

/** Serialize budget admission and the handover from a reservation to actual usage for this account. */
export async function lockRecruitingSearchBudget(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('recruiting-search-budget'),hashtext(${userId}))`;
}

export async function reserveRecruitingSearchBudget(
  tx: Prisma.TransactionClient,
  actor: { userId: string; spaceId: string },
  runId: string,
  creationKey: string,
  budget: RecruitingSearchBudget,
) {
  await lockRecruitingSearchBudget(tx, actor.userId);
  const spend = await accountSpend(tx, actor.userId);
  if (!spend) return budget.maximum;
  const [held] = await tx.$queryRaw<{ amount: number }[]>`
    SELECT COALESCE(SUM(e."recruitingReservedUsd"),0) AS amount
    FROM external_effects e JOIN runs r ON r.id=e."runId"
    WHERE r."userId"=${actor.userId} AND e."recruitingReservedUsd" IS NOT NULL`;
  const available = spend.capUsd - spend.spentUsd - (held?.amount ?? 0);
  const amount = Math.min(budget.maximum, Math.round(available * 1e8) / 1e8);
  if (amount < budget.minimum)
    throw new Error("The remaining account budget does not cover this search effort.");
  const changed = await tx.$executeRaw`UPDATE external_effects SET "recruitingReservedUsd"=${amount}
    WHERE "idempotencyKey"=${creationKey} AND "runId"=${runId} AND "spaceId"=${actor.spaceId}
      AND status='executing' AND "recruitingReservedUsd" IS NULL`;
  if (changed !== 1) throw new Error("The native search budget claim is unavailable.");
  return amount;
}

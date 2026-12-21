import type { Prisma } from "@rakazo/db";
import { readRecruitingSearchBudgets } from "./recruiting-request-budget.js";
import { RecruitingDiscoveryDeferred } from "./recruiting-request-progress.js";
import { accountSpend } from "../billing/usage.js";

export type RecruitingSearchBudget = { minimum: number; maximum: number };

/** Serialize budget admission and the handover from a reservation to actual usage for this account. */
export async function lockRecruitingSearchBudget(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('recruiting-search-budget'),hashtext(${userId}))`;
}

export async function reserveRecruitingSearchBudget(
  tx: Prisma.TransactionClient,
  actor: { userId: string; spaceId: string; roleId: string; requestId: string | null },
  runId: string,
  creationKey: string,
  budget: RecruitingSearchBudget,
) {
  await lockRecruitingSearchBudget(tx, actor.userId);
  const spend = await accountSpend(tx, actor.userId);
  const current = actor.requestId
    ? (await readRecruitingSearchBudgets(tx, actor, [actor.roleId])).get(actor.roleId)
    : undefined;
  if (actor.requestId && current?.requestId !== actor.requestId)
    throw new Error("The current search request changed.");
  const remaining =
    current?.approvedTotalUsd != null
      ? current.approvedTotalUsd - current.reservedUsd - current.settledUsd
      : Number.POSITIVE_INFINITY;
  if (remaining + 1e-8 < budget.minimum)
    // A refusal the agent reads as such (round Y 12-10: masked as "did not return a successful
    // result", the role retried and then handed the search back to the recruiter).
    throw new RecruitingDiscoveryDeferred(
      "The remaining authorized USD total for this request does not cover this search effort. Deliver available results and clarify the cost before starting another paid search.",
    );
  const [held] = await tx.$queryRaw<{ amount: number }[]>`
    SELECT COALESCE(SUM(e."recruitingReservedUsd"),0) AS amount
    FROM external_effects e JOIN runs r ON r.id=e."runId"
    WHERE r."userId"=${actor.userId} AND e."recruitingReservedUsd" IS NOT NULL`;
  const available = spend
    ? spend.capUsd - spend.spentUsd - (held?.amount ?? 0)
    : Number.POSITIVE_INFINITY;
  const amount = Math.min(budget.maximum, Math.round(Math.min(available, remaining) * 1e8) / 1e8);
  if (amount < budget.minimum)
    throw new RecruitingDiscoveryDeferred(
      "The remaining account budget does not cover this search effort while other searches hold their reservations.",
    );
  const changed = await tx.$executeRaw`UPDATE external_effects SET "recruitingReservedUsd"=${amount}
    WHERE "idempotencyKey"=${creationKey} AND "runId"=${runId} AND "spaceId"=${actor.spaceId}
      AND status='executing' AND "recruitingReservedUsd" IS NULL`;
  if (changed !== 1) throw new Error("The native search budget claim is unavailable.");
  return amount;
}

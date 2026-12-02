import { type PrismaClient, readRecruitingSearchBudgets } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

export async function roleSearchExpense(
  scope: { prisma: PrismaClient; spaceId: string; userId: string; threadId: string },
  roleId: string,
  expectedRequest?: string | null,
) {
  try {
    const budgets = await readRecruitingSearchBudgets(scope.prisma, scope, [roleId]);
    const budget = budgets.get(roleId);
    if (!budget)
      return "No current search request was recorded for this role. Its search expenses are unconfirmed.";
    if (expectedRequest !== undefined && budget.requestId !== expectedRequest)
      return "The current request differs from this search receipt. Expenses for that earlier request are unconfirmed.";
    return [
      "For this request's search expenses use this Results ledger. settledUsd is the confirmed charge, reservedUsd is pending, and approvedTotalUsd is the recruiter's request ceiling (null means no separate ceiling). SDK usage and limits measure the model run.",
      JSON.stringify({ roleId, observedAt: new Date().toISOString(), ...budget }),
    ].join("\n");
  } catch (error) {
    getLogger().warn("recruiting.search_ledger_unavailable", {
      threadId: scope.threadId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "The search ledger could not be read. Search expenses are unconfirmed.";
  }
}

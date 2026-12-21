import { type PrismaClient } from "@rakazo/db"
import { readRecruitingSearchBudgets } from "@rakazo/domain/search";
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
      `Results ledger for this request: confirmed search fees USD ${budget.settledUsd}; funds held for outstanding search calls USD ${budget.reservedUsd}; cumulative spending ceiling for this request: ${budget.approvedTotalUsd === null ? "none" : "USD " + budget.approvedTotalUsd}.`,
      "A hold covers the pending provider call. Only approvedTotalUsd authorizes a cumulative request ceiling. SDK usage and limits measure the model run.",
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

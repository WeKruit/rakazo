// @ts-nocheck
import { ORPCError } from "@orpc/server";
import type { UsageOperationKind } from "@rakazo/adapter-kit";
import { estimateCatalogTokenCostUsd } from "@rakazo/adapters";
import { summarizeMessageFeedback } from "@rakazo/db";
import { accountPlan, MAILBOXES_PER_PACK } from "@rakazo/domain/accounts";
import { seesOperatorSpend, summarizeInternalUsageCosts, summarizeUsageCosts, summarizeWorkMetrics } from "@rakazo/domain/billing";

export function billingRoutes(host: any) {
  const { deps, authed, requireBilling, requireMailboxBilling } = host;
  return {
    billing: {
      status: authed.billing.status.handler(async ({ context }) =>
        requireBilling(deps).status(context.actor),
      ),
      checkout: authed.billing.checkout.handler(async ({ context }) =>
        requireBilling(deps).checkout(context.actor),
      ),
      portal: authed.billing.portal.handler(async ({ context }) =>
        requireBilling(deps).portal(context.actor),
      ),
      mailboxes: authed.billing.mailboxes.handler(async ({ context }) =>
        deps.mailboxBilling
          ? deps.mailboxBilling.status(context.actor)
          : {
              enabled: false,
              price: null,
              setupPrice: null,
              mailboxesPerPack: MAILBOXES_PER_PACK,
              packs: 0,
              quantity: 0,
              state: "none" as const,
              currentPeriodEndsAt: null,
              cancelAtPeriodEnd: false,
              hasCustomer: false,
            },
      ),
      buyMailboxes: authed.billing.buyMailboxes.handler(async ({ context, input }) =>
        requireMailboxBilling(deps).buy(context.actor, input.packs),
      ),
      manageMailboxes: authed.billing.manageMailboxes.handler(async ({ context }) =>
        requireMailboxBilling(deps).manage(context.actor),
      ),
    },
    usage: {
      list: authed.usage.list.handler(async ({ context }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const rows = await deps.prisma.usageRecord.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId, unit: "tokens" },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          runId: row.runId,
          provider: row.provider,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          cacheWrite1hTokens: row.cacheWrite1hTokens,
          reasoningTokens: row.reasoningTokens,
          totalTokens: row.totalTokens,
          costUsd: row.costUsd,
          costSource: row.costSource,
          pricingVersion: row.pricingVersion,
          usageSource: row.usageSource,
          callId: row.callId,
          operationId: row.operationId,
          operationKind: row.operationKind as UsageOperationKind,
          parentRunId: row.parentRunId,
          agentId: row.agentId,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      summary: authed.usage.summary.handler(async ({ context }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const [result, runGroups] = await Promise.all([
          deps.prisma.usageRecord.aggregate({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId, unit: "tokens" },
            _sum: { inputTokens: true, outputTokens: true, totalTokens: true },
            _count: { _all: true, inputTokens: true, outputTokens: true, totalTokens: true },
          }),
          deps.prisma.usageRecord.groupBy({
            by: ["runId", "parentRunId"],
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId, unit: "tokens" },
          }),
        ]);
        const runs = new Set(runGroups.map((row) => row.parentRunId ?? row.runId).filter(Boolean))
          .size;
        const completeSum = (field: "inputTokens" | "outputTokens" | "totalTokens") =>
          result._count[field] === result._count._all ? (result._sum[field] ?? 0) : null;
        return {
          inputTokens: completeSum("inputTokens"),
          outputTokens: completeSum("outputTokens"),
          totalTokens: completeSum("totalTokens"),
          modelCalls: result._count._all,
          runs,
        };
      }),
      costs: authed.usage.costs.handler(async ({ context }) => {
        const [costs, plan] = await Promise.all([
          summarizeUsageCosts(deps.prisma, context.actor, {
            priceTokens: estimateCatalogTokenCostUsd,
          }),
          accountPlan(deps.prisma, context.actor.userId),
        ]);
        return {
          ...costs,
          plan: plan
            ? {
                name: plan.planName,
                emailLookups: { used: plan.used.emailLookups, limit: plan.limits.emailLookups },
              }
            : null,
        };
      }),
      internalCosts: authed.usage.internalCosts.handler(async ({ context }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return summarizeInternalUsageCosts(deps.prisma, {
          priceTokens: estimateCatalogTokenCostUsd,
        });
      }),
      workMetrics: authed.usage.workMetrics.handler(async ({ context }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return summarizeWorkMetrics(deps.prisma);
      }),
      feedback: authed.usage.feedback.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return summarizeMessageFeedback(deps.deploymentOwnerPrisma ?? deps.prisma, input);
      }),
    },
  };
}

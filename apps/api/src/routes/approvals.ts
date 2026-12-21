// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { routineJobKey } from "@rakazo/adapter-kit";
import { EGRESS_ALL_SITES, egressHost } from "@rakazo/adapters";
import type { ActionApprovalRule } from "@rakazo/contracts";
import { listApprovalRules, listStandingChoices, removeApprovalRule, removeStandingChoice } from "@rakazo/domain/approvals";
import { savePreferencesFile, wakeRoleOnMemoryEdit } from "../memory-revisions.js";

export function approvalsRoutes(host: any) {
  const { deps, authed } = host;
  return {
    approvalRules: {
      list: authed.approvalRules.list.handler(async ({ context, input }) =>
        listApprovalRules(deps.prisma, context.actor, { offset: input?.offset ?? 0 }),
      ),
      set: authed.approvalRules.set.handler(async ({ context, input }) => {
        if (input.matchKind === "egress") {
          const host = egressHost(input.matchValue);
          // Only "*" may be locked as a whole; allowing every site is the unlocked default.
          if (!host || (host === EGRESS_ALL_SITES && input.effect !== "block"))
            throw new ORPCError("BAD_REQUEST", { message: "Enter a site such as example.com." });
          input = { ...input, matchValue: host };
        }
        const row = await deps.prisma.actionApprovalRule.upsert({
          where: {
            spaceId_createdByUserId_effect_matchKind_matchValue: {
              spaceId: context.actor.spaceId,
              createdByUserId: context.actor.userId,
              effect: input.effect,
              matchKind: input.matchKind,
              matchValue: input.matchValue,
            },
          },
          create: {
            spaceId: context.actor.spaceId,
            createdByUserId: context.actor.userId,
            effect: input.effect,
            matchKind: input.matchKind,
            matchValue: input.matchValue,
          },
          update: {},
        });
        return {
          id: row.id,
          effect: row.effect as ActionApprovalRule["effect"],
          matchKind: row.matchKind as ActionApprovalRule["matchKind"],
          matchValue: row.matchValue,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.approvalRules.remove.handler(async ({ context, input }) => {
        await removeApprovalRule(deps.prisma, context.actor, input.id);
        return { ok: true as const };
      }),
    },
    standingChoices: {
      list: authed.standingChoices.list.handler(({ context }) =>
        listStandingChoices(deps.prisma, context.actor),
      ),
      remove: authed.standingChoices.remove.handler(async ({ context, input }) => {
        const removed = await removeStandingChoice(deps.prisma, context.actor, input.id, (id) =>
          deps.jobs.cancel(routineJobKey(id)),
        );
        if (!removed) throw new ORPCError("NOT_FOUND");
        return { ok: true as const };
      }),
      savePreferences: authed.standingChoices.savePreferences.handler(({ context, input }) =>
        savePreferencesFile(deps, context.actor, input, (edit) =>
          wakeRoleOnMemoryEdit(deps, context.actor, edit),
        ),
      ),
    },
  };
}

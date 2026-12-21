import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { StandingSendKind } from "@rakazo/core";
import { ROLE_SEND_RULE, roleSendRuleValue } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

// A recruiter's standing send approval: on a recruiting send card the recruiter may choose to let
// this role send the same kind of email without a card from now on (decided 2026-12-12: the
// recruiter decides, per role). Same mechanism as Claude Code's "Yes, and don't ask again for
// this command" (a scoped allow rule the user reviews and removes in /permissions), stored as a
// rule in Rakazo's existing `ActionApprovalRule` table. Code reads only ids and the send kind.

/**
 * Recruiting emails a recruiter may stop confirming for one role: first emails only. A reply to a
 * candidate is always confirmed on its card (maintainer decision 2026-12-18: no automatic replies).
 */
export function standingSendKind(
  route: Pick<ConnectorRoute, "connectorId" | "toolName"> | undefined,
): StandingSendKind | undefined {
  if (route?.connectorId !== "mcp") return undefined;
  if (route.toolName === "native_instantly_activate_campaign") return "first_email";
  return undefined;
}

/** The recruiter's own rule for this role and kind, if they chose one. */
export async function standingSendRule(
  prisma: Pick<PrismaClient, "actionApprovalRule">,
  scope: { spaceId: string; userId: string; threadId: string },
  kind: StandingSendKind,
): Promise<{ id: string; createdAt: Date } | null> {
  return prisma.actionApprovalRule.findFirst({
    where: {
      spaceId: scope.spaceId,
      createdByUserId: scope.userId,
      effect: "always_allow",
      matchKind: ROLE_SEND_RULE,
      matchValue: roleSendRuleValue(scope.threadId, kind),
    },
    select: { id: true, createdAt: true },
  });
}

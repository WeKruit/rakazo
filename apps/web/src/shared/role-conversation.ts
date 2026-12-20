import type { Group } from "@rakazo/contracts";

/** Native roles and previously opened CRM roles both have a persisted business identity. */
export function isRoleConversation(
  group: Pick<Group, "roleId" | "crmRoleReference"> | undefined,
): boolean {
  return Boolean(group?.roleId || group?.crmRoleReference);
}

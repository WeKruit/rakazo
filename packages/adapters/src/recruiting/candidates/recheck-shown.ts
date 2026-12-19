import type { Actor } from "@rakazo/contracts";
import { rolePreferredCriteria, shownPeopleMissingPreferences, shownPeopleToRecheck } from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** The search re-checks at most twenty named people per run (research.ts). */
const RECHECK_BATCH = 20;

/**
 * Starts the recheck of the people already shown in the role's Results whose findings predate
 * the current hard requirements. User card 12-11 12:52: after a hard requirement is added the system
 * re-checks already-shown people itself; the role neither starts it nor asks (rounds AT–AY: roles
 * asked "start now?" or rechecked only the first twenty). It runs as the role's turn ends, the same
 * place the system posts people found beyond the target, so a change saved in chat, a role page
 * edit and people a search for earlier requirements saves later are all covered, and a search the
 * role starts in that turn for the new requirements is never held behind the recheck. `dispatch`
 * is the role's own recheck through its assigned people-search connection, under its running turn.
 */
export async function recheckShownPeople(
  prisma: PrismaClient,
  scope: Pick<Actor, "userId" | "spaceId"> & { threadId: string },
  dispatch: (candidateKeys: string[]) => Promise<unknown>,
  /** The same recheck, against the role's nice-to-haves only (user 12-19: re-check for preferences too). */
  dispatchPreferences?: (candidateKeys: string[]) => Promise<unknown>,
) {
  try {
    const thread = await prisma.thread.findFirst({
      where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
      select: { activeRecruitingRoleId: true },
    });
    const roleId = thread?.activeRecruitingRoleId;
    if (!roleId) return;
    const keys = await shownPeopleToRecheck(prisma, { ...scope, roleId });
    for (let start = 0; start < keys.length; start += RECHECK_BATCH) {
      const batch = keys.slice(start, start + RECHECK_BATCH);
      await dispatch(batch);
      getLogger().info("recruiting.recheck.system_started", { roleId, people: batch.length });
    }
    // A hard re-check above reads the nice-to-haves too; the rest are read against them alone.
    const preferredIds = (await rolePreferredCriteria(prisma, roleId)).map(({ id }) => id);
    const preferenceKeys = dispatchPreferences
      ? (await shownPeopleMissingPreferences(prisma, roleId, preferredIds)).filter((key) => !keys.includes(key))
      : [];
    for (let start = 0; start < preferenceKeys.length; start += RECHECK_BATCH) {
      await dispatchPreferences!(preferenceKeys.slice(start, start + RECHECK_BATCH));
      getLogger().info("recruiting.recheck.preferences_started", { roleId, people: Math.min(RECHECK_BATCH, preferenceKeys.length - start) });
    }
  } catch (error) {
    // A refused recheck (spend limit, requirements changed again) is tried at the next turn end.
    getLogger().warn("recruiting.recheck.system_skipped", { threadId: scope.threadId, error: String(error) });
  }
}

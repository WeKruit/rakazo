import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { roleRequestState } from "@rakazo/db";

/**
 * The role's verified people its chat has not shown yet, read when the role is about to end a turn.
 * User decision 12-10 17:09 (card): people found after the target are posted too, and the role no
 * longer decides whether to post them; after four instruction changes the role still kept such
 * batches in Results only. A Stop hook that blocks with a reason is Claude Code's mechanism for
 * work a turn must finish before it ends (code.claude.com/docs/en/hooks, Stop decision "block").
 */
export async function roleUnpostedPeople(
  db: PrismaClient,
  scope: Pick<Actor, "userId" | "spaceId"> & { threadId: string },
) {
  const thread = await db.thread.findFirst({
    where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
    select: { activeRecruitingRoleId: true },
  });
  if (!thread?.activeRecruitingRoleId) return [];
  const state = await roleRequestState(db, scope, thread.activeRecruitingRoleId);
  return state?.verifiedNotShownInChat ?? [];
}

/** The Stop reason: facts only, the people and the tool that posts them. */
export function unpostedPeopleReason(people: readonly { candidateKey: string }[]) {
  return `${people.length} verified people of this role are not yet shown in the chat: ${JSON.stringify(people.map((person) => person.candidateKey))}. They are posted with recruiting_research calibration_round before this turn ends, beyond the target too.`;
}

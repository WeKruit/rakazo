/** The account's open roles: not archived, and the role's chat (or bot) not archived either. */
export function openRecruitingRoles(actor: { userId: string; spaceId: string }) {
  return {
    userId: actor.userId,
    spaceId: actor.spaceId,
    archivedAt: null,
    sourceThread: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      OR: [{ group: { archivedAt: null } }, { bot: { archivedAt: null } }],
    },
  };
}

/**
 * The account's archived roles. Archiving a role also archives its conversation (one state with
 * the sidebar), so these are not filtered by the conversation's own archive state.
 */
export function archivedRecruitingRoles(actor: { userId: string; spaceId: string }) {
  return {
    userId: actor.userId,
    spaceId: actor.spaceId,
    archivedAt: { not: null },
    sourceThread: { userId: actor.userId, spaceId: actor.spaceId },
  };
}

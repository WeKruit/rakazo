import type { Actor, RecruitingAccountViewOutput } from "@rakazo/contracts";
import { pendingInputAttention } from "@rakazo/core";
import { readSnapshot, type PrismaClient } from "@rakazo/db";
import { countSavedPeopleByExaGrade } from "../search/recruiting-exa-grades.js";
import { roleRequestFacts } from "../search/recruiting-request-progress.js";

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

type RoleStatusFacts = Omit<
  NonNullable<RecruitingAccountViewOutput["items"][number]["status"]>,
  "savedPeople"
>;

/**
 * Saved counts, latest activity and any open card per role, in bounded reads of one snapshot,
 * so a role's progress and its grade counts describe the same moment (data-access standard D2).
 */
export function readRoleStatuses(
  prisma: PrismaClient,
  actor: Actor,
  roles: readonly { id: string; sourceThreadId: string }[],
): Promise<Map<string, RoleStatusFacts>> {
  return readSnapshot(prisma, (tx) => roleStatusesIn(tx, actor, roles));
}

async function roleStatusesIn(
  prisma: PrismaClient,
  actor: Actor,
  roles: readonly { id: string; sourceThreadId: string }[],
): Promise<Map<string, RoleStatusFacts>> {
  const roleIds = roles.map((role) => role.id);
  const threadIds = roles.map((role) => role.sourceThreadId);
  if (!roleIds.length) return new Map();
  const owned = { spaceId: actor.spaceId, userId: actor.userId };
  const waiting = await prisma.run.findMany({
    where: { threadId: { in: threadIds }, status: "waiting_input", thread: owned },
    select: { id: true },
  });
  const [facts, saved, shortlisted, latest, cards] = await Promise.all([
    roleRequestFacts(prisma, actor, roleIds),
    countSavedPeopleByExaGrade(prisma, owned, roleIds),
    prisma.recruitingCandidate.groupBy({
      by: ["roleId"],
      where: { roleId: { in: roleIds }, role: owned, shortlisted: true },
      _count: { _all: true },
    }),
    prisma.message.groupBy({
      by: ["threadId"],
      where: { threadId: { in: threadIds }, thread: owned },
      _max: { createdAt: true },
    }),
    prisma.message.findMany({
      where: {
        threadId: { in: threadIds },
        runId: { in: waiting.map((run) => run.id) },
        role: "bot",
        thread: owned,
        blocks: { array_contains: [{ kind: "ask", status: "pending" }] },
      },
      orderBy: { seq: "desc" },
      select: { threadId: true, blocks: true },
    }),
  ]);
  const count = (rows: { roleId: string; _count: { _all: number } }[], id: string) =>
    rows.find((row) => row.roleId === id)?._count._all ?? 0;
  return new Map(
    roles.map((role) => {
      const card = cards.find((row) => row.threadId === role.sourceThreadId);
      const kind = card ? pendingInputAttention(card.blocks) : null;
      const ask = Array.isArray(card?.blocks)
        ? (card.blocks as { kind?: unknown; status?: unknown; text?: unknown }[]).find(
            (block) => block?.kind === "ask" && block.status === "pending",
          )
        : undefined;
      const at = latest.find((row) => row.threadId === role.sourceThreadId)?._max.createdAt;
      const groups = saved.filter((row) => row.roleId === role.id);
      return [
        role.id,
        {
          progress: facts.get(role.id)?.progress,
          grades: Object.fromEntries(
            groups.flatMap((row) => (row.grade ? [[row.grade, row.count]] : [])),
          ),
          shortlisted: count(shortlisted, role.id),
          lastActivityAt: at ? at.toISOString() : null,
          waitingOnYou:
            kind && typeof ask?.text === "string" ? { kind, text: ask.text } : null,
        },
      ];
    }),
  );
}

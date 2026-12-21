import type { Actor, RecruitingRole, RecruitingRoleRevision } from "@rakazo/contracts";
import { recruitingSearchBriefMarkdown } from "@rakazo/contracts";
import { roleSnapshotOf } from "@rakazo/domain/roles";
import { recruitingBotKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { shownPeopleNeedingRecheck } from "@rakazo/domain/search"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";

/** Each side of a change the recruiter made on the role page, as the role's agent reads it. */
const MAX_SIDE_CHARS = 6_000;

export type RolePageEdit = {
  /** What the recruiter changed on the role page, e.g. "requirements" or "memory file MEMORY.md". */
  subject: string;
  roleId?: string;
  /** Identifies this one change, so a retried save wakes the role once. */
  key: string;
  before: string;
  after: string;
  /** Saved facts that follow from the change, stated as the role agent's own save states them. */
  facts?: string[];
};

const clip = (text: string) =>
  text.length > MAX_SIDE_CHARS ? `${text.slice(0, MAX_SIDE_CHARS)}\n[…]` : text;

/**
 * Tells a role conversation's lead that the recruiter changed the role on its page, through the
 * same session input every other wake uses (candidate mail, polls, hand-backs). The text states
 * only what changed; how the lead responds lives in its instructions.
 */
export async function wakeRoleOnPageEdit(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "wakeSessions"> },
  actor: Actor,
  threadId: string,
  edit: RolePageEdit,
): Promise<void> {
  if (edit.before === edit.after) return;
  await wakeRoleLead(deps, actor, threadId, {
    roleId: edit.roleId,
    wakeKey: `role-page-edit:${edit.key}`,
    text: [
      `The recruiter changed this role's ${edit.subject} on the role page.`,
      "Before:",
      clip(edit.before) || "(empty)",
      "After:",
      clip(edit.after) || "(empty)",
      ...(edit.facts ?? []),
    ].join("\n\n"),
  });
}

/**
 * One fact for a role conversation's lead, through the same session input every other wake uses,
 * at most once per wake key. The text states facts only; how the lead responds lives in its
 * instructions.
 */
export async function wakeRoleLead(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "wakeSessions"> },
  actor: Pick<Actor, "spaceId" | "userId">,
  threadId: string,
  wake: { wakeKey: string; text: string; roleId?: string },
): Promise<boolean> {
  try {
    const sessionId = await deps.prisma.$transaction(async (tx) => {
      const thread = await tx.thread.findFirst({
        where: { id: threadId, spaceId: actor.spaceId, userId: actor.userId, activeRecruitingRoleId: wake.roleId },
        select: { botId: true, groupId: true },
      });
      if (!thread) return null;
      const members = thread.groupId
        ? await tx.chatGroupMember.findMany({
            where: { groupId: thread.groupId, bot: { archivedAt: null } },
            select: { botId: true, bot: { select: { name: true, spawnKey: true } } },
          })
        : [];
      const lead = thread.groupId
        ? members.find((member) => recruitingBotKey(member.bot) === "main")?.botId
        : thread.botId;
      if (!lead) return null;
      const submitted = await submitConversationWakeOnce(
        tx,
        { spaceId: actor.spaceId, userId: actor.userId, threadId, botId: lead },
        {
          kind: "followUp",
          trigger: "follow_up",
          payload: { internal: true, wakeKey: wake.wakeKey, text: wake.text },
        },
      );
      return submitted?.sessionId ?? null;
    });
    // The input is durable; a lost wake is repaired by the session sweep.
    if (sessionId) await deps.events.wakeSessions([sessionId]);
    return Boolean(sessionId);
  } catch (error) {
    // The change itself already committed; the role reads the current state on its next turn.
    getLogger().error("recruiting.role_wake.failed", error);
    return false;
  }
}

// The search brief omits free-text preferences and how each requirement is verified.
function requirementsText(revision: RecruitingRoleRevision) {
  const checks = revision.criteria.map(({ id, verificationMethod, confirmationRequired, expression }) =>
    ({ id, verificationMethod: verificationMethod ?? "profile", confirmationRequired, expression }),
  );
  return [
    recruitingSearchBriefMarkdown(revision),
    revision.preferences.length ? `Preferences: ${JSON.stringify(revision.preferences)}` : "",
    checks.length ? `Checks: ${JSON.stringify(checks)}` : "",
  ].filter(Boolean).join("\n");
}

export async function requirementsEdit(
  prisma: PrismaClient,
  expectedRevision: number,
  after: { role: RecruitingRole; revision: RecruitingRoleRevision },
): Promise<RolePageEdit | null> {
  if (after.revision.revision === expectedRevision) return null;
  // Compare the exact versions of this committed write, even if another edit already followed.
  try {
    const { id: roleId, spaceId, userId } = after.role;
    const row = await prisma.recruitingRoleRevision.findFirst({
      where: { roleId, revision: after.revision.revision - 1, role: { spaceId, userId } },
    });
    const before = requirementsText(roleSnapshotOf(after.role, row).revision);
    const current = requirementsText(after.revision);
    if (before === current) return null;
    const recheck = await shownPeopleNeedingRecheck(prisma, roleId).catch(() => []);
    return {
      roleId, subject: "requirements", key: after.revision.id, before, after: current,
      ...(recheck.length ? { facts: [`needingRecheck: ${JSON.stringify(recheck)}`] } : {}),
    };
  } catch (error) {
    getLogger().error("recruiting.role_wake.failed", error);
    return null;
  }
}

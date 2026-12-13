import type { StandingChoices } from "@rakazo/contracts";
import { listApprovalRules, removeApprovalRule } from "./approval-rules.js";
import type { PrismaClient } from "./client.js";
import { listRoutinesDto } from "./routines-read.js";

/** The one account memory file of standing preferences, loaded in full into every run. */
export const ACCOUNT_PREFERENCES_FILE = "preferences/recruiting-collaboration.md";

type Scope = { spaceId: string; userId: string };

type Db = Pick<PrismaClient, "actionApprovalRule" | "thread" | "routine" | "memoryDocument">;

/**
 * Every standing choice the recruiter made, in one read with its scope, for Settings and the
 * agent alike: don't-ask-again send choices (approval rules, P17), scheduled instructions
 * (routines) and the account preferences file every assistant loads. A role title means the
 * choice holds for that role only; null means every role. Each store keeps owning its records.
 */
export async function listStandingChoices(prisma: Db, actor: Scope): Promise<StandingChoices> {
  const [rules, routines, preferences] = await Promise.all([
    listApprovalRules(prisma, actor),
    listRoutinesDto(prisma, actor, { allConversations: true }),
    prisma.memoryDocument.findFirst({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        scope: "user",
        botId: null,
        path: ACCOUNT_PREFERENCES_FILE,
        content: { not: "" },
      },
      select: { path: true, content: true, revision: true, updatedAt: true },
    }),
  ]);
  const threadIds = [
    ...new Set(routines.flatMap((routine) => (routine.threadId ? [routine.threadId] : []))),
  ];
  const threads = threadIds.length
    ? await prisma.thread.findMany({
        where: { id: { in: threadIds }, spaceId: actor.spaceId, userId: actor.userId },
        select: { id: true, groupId: true, activeRecruitingRole: { select: { title: true } } },
      })
    : [];
  const roleOf = new Map(threads.map((thread) => [thread.id, thread]));
  return {
    approvals: rules
      .filter((rule) => rule.effect === "always_allow" && rule.matchKind === "role_send")
      .map((rule) => ({
        id: rule.id,
        roleTitle: rule.roleTitle ?? null,
        kind: rule.matchValue.endsWith(":reply") ? ("reply" as const) : ("first_email" as const),
        createdAt: rule.createdAt,
      })),
    schedules: routines.map((routine) => {
      const thread = routine.threadId ? roleOf.get(routine.threadId) : undefined;
      return {
        id: routine.id,
        name: routine.name,
        instruction: routine.prompt,
        crons: routine.crons,
        timezone: routine.timezone,
        active: routine.active,
        nextRunAt: routine.nextRunAt,
        roleTitle: thread?.activeRecruitingRole?.title ?? null,
        groupId: thread?.groupId ?? null,
      };
    }),
    preferences: preferences
      ? {
          path: preferences.path,
          content: preferences.content,
          revision: preferences.revision,
          updatedAt: preferences.updatedAt.toISOString(),
        }
      : null,
  };
}

/**
 * Removes one standing choice of this recruiter from its own store by id: a don't-ask-again
 * choice (never a site block or an ask-first rule) or a routine, whose queued wake the caller
 * cancels. Returns what was removed, or null when the recruiter has no such choice.
 */
export async function removeStandingChoice(
  prisma: Pick<PrismaClient, "actionApprovalRule" | "routine">,
  actor: Scope,
  id: string,
  cancelRoutineWake: (routineId: string) => Promise<unknown>,
): Promise<"approval" | "schedule" | null> {
  if (await removeApprovalRule(prisma, actor, id, "always_allow")) return "approval";
  const removed = await prisma.routine.deleteMany({
    where: { id, spaceId: actor.spaceId, userId: actor.userId },
  });
  if (!removed.count) return null;
  await cancelRoutineWake(id);
  return "schedule";
}

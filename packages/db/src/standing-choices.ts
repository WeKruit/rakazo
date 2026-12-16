import type { StandingChoices } from "@rakazo/contracts";
import {
  RecruitingCriterionSchema,
  RecruitingRoleIdealsSchema,
  recruitingCriterionText,
} from "@rakazo/contracts";
import { listApprovalRules, removeApprovalRule } from "./approval-rules.js";
import type { PrismaClient } from "./client.js";
import { readMeetingLinkChoice } from "./recruiting-meeting-links.js";
import { listRoutinesDto } from "./routines-read.js";

/** The one account memory file of standing preferences, loaded in full into every run. */
export const ACCOUNT_PREFERENCES_FILE = "preferences/recruiting-collaboration.md";
/** A role conversation's own standing preferences file, loaded in full into that role's runs. */
export const ROLE_PREFERENCES_FILE = "preferences.md";
const GROUP_SCOPE_PREFIX = "group:";

type Scope = { spaceId: string; userId: string };

type Db = Pick<
  PrismaClient,
  | "actionApprovalRule"
  | "thread"
  | "routine"
  | "memoryDocument"
  | "recruitingRole"
  | "recruitingMeetingLinkChoice"
  | "mcpServer"
>;

/**
 * Every standing choice the recruiter made, in one read with its scope, for Settings and the
 * agent alike: don't-ask-again send choices (approval rules, P17), scheduled instructions
 * (routines), the meeting tool for interview links, the account preferences file and each role's
 * own preferences file. A role title means the
 * choice holds for that role only; null means every role. Each store keeps owning its records.
 */
export async function listStandingChoices(prisma: Db, actor: Scope): Promise<StandingChoices> {
  const [rules, routines, preferences, roles, meetingLink] = await Promise.all([
    listApprovalRules(prisma, actor),
    listRoutinesDto(prisma, actor, { allConversations: true }),
    prisma.memoryDocument.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: null,
        content: { not: "" },
        OR: [
          { scope: "user", path: ACCOUNT_PREFERENCES_FILE },
          { scope: { startsWith: GROUP_SCOPE_PREFIX }, path: ROLE_PREFERENCES_FILE },
        ],
      },
      orderBy: { id: "asc" },
      select: {
        id: true,
        scope: true,
        path: true,
        content: true,
        revision: true,
        updatedAt: true,
      },
    }),
    prisma.recruitingRole.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
      orderBy: { id: "asc" },
      select: {
        id: true,
        title: true,
        currentRevision: { select: { criteria: true, ideals: true } },
      },
    }),
    readMeetingLinkChoice(prisma, actor),
  ]);
  const threadIds = [
    ...new Set(routines.flatMap((routine) => (routine.threadId ? [routine.threadId] : []))),
  ];
  const groupOf = (scope: string) =>
    scope.startsWith(GROUP_SCOPE_PREFIX) ? scope.slice(GROUP_SCOPE_PREFIX.length) : null;
  const groupIds = preferences.flatMap((doc) => groupOf(doc.scope) ?? []);
  const select = {
    id: true,
    groupId: true,
    activeRecruitingRole: { select: { id: true, title: true } },
  } as const;
  const threads =
    threadIds.length || groupIds.length
      ? await prisma.thread.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            OR: [
              { id: { in: threadIds } },
              { groupId: { in: groupIds }, group: { archivedAt: null } },
            ],
          },
          select,
        })
      : [];
  const roleOf = new Map(threads.map((thread) => [thread.id, thread]));
  const roleOfGroup = new Map(
    threads.flatMap((thread) => (thread.groupId ? [[thread.groupId, thread]] : [])),
  );
  return {
    meetingLink,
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
    preferences: [
      ...(preferences.some((doc) => doc.scope === "user")
        ? []
        : [
            {
              roleTitle: null,
              roleId: null,
              groupId: null,
              documentId: null,
              path: ACCOUNT_PREFERENCES_FILE,
              content: "",
              revision: 0,
              updatedAt: null,
            },
          ]),
      ...preferences.flatMap((doc) => {
        const groupId = groupOf(doc.scope);
        const role = groupId ? roleOfGroup.get(groupId)?.activeRecruitingRole : null;
        // A role file whose conversation is archived or no longer a role is not in force.
        if (groupId && !role) return [];
        return [
          {
            roleTitle: role?.title ?? null,
            roleId: role?.id ?? null,
            groupId,
            documentId: doc.id,
            path: doc.path,
            content: doc.content,
            revision: doc.revision,
            updatedAt: doc.updatedAt.toISOString(),
          },
        ];
      }),
    ],
    roles: roles.flatMap((role) => {
      const criteria = Array.isArray(role.currentRevision.criteria)
        ? role.currentRevision.criteria
        : [];
      const niceToHaves = criteria.flatMap((raw) => {
        const criterion = RecruitingCriterionSchema.safeParse(raw).data;
        return criterion?.priority === "preferred"
          ? [recruitingCriterionText(criterion.expression)]
          : [];
      });
      const ideals = RecruitingRoleIdealsSchema.safeParse(role.currentRevision.ideals ?? {}).data;
      const idealPeople = (ideals?.people ?? []).map(({ name, linkedinUrl }) => ({
        name,
        linkedinUrl,
      }));
      const idealCompanies = [...(ideals?.companies ?? [])];
      const idealIndustries = [...(ideals?.industries ?? [])];
      const idealBackgrounds = [...(ideals?.backgrounds ?? [])];
      if (
        !niceToHaves.length &&
        !idealPeople.length &&
        !idealCompanies.length &&
        !idealIndustries.length &&
        !idealBackgrounds.length
      )
        return [];
      return [
        {
          roleId: role.id,
          roleTitle: role.title,
          niceToHaves,
          idealPeople,
          idealCompanies,
          idealIndustries,
          idealBackgrounds,
        },
      ];
    }),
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

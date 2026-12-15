import type {
  Actor,
  ListRecruitingCandidateFocusInput,
  ListRecruitingContactTouchesInput,
  LogRecruitingContactTouchInput,
  RecruitingCandidateFocus,
  RecruitingContactSummary,
  RecruitingContactTouch,
  SetRecruitingCandidateFocusInput,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { IsolationError } from "./scope.js";

// The recruiter's own star on a person and the contacts they had outside product mail. Scope is
// (spaceId, ownerUserId) like reminders and notes; one function per operation, called by the page
// RPC and the agent's recruiting_reminders tool alike.
const owned = (actor: Actor) => ({ spaceId: actor.spaceId, ownerUserId: actor.userId });

async function requireOwnedRole(prisma: PrismaClient, actor: Actor, roleId: string) {
  const role = await prisma.recruitingRole.findFirst({
    where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!role) throw new IsolationError();
}

/** The role-candidate key ("linkedin:/in/x") of a reminder-space key ("sourced:linkedin:/in/x"). */
const roleCandidateKey = (key: string) => key.replace(/^sourced:/, "");

type FocusRow = {
  id: string;
  roleId: string | null;
  candidateKey: string;
  reason: string | null;
  createdByBotId: string | null;
  createdAt: Date;
};

async function withNextSteps(
  prisma: PrismaClient,
  actor: Actor,
  rows: readonly FocusRow[],
): Promise<RecruitingCandidateFocus[]> {
  if (!rows.length) return [];
  const reminders = await prisma.recruitingReminder.findMany({
    where: {
      ...owned(actor),
      status: "open",
      candidateKey: { in: [...new Set(rows.map((row) => row.candidateKey))] },
    },
    select: { id: true, roleId: true, candidateKey: true, title: true, dueAt: true },
    orderBy: [{ dueAt: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => {
    // A role star counts reminders of that role or of no role; keep warm counts any.
    const next = reminders.find(
      (reminder) =>
        reminder.candidateKey === row.candidateKey &&
        (row.roleId === null || reminder.roleId === null || reminder.roleId === row.roleId),
    );
    return {
      id: row.id,
      scope: row.roleId ? "role" : "account",
      roleId: row.roleId,
      candidateKey: row.candidateKey,
      reason: row.reason,
      nextStep: next
        ? { reminderId: next.id, title: next.title, dueAt: next.dueAt.toISOString() }
        : null,
      createdBy: row.createdByBotId ? "agent" : "user",
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function setRecruitingCandidateFocus(
  prisma: PrismaClient,
  actor: Actor,
  input: SetRecruitingCandidateFocusInput,
  botId?: string,
): Promise<{ item: RecruitingCandidateFocus | null }> {
  const roleId = input.scope === "role" ? (input.roleId ?? null) : null;
  if (input.scope === "role" && !roleId) throw new IsolationError();
  if (roleId) await requireOwnedRole(prisma, actor, roleId);
  const where = { ...owned(actor), roleId, candidateKey: input.candidateKey };
  if (!input.starred) {
    await prisma.recruitingCandidateFocus.deleteMany({ where });
    return { item: null };
  }
  const existing = await prisma.recruitingCandidateFocus.findFirst({ where, select: { id: true } });
  const row = existing
    ? await prisma.recruitingCandidateFocus.update({
        where: { id: existing.id },
        data: input.reason !== undefined ? { reason: input.reason || null } : {},
      })
    : await prisma.recruitingCandidateFocus.create({
        data: { ...where, reason: input.reason || null, createdByBotId: botId ?? null },
      });
  const [item] = await withNextSteps(prisma, actor, [row]);
  return { item: item ?? null };
}

/**
 * Stars for one role (its own plus the keep-warm stars of people in it) or for the whole account.
 * `withoutNextStep` keeps the ones with no open reminder: the daily and weekly check.
 */
export async function listRecruitingCandidateFocus(
  prisma: PrismaClient,
  actor: Actor,
  input: ListRecruitingCandidateFocusInput,
): Promise<{ items: RecruitingCandidateFocus[] }> {
  if (input.roleId) await requireOwnedRole(prisma, actor, input.roleId);
  const keys = input.candidateKeys?.length ? { candidateKey: { in: input.candidateKeys } } : {};
  const rows = await prisma.recruitingCandidateFocus.findMany({
    where: {
      ...owned(actor),
      ...keys,
      ...(input.roleId ? { OR: [{ roleId: input.roleId }, { roleId: null }] } : {}),
      // Stars on archived or deleted roles are not shown; keep warm has no role.
      AND: [{ OR: [{ roleId: null }, { role: { archivedAt: null } }] }],
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  let scoped = rows;
  if (input.roleId) {
    const warm = rows.filter((row) => row.roleId === null);
    if (warm.length) {
      const inRole = new Set(
        (
          await prisma.recruitingCandidate.findMany({
            where: {
              roleId: input.roleId,
              candidateKey: { in: warm.map((row) => roleCandidateKey(row.candidateKey)) },
            },
            select: { candidateKey: true },
          })
        ).map((row) => `sourced:${row.candidateKey}`),
      );
      scoped = rows.filter((row) => row.roleId !== null || inRole.has(row.candidateKey));
    }
  }
  const items = await withNextSteps(prisma, actor, scoped);
  return { items: input.withoutNextStep ? items.filter((item) => !item.nextStep) : items };
}

/** Starred people with no open reminder, across the account: the Today list's row. */
export function listRecruitingFocusWithoutNextStep(prisma: PrismaClient, actor: Actor) {
  return listRecruitingCandidateFocus(prisma, actor, { withoutNextStep: true });
}

type TouchRow = {
  id: string;
  roleId: string | null;
  candidateKey: string;
  channel: string;
  happenedAt: Date;
  outcome: string;
  nextStep: string | null;
  closedReminderIds: string[];
  createdByBotId: string | null;
  createdAt: Date;
};
const touchView = (row: TouchRow): RecruitingContactTouch => ({
  id: row.id,
  roleId: row.roleId,
  candidateKey: row.candidateKey,
  channel: row.channel as RecruitingContactTouch["channel"],
  happenedAt: row.happenedAt.toISOString(),
  outcome: row.outcome,
  nextStep: row.nextStep,
  closedReminderIds: row.closedReminderIds,
  createdBy: row.createdByBotId ? "agent" : "user",
  createdAt: row.createdAt.toISOString(),
});

/**
 * Records a contact outside product mail. Only the reminders the recruiter names are closed, and
 * only when they are the owner's open reminders for this person; nothing is sent or emailed.
 */
export async function logRecruitingContactTouch(
  prisma: PrismaClient,
  actor: Actor,
  input: LogRecruitingContactTouchInput,
  botId?: string,
  now = new Date(),
): Promise<RecruitingContactTouch> {
  if (input.roleId) await requireOwnedRole(prisma, actor, input.roleId);
  const closing = [...new Set(input.closesReminderIds ?? [])];
  return prisma.$transaction(async (tx) => {
    if (closing.length) {
      const { count } = await tx.recruitingReminder.updateMany({
        where: {
          ...owned(actor),
          id: { in: closing },
          candidateKey: input.candidateKey,
          status: "open",
        },
        data: { status: "done", completedAt: now },
      });
      if (count !== closing.length) throw new IsolationError();
    }
    const row = await tx.recruitingContactTouch.create({
      data: {
        ...owned(actor),
        roleId: input.roleId ?? null,
        candidateKey: input.candidateKey,
        channel: input.channel,
        happenedAt: input.happenedAt ? new Date(input.happenedAt) : now,
        outcome: input.outcome,
        nextStep: input.nextStep || null,
        closedReminderIds: closing,
        createdByBotId: botId ?? null,
      },
    });
    return touchView(row);
  });
}

export async function listRecruitingContactTouches(
  prisma: PrismaClient,
  actor: Actor,
  input: ListRecruitingContactTouchesInput,
): Promise<{ items: RecruitingContactTouch[] }> {
  if (input.roleId) await requireOwnedRole(prisma, actor, input.roleId);
  const rows = await prisma.recruitingContactTouch.findMany({
    where: {
      ...owned(actor),
      candidateKey: { in: input.candidateKeys },
      ...(input.roleId ? { OR: [{ roleId: input.roleId }, { roleId: null }] } : {}),
    },
    orderBy: [{ happenedAt: "desc" }, { id: "asc" }],
    take: 100,
  });
  return { items: rows.map(touchView) };
}

/**
 * The profile's "last contacted" line: email dates in this role and the owner's other open roles
 * (from the Contacts read model, stored when mail changes) and the latest logged contact.
 */
export async function recruitingContactSummary(
  prisma: PrismaClient,
  actor: Actor,
  input: { candidateKey: string; roleId: string },
): Promise<RecruitingContactSummary> {
  await requireOwnedRole(prisma, actor, input.roleId);
  const personKey = roleCandidateKey(input.candidateKey);
  const [dates, lastLogged, loggedCount] = await Promise.all([
    prisma.recruitingContactPersonRole.findMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, personKey },
      select: { roleId: true, lastContacted: true, lastReplied: true },
    }),
    prisma.recruitingContactTouch.findFirst({
      where: { ...owned(actor), candidateKey: input.candidateKey },
      orderBy: [{ happenedAt: "desc" }, { id: "asc" }],
    }),
    prisma.recruitingContactTouch.count({
      where: { ...owned(actor), candidateKey: input.candidateKey },
    }),
  ]);
  const here = dates.find((row) => row.roleId === input.roleId);
  const others = dates.filter(
    (row) => row.roleId !== input.roleId && (row.lastContacted || row.lastReplied),
  );
  const roles = others.length
    ? await prisma.recruitingRole.findMany({
        where: {
          id: { in: others.map((row) => row.roleId) },
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
        select: { id: true, title: true },
      })
    : [];
  const titles = new Map(roles.map((role) => [role.id, role.title]));
  return {
    lastEmailedHere: here?.lastContacted?.toISOString() ?? null,
    otherRoles: others
      .filter((row) => titles.has(row.roleId))
      .map((row) => ({
        roleId: row.roleId,
        title: titles.get(row.roleId) ?? "",
        lastContacted: row.lastContacted?.toISOString() ?? null,
        lastReplied: row.lastReplied?.toISOString() ?? null,
      }))
      .sort((a, b) => (b.lastContacted ?? "").localeCompare(a.lastContacted ?? "")),
    lastLogged: lastLogged ? touchView(lastLogged) : null,
    loggedCount,
  };
}

/**
 * The role candidate list's "Starred" filter over its rows `b` (role candidate key in
 * b."candidateKey"): a star of this owner in this role or kept warm, optionally with no open
 * reminder for the person in this role or in none.
 */
export function starredCandidateClause(actor: Actor, roleId: string, mode: "any" | "no_next_step") {
  const key = Prisma.sql`'sourced:' || b."candidateKey"`;
  const starred = Prisma.sql`EXISTS (SELECT 1 FROM recruiting_candidate_focus f
    WHERE f."spaceId" = ${actor.spaceId} AND f."ownerUserId" = ${actor.userId}
      AND f."candidateKey" = ${key} AND (f."roleId" = ${roleId} OR f."roleId" IS NULL))`;
  if (mode === "any") return starred;
  return Prisma.sql`${starred} AND NOT EXISTS (SELECT 1 FROM recruiting_reminders r
    WHERE r."spaceId" = ${actor.spaceId} AND r."ownerUserId" = ${actor.userId}
      AND r.status = 'open' AND r."candidateKey" = ${key}
      AND (r."roleId" = ${roleId} OR r."roleId" IS NULL))`;
}

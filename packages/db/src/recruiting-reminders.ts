import type {
  Actor,
  CreateRecruitingReminderInput,
  ListRecruitingRemindersInput,
  RecruitingReminder,
  RecruitingRemindersToolInput,
  UpdateRecruitingReminderInput,
} from "@rakazo/contracts";
import {
  LogRecruitingContactTouchInput,
  SetRecruitingCandidateFocusInput,
} from "@rakazo/contracts";
import { noReplyDueAt } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";
import {
  listRecruitingCandidateFocus,
  listRecruitingContactTouches,
  logRecruitingContactTouch,
  setRecruitingCandidateFocus,
} from "./recruiting-candidate-focus.js";
import { IsolationError } from "./scope.js";

type Tx = Prisma.TransactionClient;

type Row = {
  id: string;
  roleId: string | null;
  candidateKey: string | null;
  title: string;
  note: string | null;
  dueAt: Date;
  status: "open" | "done" | "dismissed";
  completedAt: Date | null;
  party: string | null;
  createdByBotId: string | null;
  createdAt: Date;
  threadKey: string | null;
  contactEmail: string | null;
  sentAt: Date | null;
  waitBusinessDays: number | null;
  timeZone: string | null;
  outcome: string | null;
};
const OUTCOMES = ["replied", "bounced", "opted_out"] as const;

// Scope is (spaceId, ownerUserId): recruiting tables have no organizationId, only space + user.
const owned = (actor: Actor) => ({ spaceId: actor.spaceId, ownerUserId: actor.userId });

const view = (r: Row): RecruitingReminder => ({
  id: r.id,
  roleId: r.roleId,
  candidateKey: r.candidateKey,
  title: r.title,
  note: r.note,
  dueAt: r.dueAt.toISOString(),
  status: r.status,
  completedAt: r.completedAt?.toISOString() ?? null,
  createdBy: r.createdByBotId ? "agent" : "user",
  createdAt: r.createdAt.toISOString(),
  noReply:
    r.threadKey && r.sentAt
      ? {
          threadKey: r.threadKey,
          contactEmail: r.contactEmail,
          sentAt: r.sentAt.toISOString(),
          waitBusinessDays: r.waitBusinessDays,
          timeZone: r.timeZone,
        }
      : null,
  outcome: OUTCOMES.find((outcome) => outcome === r.outcome) ?? null,
  party: r.party === "client" || r.party === "candidate" ? r.party : null,
});

/** The address inside "Name <a@b.c>", lower-cased. */
const bareAddress = (value: string) =>
  (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim().toLowerCase();

/**
 * Our latest sent message in one of a role's inbox threads (by the inbox's thread key) and
 * whether the person wrote after it, from stored mail only.
 */
async function threadFacts(db: PrismaClient | Tx, actor: Actor, roleId: string, threadKey: string) {
  const [row] = await db.$queryRaw<
    { sent_at: Date | null; to: string[] | null; received_at: Date | null }[]
  >(Prisma.sql`
    WITH thread AS (
      SELECT direction, message_at, addresses FROM recruiting_inbox_messages
      WHERE user_id=${actor.userId} AND space_id=${actor.spaceId} AND role_id=${roleId}
        AND COALESCE(thread_key,'message:'||id)=${threadKey}
        AND message_at <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    )
    SELECT (SELECT max(message_at) FROM thread WHERE direction='sent') AS sent_at,
      (SELECT addresses FROM thread WHERE direction='sent' ORDER BY message_at DESC LIMIT 1) AS "to",
      (SELECT max(message_at) FROM thread WHERE direction='received') AS received_at`);
  return row;
}

function validTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

async function requireOwnedRole(prisma: PrismaClient, actor: Actor, roleId: string) {
  const role = await prisma.recruitingRole.findFirst({
    where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!role) throw new IsolationError();
}

export async function listRecruitingReminders(
  prisma: PrismaClient,
  actor: Actor,
  input: ListRecruitingRemindersInput,
  now = new Date(),
) {
  const keys = [...new Set([input.candidateKey, ...(input.candidateKeys ?? [])])].filter(
    (key): key is string => !!key,
  );
  const where = {
    ...owned(actor),
    ...(keys.length ? { candidateKey: { in: keys } } : {}),
    ...(input.roleId ? { roleId: input.roleId } : {}),
    ...(input.threadKey ? { threadKey: input.threadKey } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.dueBefore ? { dueAt: { lt: new Date(input.dueBefore) } } : {}),
  };
  const [rows, overdueCount] = await Promise.all([
    prisma.recruitingReminder.findMany({ where, orderBy: [{ dueAt: "asc" }, { id: "asc" }] }),
    // Overdue = open and past due, within the same role/candidate filters.
    prisma.recruitingReminder.count({
      where: { ...where, status: "open", dueAt: { lt: now } },
    }),
  ]);
  return { items: rows.map(view), overdueCount };
}

export async function createRecruitingReminder(
  prisma: PrismaClient,
  actor: Actor,
  input: CreateRecruitingReminderInput,
  botId?: string,
) {
  if (input.roleId) await requireOwnedRole(prisma, actor, input.roleId);
  if (!input.noReply) {
    if (!input.dueAt) throw new Error("Give dueAt.");
    const row = await prisma.recruitingReminder.create({
      data: {
        spaceId: actor.spaceId,
        ownerUserId: actor.userId,
        roleId: input.roleId ?? null,
        candidateKey: input.candidateKey ?? null,
        title: input.title,
        note: input.note ?? null,
        dueAt: new Date(input.dueAt),
        party: input.party ?? null,
        createdByBotId: botId ?? null,
      },
    });
    return view(row);
  }
  const { threadKey, waitBusinessDays, timeZone } = input.noReply;
  if (!input.roleId) throw new Error("A reminder on an email thread needs the thread's roleId.");
  if (waitBusinessDays !== undefined && (!timeZone || !validTimeZone(timeZone)))
    throw new Error("Give a valid IANA timeZone with waitBusinessDays.");
  if (waitBusinessDays === undefined && !input.dueAt)
    throw new Error("Give dueAt or noReply.waitBusinessDays.");
  const facts = await threadFacts(prisma, actor, input.roleId, threadKey);
  if (!facts?.sent_at) throw new Error("No email has been sent in this thread yet.");
  if (facts.received_at && facts.received_at > facts.sent_at)
    throw new Error("They already replied after the latest email in this thread.");
  const sentAt = facts.sent_at;
  const dueAt =
    waitBusinessDays !== undefined
      ? noReplyDueAt(sentAt, waitBusinessDays, timeZone!)
      : new Date(input.dueAt!);
  const fields = {
    title: input.title,
    note: input.note ?? null,
    dueAt,
    candidateKey: input.candidateKey ?? null,
    contactEmail: facts.to?.[0] ? bareAddress(facts.to[0]) : null,
    sentAt,
    waitBusinessDays: waitBusinessDays ?? null,
    timeZone: waitBusinessDays !== undefined ? timeZone! : null,
    party: input.party ?? null,
  };
  // One wait per thread: setting it again moves the open one (changing the date, T17).
  const open = await prisma.recruitingReminder.findFirst({
    where: { ...owned(actor), roleId: input.roleId, threadKey, status: "open" },
    select: { id: true },
  });
  const row = open
    ? await prisma.recruitingReminder.update({
        where: { id: open.id },
        data: { ...fields, outcome: null },
      })
    : await prisma.recruitingReminder.create({
        data: {
          ...fields,
          spaceId: actor.spaceId,
          ownerUserId: actor.userId,
          roleId: input.roleId,
          threadKey,
          createdByBotId: botId ?? null,
        },
      });
  return view(row);
}

export async function updateRecruitingReminder(
  prisma: PrismaClient,
  actor: Actor,
  input: UpdateRecruitingReminderInput,
  now = new Date(),
) {
  const found = await prisma.recruitingReminder.findFirst({
    where: { id: input.id, ...owned(actor) },
  });
  if (!found) throw new IsolationError();
  const row = await prisma.recruitingReminder.update({
    where: { id: found.id },
    data: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      // A date the recruiter picks replaces a weekday rule.
      ...(input.dueAt !== undefined ? { dueAt: new Date(input.dueAt), waitBusinessDays: null } : {}),
      ...(input.status !== undefined
        ? { status: input.status, completedAt: input.status === "done" ? now : null }
        : {}),
    },
  });
  return view(row);
}

export async function deleteRecruitingReminder(prisma: PrismaClient, actor: Actor, id: string) {
  const { count } = await prisma.recruitingReminder.deleteMany({
    where: { id, ...owned(actor) },
  });
  if (!count) throw new IsolationError();
  return { ok: true as const };
}

/** Agent-tool op mapping; a created reminder is attributed to the run's bot. */
export function executeRecruitingRemindersTool(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
  input: Exclude<
    RecruitingRemindersToolInput,
    { operation: "today" | "mark_handled" | "clear_failed_send" }
  >,
) {
  switch (input.operation) {
    case "list": {
      const { operation: _, ...rest } = input;
      return listRecruitingReminders(prisma, actor, rest);
    }
    case "create": {
      const { operation: _, ...rest } = input;
      return createRecruitingReminder(prisma, actor, rest, botId);
    }
    case "update": {
      const { operation: _, ...rest } = input;
      return updateRecruitingReminder(prisma, actor, rest);
    }
    case "delete":
      return deleteRecruitingReminder(prisma, actor, input.id);
    case "star": {
      const { operation: _, ...rest } = input;
      return setRecruitingCandidateFocus(
        prisma,
        actor,
        SetRecruitingCandidateFocusInput.parse(rest),
        botId,
      );
    }
    case "starred": {
      const { operation: _, ...rest } = input;
      return listRecruitingCandidateFocus(prisma, actor, rest);
    }
    case "log_contact": {
      const { operation: _, ...rest } = input;
      return logRecruitingContactTouch(
        prisma,
        actor,
        LogRecruitingContactTouchInput.parse(rest),
        botId,
      );
    }
    case "contact_log": {
      const { operation: _, ...rest } = input;
      return listRecruitingContactTouches(prisma, actor, rest);
    }
  }
}

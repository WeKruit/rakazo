import type { Actor, RecruitingTodayItem, RecruitingTodayOutput } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, pendingInputAttention } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./generated/prisma/client.js";
import { readRepliesToHandle } from "./recruiting-global-inbox.js";
import { listRecruitingReminders } from "./recruiting-reminders.js";

type Card = Extract<RecruitingTodayItem, { kind: "card" }>;
type Reminder = Extract<RecruitingTodayItem, { kind: "reminder" }>;

const firstLine = (text: unknown) =>
  typeof text === "string"
    ? (text
        .split(/\r?\n/u)
        .find((line) => line.trim())
        ?.trim()
        .slice(0, 200) ?? null)
    : null;

/** Cards still waiting for the recruiter: the pending-card fact the role list reads, one per card. */
async function waitingCards(prisma: PrismaClient, actor: Actor): Promise<Card[]> {
  const rows = await prisma.$queryRaw<
    {
      id: string;
      group_id: string;
      name: string;
      role_id: string | null;
      at: Date;
      blocks: unknown;
    }[]
  >(Prisma.sql`
    SELECT m.id, g.id AS group_id, g.name, t."activeRecruitingRoleId" AS role_id, m."createdAt" AS at, m.blocks
    FROM messages m JOIN runs run ON run.id=m."runId" AND run."threadId"=m."threadId"
    JOIN threads t ON t.id=m."threadId" JOIN chat_groups g ON g.id=t."groupId"
    WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND g."archivedAt" IS NULL
      AND m.role='bot' AND run.status::text = ANY(${[...ACTIVE_RUN_STATUSES]}::text[])
      AND m.blocks @> '[{"kind":"ask","status":"pending"}]'::jsonb
    ORDER BY m."createdAt", m.id LIMIT 100`);
  return rows.flatMap((row) => {
    const card = pendingInputAttention(row.blocks);
    if (!card || !Array.isArray(row.blocks)) return [];
    const ask = row.blocks.find(
      (block) =>
        block?.kind === "ask" &&
        block.status === "pending" &&
        (card === "question" || typeof block.approvalEffectId === "string"),
    );
    return [
      {
        kind: "card" as const,
        card,
        messageId: row.id,
        groupId: row.group_id,
        groupName: row.name,
        roleId: row.role_id,
        title: firstLine(ask?.text),
        at: row.at.toISOString(),
      },
    ];
  });
}

/**
 * The recruiter's Today list (PM review 12-15, section 04): due reminders first, then replies to
 * answer (longest waiting first), cards to decide, then due "no reply" checks; later reminders
 * apart. Each source is read on its own, so one that fails is named instead of counted as zero.
 */
export async function readRecruitingToday(
  prisma: PrismaClient,
  actor: Actor,
  now = new Date(),
): Promise<RecruitingTodayOutput> {
  const [reminders, replies, cards, roles] = await Promise.allSettled([
    listRecruitingReminders(prisma, actor, { status: "open" }, now),
    readRepliesToHandle(prisma, actor),
    waitingCards(prisma, actor),
    prisma.recruitingRole.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      select: { id: true, title: true },
    }),
  ]);
  const titles = new Map(
    roles.status === "fulfilled" ? roles.value.map((role) => [role.id, role.title]) : [],
  );
  const reminderItems: Reminder[] =
    reminders.status === "fulfilled"
      ? reminders.value.items.map((reminder) => ({
          kind: "reminder",
          reminder,
          roleTitle: reminder.roleId ? (titles.get(reminder.roleId) ?? null) : null,
        }))
      : [];
  const due = reminderItems.filter((item) => Date.parse(item.reminder.dueAt) <= now.getTime());
  const unavailable: RecruitingTodayOutput["unavailable"] = [];
  if (reminders.status === "rejected") unavailable.push("reminders");
  if (replies.status === "rejected") unavailable.push("mail");
  if (cards.status === "rejected") unavailable.push("cards");
  return {
    now: [
      ...due.filter((item) => !item.reminder.noReply || item.reminder.outcome === "bounced"),
      ...(replies.status === "fulfilled"
        ? replies.value.map((row) => ({
            kind: "reply" as const,
            roleId: row.role_id,
            roleTitle: titles.get(row.role_id) ?? "",
            threadKey: row.view_key,
            providerMessageId: row.provider_message_id,
            from: row.sender,
            subject: row.subject,
            at: row.latest_incoming_at.toISOString(),
          }))
        : []),
      ...(cards.status === "fulfilled" ? cards.value : []),
      ...due.filter((item) => item.reminder.noReply && item.reminder.outcome !== "bounced"),
    ],
    later: reminderItems.filter((item) => Date.parse(item.reminder.dueAt) > now.getTime()),
    unavailable,
    checkedAt: now.toISOString(),
  };
}

import type { Actor, RecruitingTodayInput, RecruitingTodayItem, RecruitingTodayOutput } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, pendingInputAttention } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { listRecruitingCandidateFocus } from "../candidates/recruiting-candidate-focus.js";
import { readRepliesToHandle } from "../mail/recruiting-global-inbox.js";
import { listRecruitingReminders } from "./recruiting-reminders.js";

type Card = Extract<RecruitingTodayItem, { kind: "card" }>;
type FailedSend = Extract<RecruitingTodayItem, { kind: "failed_send" }>;
type Starred = RecruitingTodayOutput["starredWithoutNextStep"][number];
type Reminder = Extract<RecruitingTodayItem, { kind: "reminder" }>;

const firstLine = (text: unknown) =>
  typeof text === "string"
    ? (text
        .split(/\r?\n/u)
        .find((line) => line.trim())
        ?.trim()
        .slice(0, 200) ?? null)
    : null;

/**
 * Cards still waiting for the recruiter, one per card: a card whose turn waits on it, and a
 * question the agent left open while it kept working, which stays open after its turn ends
 * (closed-asks.ts) until the recruiter answers it.
 */
async function waitingCards(prisma: PrismaClient, actor: Actor, roleId?: string): Promise<Card[]> {
  const active = [...ACTIVE_RUN_STATUSES];
  const rows = await prisma.$queryRaw<
    {
      id: string;
      group_id: string;
      name: string;
      role_id: string | null;
      at: Date;
      blocks: unknown;
      turn_waits: boolean;
    }[]
  >(Prisma.sql`
    SELECT * FROM (
      SELECT m.id, g.id AS group_id, g.name, t."activeRecruitingRoleId" AS role_id, m."createdAt" AS at,
        m.blocks, true AS turn_waits
      FROM messages m JOIN runs run ON run.id=m."runId" AND run."threadId"=m."threadId"
      JOIN threads t ON t.id=m."threadId" JOIN chat_groups g ON g.id=t."groupId"
      WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND g."archivedAt" IS NULL
        AND m.role='bot' AND run.status::text = ANY(${active}::text[])
        AND m.blocks @> '[{"kind":"ask","status":"pending"}]'::jsonb
      UNION ALL
      SELECT m.id, g.id, g.name, t."activeRecruitingRoleId", m."createdAt", m.blocks, false
      FROM messages m JOIN threads t ON t.id=m."threadId" JOIN chat_groups g ON g.id=t."groupId"
      WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND g."archivedAt" IS NULL
        AND m.role='bot' AND m.blocks @> '[{"kind":"ask","heldOpen":true,"status":"pending"}]'::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM runs run WHERE run.id=m."runId" AND run."threadId"=m."threadId"
            AND run.status::text = ANY(${active}::text[]))
    ) cards
    ${roleId ? Prisma.sql`WHERE role_id=${roleId}` : Prisma.empty}
    ORDER BY at, id LIMIT 100`);
  return rows.flatMap((row) => {
    if (!Array.isArray(row.blocks)) return [];
    // After its turn ends only a held-open question is still open on the card.
    const blocks = row.turn_waits
      ? row.blocks
      : row.blocks.filter((block) => block?.kind !== "ask" || block.heldOpen === true);
    const card = pendingInputAttention(blocks);
    if (!card) return [];
    const ask = blocks.find(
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

const failedSendKey = (effectId: string) => `failed_send:${effectId}`;

/**
 * Outside actions the recruiter approved on a card whose stored outcome is a failure (the effect
 * ledger's "failed", never "uncertain": an unknown outcome is not a failure), from the last two
 * weeks. A later success of the same kind in the same conversation, or the recruiter's Done,
 * takes it off.
 */
async function failedSends(prisma: PrismaClient, actor: Actor, now: Date, roleId?: string): Promise<FailedSend[]> {
  const since = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<
    {
      effect_id: string;
      message_id: string;
      group_id: string;
      name: string;
      role_id: string | null;
      at: Date;
      blocks: unknown;
    }[]
  >(Prisma.sql`
    SELECT e.id AS effect_id, m.id AS message_id, g.id AS group_id, g.name,
           t."activeRecruitingRoleId" AS role_id, e."updatedAt" AS at, m.blocks
    FROM external_effects e JOIN runs run ON run.id=e."runId"
    JOIN threads t ON t.id=run."threadId" JOIN chat_groups g ON g.id=t."groupId"
    JOIN messages m ON m."threadId"=t.id
      AND m.blocks @> jsonb_build_array(jsonb_build_object('kind','ask','approvalEffectId',e.id))
    WHERE e."spaceId"=${actor.spaceId} AND e.status='failed' AND e."updatedAt" >= ${since}
      ${roleId ? Prisma.sql`AND t."activeRecruitingRoleId"=${roleId}` : Prisma.empty}
      AND run."userId"=${actor.userId} AND t."userId"=${actor.userId} AND g."archivedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM external_effects later JOIN runs lr ON lr.id=later."runId"
        WHERE later."spaceId"=e."spaceId" AND later.kind=e.kind AND later.status='completed'
          AND lr."threadId"=t.id AND later."createdAt" > e."createdAt")
      AND NOT EXISTS (SELECT 1 FROM recruiting_today_cleared c
        WHERE c.user_id=${actor.userId} AND c.space_id=${actor.spaceId}
          AND c.item_key='failed_send:'||e.id)
    ORDER BY e."updatedAt", e.id LIMIT 50`);
  return rows.map((row) => {
    const ask = Array.isArray(row.blocks)
      ? row.blocks.find((block) => block?.kind === "ask" && block.approvalEffectId === row.effect_id)
      : undefined;
    return {
      kind: "failed_send" as const,
      effectId: row.effect_id,
      messageId: row.message_id,
      groupId: row.group_id,
      groupName: row.name,
      roleId: row.role_id,
      title: firstLine(ask?.text),
      at: row.at.toISOString(),
    };
  });
}

/** Clears an approved send that failed from Today; only the owner's own failed effects. */
export async function clearRecruitingFailedSend(
  prisma: PrismaClient,
  actor: Actor,
  effectId: string,
): Promise<void> {
  const [owned] = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT e.id FROM external_effects e JOIN runs run ON run.id=e."runId"
    WHERE e.id=${effectId} AND e."spaceId"=${actor.spaceId} AND run."userId"=${actor.userId}
      AND e.status='failed'`);
  if (!owned) throw new IsolationError();
  const key = { userId: actor.userId, spaceId: actor.spaceId, itemKey: failedSendKey(effectId) };
  await prisma.recruitingTodayCleared.upsert({
    where: { userId_spaceId_itemKey: key },
    create: key,
    update: {},
  });
}

/** Starred people with no next step, named from the role they were found in. */
async function starredWithoutNextStep(prisma: PrismaClient, actor: Actor, roleId?: string): Promise<Starred[]> {
  const { items } = await listRecruitingCandidateFocus(prisma, actor, { roleId, withoutNextStep: true });
  if (!items.length) return [];
  const keys = [...new Set(items.map((item) => item.candidateKey.replace(/^sourced:/u, "")))];
  const people = await prisma.$queryRaw<
    {
      role_id: string;
      candidate_key: string;
      name: string | null;
      title: string;
      group_id: string | null;
    }[]
  >(Prisma.sql`
    SELECT c."roleId" AS role_id, c."candidateKey" AS candidate_key,
           COALESCE(c."contactName", c."sourcingName") AS name, r.title,
           (SELECT t."groupId" FROM threads t WHERE t."activeRecruitingRoleId"=r.id
              AND t."userId"=${actor.userId} AND t."groupId" IS NOT NULL
            ORDER BY t."createdAt" LIMIT 1) AS group_id
    FROM recruiting_candidates c JOIN recruiting_roles r ON r.id=c."roleId"
    WHERE c."candidateKey" = ANY(${keys}::text[]) AND r."spaceId"=${actor.spaceId}
      AND r."userId"=${actor.userId} AND r."archivedAt" IS NULL
      ${roleId ? Prisma.sql`AND c."roleId"=${roleId}` : Prisma.empty}
    ORDER BY c."roleId"`);
  return items.map((item) => {
    const key = item.candidateKey.replace(/^sourced:/u, "");
    const rows = people.filter((row) => row.candidate_key === key);
    const home = rows.find((row) => row.role_id === item.roleId) ?? rows[0];
    return {
      candidateKey: item.candidateKey,
      roleId: item.roleId,
      roleTitle: home?.title ?? null,
      groupId: home?.group_id ?? null,
      name: home?.name ?? null,
      reason: item.reason,
      starredAt: item.createdAt,
    };
  });
}

/**
 * The recruiter's Today list (PM review 12-15, section 04): due reminders first, then replies to
 * answer (longest waiting first), approved sends that failed, cards to decide, then due "no reply"
 * checks; later reminders and starred people without a next step apart. Each source is read on its own, so one that fails is named instead of counted as zero.
 */
export async function readRecruitingToday(
  prisma: PrismaClient,
  actor: Actor,
  { roleId, replyCursor }: RecruitingTodayInput = {},
  now = new Date(),
): Promise<RecruitingTodayOutput> {
  const [reminders, replies, cards, failed, starred, roles] = await Promise.allSettled([
    replyCursor ? { items: [] } : listRecruitingReminders(prisma, actor, { status: "open", roleId }, now),
    readRepliesToHandle(prisma, actor, roleId, replyCursor),
    replyCursor ? [] : waitingCards(prisma, actor, roleId),
    replyCursor ? [] : failedSends(prisma, actor, now, roleId),
    replyCursor ? [] : starredWithoutNextStep(prisma, actor, roleId),
    prisma.recruitingRole.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, id: roleId },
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
  if (failed.status === "rejected") unavailable.push("sends");
  if (starred.status === "rejected") unavailable.push("starred");
  return {
    nextReplyCursor: replies.status === "fulfilled" ? replies.value.nextCursor : null,
    now: [
      ...due.filter((item) => !item.reminder.noReply || item.reminder.outcome === "bounced"),
      ...(replies.status === "fulfilled"
        ? replies.value.items.map((row) => ({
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
      ...(failed.status === "fulfilled" ? failed.value : []),
      ...(cards.status === "fulfilled" ? cards.value : []),
      ...due.filter((item) => item.reminder.noReply && item.reminder.outcome !== "bounced"),
    ],
    later: reminderItems.filter((item) => Date.parse(item.reminder.dueAt) > now.getTime()),
    starredWithoutNextStep: starred.status === "fulfilled" ? starred.value : [],
    unavailable,
    checkedAt: now.toISOString(),
  };
}

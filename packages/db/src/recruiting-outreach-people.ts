import type { Actor } from "@rakazo/contracts";
import { Prisma, type PrismaClient } from "./client.js";

/** What the mail service says about one person a role campaign emails. */
export type OutreachPersonStatus =
  | "waiting"
  | "sent"
  | "replied"
  | "paused"
  | "stopped"
  | "bounced"
  | "unsubscribed";

export type OutreachPersonObservation = {
  email: string;
  status: OutreachPersonStatus;
  queuedAt?: Date | null;
  lastSentAt?: Date | null;
  lastReplyAt?: Date | null;
  nextAt?: Date | null;
  /** The mail service's own interest code (1–4 interested or further); null when it has none. */
  interest?: number | null;
};

/** The mail service's interest codes that mean interested or further along. */
export const INTERESTED_CODES = [1, 2, 3, 4] as const;

/**
 * Saves one observation of a role campaign's people in one statement. A row already observed later
 * is left alone, so a slow background pass cannot overwrite a send receipt written after it.
 */
export async function saveOutreachPeople(
  prisma: Pick<PrismaClient, "$executeRaw">,
  owner: {
    userId: string;
    spaceId: string;
    mcpServerId: string;
    campaignId: string;
    roleId: string | null;
  },
  people: readonly OutreachPersonObservation[],
  observedAt: Date,
) {
  if (!people.length) return 0;
  const column = <T>(pick: (person: OutreachPersonObservation) => T) => people.map(pick);
  const time = (value: Date | null | undefined) => value ?? null;
  return prisma.$executeRaw(Prisma.sql`
    INSERT INTO recruiting_outreach_people AS o ("userId","spaceId","mcpServerId","campaignId",email,
      "roleId",status,"queuedAt","lastSentAt","lastReplyAt","nextAt",interest,"observedAt")
    SELECT ${owner.userId}, ${owner.spaceId}, ${owner.mcpServerId}, ${owner.campaignId}, p.email,
      ${owner.roleId}, p.status, p.queued, p.sent, p.reply, p.next, p.interest, ${observedAt}
    FROM unnest(
      ${column((p) => p.email.trim().toLowerCase())}::text[],
      ${column((p) => p.status)}::text[],
      ${column((p) => time(p.queuedAt))}::timestamp[],
      ${column((p) => time(p.lastSentAt))}::timestamp[],
      ${column((p) => time(p.lastReplyAt))}::timestamp[],
      ${column((p) => time(p.nextAt))}::timestamp[],
      ${column((p) => p.interest ?? null)}::int[]
    ) AS p(email, status, queued, sent, reply, next, interest)
    ON CONFLICT ("userId","spaceId","mcpServerId","campaignId",email) DO UPDATE SET
      "roleId" = COALESCE(EXCLUDED."roleId", o."roleId"),
      status = EXCLUDED.status,
      "queuedAt" = COALESCE(EXCLUDED."queuedAt", o."queuedAt"),
      "lastSentAt" = GREATEST(EXCLUDED."lastSentAt", o."lastSentAt"),
      "lastReplyAt" = GREATEST(EXCLUDED."lastReplyAt", o."lastReplyAt"),
      "nextAt" = EXCLUDED."nextAt",
      interest = EXCLUDED.interest,
      "observedAt" = EXCLUDED."observedAt"
    WHERE o."observedAt" <= EXCLUDED."observedAt"
  `);
}

/**
 * A bounce or opt-out the mail service reports ends this role's "remind me if no reply" waits
 * for that address: a bounce is due now as an address to check, an opt-out stops the wait.
 */
export async function applyOutreachStatusToReminders(
  prisma: Pick<PrismaClient, "$executeRaw">,
  owner: { userId: string; spaceId: string; roleId: string | null },
  people: readonly OutreachPersonObservation[],
  now = new Date(),
) {
  const ended = people.filter((p) => p.status === "bounced" || p.status === "unsubscribed");
  if (!owner.roleId || !ended.length) return 0;
  return prisma.$executeRaw(Prisma.sql`
    UPDATE recruiting_reminders r SET
      outcome = CASE WHEN p.status = 'bounced' THEN 'bounced' ELSE 'opted_out' END,
      status = CASE WHEN p.status = 'bounced' THEN r.status ELSE 'dismissed'::"RecruitingReminderStatus" END,
      "dueAt" = CASE WHEN p.status = 'bounced' THEN LEAST(r."dueAt", ${now}) ELSE r."dueAt" END,
      "updatedAt" = ${now}
    FROM unnest(
      ${ended.map((p) => p.email.trim().toLowerCase())}::text[],
      ${ended.map((p) => p.status)}::text[]
    ) AS p(email, status)
    WHERE r."ownerUserId" = ${owner.userId} AND r."spaceId" = ${owner.spaceId}
      AND r."roleId" = ${owner.roleId} AND r."threadKey" IS NOT NULL AND r.status = 'open'
      AND r.outcome IS NULL AND r."contactEmail" = p.email
  `);
}

export type SentPerson = {
  email: string;
  name: string | null;
  roleId: string | null;
  roleTitle: string | null;
  roleArchived: boolean;
  status: OutreachPersonStatus;
  lastSentAt: string | null;
  lastReplyAt: string | null;
  nextAt: string | null;
  /** The mail service marks this person interested or further along. */
  interested: boolean;
  observedAt: string;
};

/**
 * The people this account emails or is about to, newest activity first, one row per person and
 * role. Reads only the stored observation: no mail service call while answering.
 */
export async function readSentPeople(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: {
    /** A role id or its role-<id> directory address. */
    roleId?: string;
    /** The role whose conversation this is, for an agent reading from a role chat. */
    threadId?: string;
    email?: string;
    /** Only people in this state; the counts still cover everyone the read matches. */
    status?: OutreachPersonStatus;
    /** Only people the mail service marks interested or further along. */
    interested?: boolean;
    offset: number;
    limit: number;
  },
): Promise<{
  items: SentPerson[];
  nextOffset: number | null;
  counts: { emailed: number; waiting: number; replied: number; interested: number };
}> {
  // The role whose conversation this is (an agent reading from a role chat).
  const threadRole = input.threadId
    ? ((
        await prisma.$queryRaw<{ role_id: string | null }[]>(Prisma.sql`
          SELECT t."activeRecruitingRoleId" AS role_id FROM threads t
          WHERE t.id = ${input.threadId} AND t."userId" = ${actor.userId} AND t."spaceId" = ${actor.spaceId}`)
      )[0]?.role_id ?? "")
    : null;
  const rows = await prisma.$queryRaw<
    {
      email: string;
      name: string | null;
      role_id: string | null;
      role_title: string | null;
      role_archived: boolean;
      status: OutreachPersonStatus;
      last_sent_at: Date | null;
      last_reply_at: Date | null;
      next_at: Date | null;
      interested: boolean;
      observed_at: Date;
      emailed: bigint;
      waiting: bigint;
      replied: bigint;
      interested_total: bigint;
    }[]
  >(Prisma.sql`
    WITH outreach AS (
      SELECT DISTINCT ON (o.email, o."roleId") o.email, o."roleId" AS role_id, o.status,
        o."lastSentAt" AS last_sent_at, o."lastReplyAt" AS last_reply_at, o."nextAt" AS next_at,
        o."observedAt" AS observed_at, NULL::text AS name,
        COALESCE(o.interest = ANY(${[...INTERESTED_CODES]}::int[]), false) AS interested
      FROM recruiting_outreach_people o
      WHERE o."userId" = ${actor.userId} AND o."spaceId" = ${actor.spaceId}
        ${input.roleId ? Prisma.sql`AND (o."roleId" = ${input.roleId} OR 'role-' || o."roleId" = ${input.roleId})` : Prisma.empty}
        ${threadRole !== null ? Prisma.sql`AND o."roleId" = ${threadRole}` : Prisma.empty}
        ${input.email ? Prisma.sql`AND o.email = lower(${input.email})` : Prisma.empty}
      ORDER BY o.email, o."roleId", o."observedAt" DESC
    ), contacted AS (
      -- People emailed outside this product's own sends (a role's CRM-imported email sets) are on
      -- the stored Contacts record with their last email and reply; the mail connection cannot
      -- read those campaigns. A person this product's own sends list (for any role) is not
      -- repeated: their sends say which roles emailed them, and a contact on several roles
      -- carries one last email for all of them.
      SELECT DISTINCT ON (lower(cp.email)) lower(cp.email) AS email,
        ${
          input.roleId
            ? Prisma.sql`(SELECT id FROM recruiting_roles WHERE id = ${input.roleId} OR 'role-' || id = ${input.roleId} LIMIT 1)`
            : threadRole !== null
              ? Prisma.sql`${threadRole}::text`
              : Prisma.sql`cp.role_ids[1]`
        } AS role_id,
        CASE WHEN cp.last_replied IS NOT NULL THEN 'replied' ELSE 'sent' END AS status,
        cp.last_contacted AS last_sent_at, cp.last_replied AS last_reply_at, NULL::timestamp AS next_at,
        GREATEST(cp.last_replied, cp.last_contacted) AS observed_at, cp.name, false AS interested
      FROM recruiting_contact_people cp
      WHERE cp.user_id = ${actor.userId} AND cp.space_id = ${actor.spaceId}
        AND cp.email LIKE '%@%' AND (cp.last_contacted IS NOT NULL OR cp.last_replied IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM recruiting_outreach_people o
          WHERE o."userId" = ${actor.userId} AND o."spaceId" = ${actor.spaceId}
            AND o.email = lower(cp.email))
        ${
          input.roleId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM unnest(cp.role_ids) rid WHERE rid = ${input.roleId} OR 'role-' || rid = ${input.roleId})`
            : Prisma.empty
        }
        ${threadRole !== null ? Prisma.sql`AND ${threadRole} = ANY(cp.role_ids)` : Prisma.empty}
        ${input.email ? Prisma.sql`AND lower(cp.email) = lower(${input.email})` : Prisma.empty}
      ORDER BY lower(cp.email), GREATEST(cp.last_replied, cp.last_contacted) DESC
    ), people AS (
      SELECT * FROM outreach UNION ALL SELECT * FROM contacted
    ), totals AS (
      SELECT count(*) FILTER (WHERE last_sent_at IS NOT NULL) AS emailed,
        count(*) FILTER (WHERE status = 'waiting') AS waiting,
        count(*) FILTER (WHERE status = 'replied') AS replied,
        count(*) FILTER (WHERE interested) AS interested_total
      FROM people
    ), page AS (
      -- Counts cover everyone the read matches; names, roles and archive state only the page shown
      -- (an account can hold 170k+ Contacts rows, so nothing per person runs before the limit).
      SELECT people.*, totals.emailed, totals.waiting, totals.replied, totals.interested_total
      FROM people CROSS JOIN totals
      WHERE true ${input.status ? Prisma.sql`AND people.status = ${input.status}` : Prisma.empty}
        ${input.interested ? Prisma.sql`AND people.interested` : Prisma.empty}
      ORDER BY GREATEST(last_reply_at, last_sent_at, next_at) DESC NULLS LAST, email
      OFFSET ${input.offset} LIMIT ${input.limit + 1}
    ), names AS (
      SELECT DISTINCT ON (p.email, p.role_id) p.email, p.role_id, cp.name
      FROM page p JOIN recruiting_contact_people cp ON lower(cp.email) = p.email
      WHERE p.name IS NULL AND cp.user_id = ${actor.userId} AND cp.space_id = ${actor.spaceId}
        AND cp.name IS NOT NULL
      ORDER BY p.email, p.role_id, (p.role_id = ANY(cp.role_ids)) DESC
    )
    SELECT p.email, p.role_id, p.status, p.last_sent_at, p.last_reply_at, p.next_at, p.observed_at,
      p.interested, p.emailed, p.waiting, p.replied, p.interested_total, COALESCE(p.name, n.name) AS name,
      -- A Contacts person on a CRM role that no product role maps to carries "crm:<id>".
      COALESCE(r.title, cr."roleLabel") AS role_title,
      -- The same test as an open role: neither the role nor its chat is archived.
      (r.id IS NOT NULL AND (r."archivedAt" IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM threads t LEFT JOIN chat_groups g ON g.id = t."groupId"
          LEFT JOIN bots b ON b.id = t."botId"
        WHERE t.id = r."sourceThreadId" AND (g."archivedAt" IS NULL AND g.id IS NOT NULL
          OR b."archivedAt" IS NULL AND b.id IS NOT NULL)))) AS role_archived
    FROM page p
    LEFT JOIN names n ON n.email = p.email AND n.role_id IS NOT DISTINCT FROM p.role_id
    LEFT JOIN recruiting_roles r ON r.id = p.role_id
      AND r."userId" = ${actor.userId} AND r."spaceId" = ${actor.spaceId}
    LEFT JOIN recruiting_crm_roles cr ON p.role_id LIKE 'crm:%' AND cr.id = substr(p.role_id, 5)
      AND cr."userId" = ${actor.userId} AND cr."spaceId" = ${actor.spaceId}
    ORDER BY GREATEST(p.last_reply_at, p.last_sent_at, p.next_at) DESC NULLS LAST, p.email
  `);
  const iso = (value: Date | null) => value?.toISOString() ?? null;
  return {
    items: rows.slice(0, input.limit).map((row) => ({
      email: row.email,
      name: row.name,
      roleId: row.role_id,
      roleTitle: row.role_title,
      roleArchived: row.role_archived,
      status: row.status,
      lastSentAt: iso(row.last_sent_at),
      lastReplyAt: iso(row.last_reply_at),
      nextAt: iso(row.next_at),
      interested: row.interested,
      observedAt: row.observed_at.toISOString(),
    })),
    nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
    counts: {
      emailed: Number(rows[0]?.emailed ?? 0),
      waiting: Number(rows[0]?.waiting ?? 0),
      replied: Number(rows[0]?.replied ?? 0),
      interested: Number(rows[0]?.interested_total ?? 0),
    },
  };
}

/**
 * The account's role campaigns, of roles not deleted, whose people were last observed before
 * `before` (or never).
 */
export async function staleRoleCampaigns(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  before: Date,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT c.id FROM recruiting_role_campaigns c
    WHERE c."userId" = ${actor.userId} AND c."spaceId" = ${actor.spaceId}
      AND c."roleId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM recruiting_outreach_people o
        WHERE o."userId" = c."userId" AND o."spaceId" = c."spaceId"
          AND o."mcpServerId" = c."mcpServerId" AND o."campaignId" = c."campaignId"
          AND o."observedAt" >= ${before})
    ORDER BY c."updatedAt" DESC
    LIMIT 200
  `);
  return rows.map((row) => row.id);
}

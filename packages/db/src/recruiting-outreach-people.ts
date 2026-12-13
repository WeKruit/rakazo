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
};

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
      "roleId",status,"queuedAt","lastSentAt","lastReplyAt","nextAt","observedAt")
    SELECT ${owner.userId}, ${owner.spaceId}, ${owner.mcpServerId}, ${owner.campaignId}, p.email,
      ${owner.roleId}, p.status, p.queued, p.sent, p.reply, p.next, ${observedAt}
    FROM unnest(
      ${column((p) => p.email.trim().toLowerCase())}::text[],
      ${column((p) => p.status)}::text[],
      ${column((p) => time(p.queuedAt))}::timestamp[],
      ${column((p) => time(p.lastSentAt))}::timestamp[],
      ${column((p) => time(p.lastReplyAt))}::timestamp[],
      ${column((p) => time(p.nextAt))}::timestamp[]
    ) AS p(email, status, queued, sent, reply, next)
    ON CONFLICT ("userId","spaceId","mcpServerId","campaignId",email) DO UPDATE SET
      "roleId" = COALESCE(EXCLUDED."roleId", o."roleId"),
      status = EXCLUDED.status,
      "queuedAt" = COALESCE(EXCLUDED."queuedAt", o."queuedAt"),
      "lastSentAt" = GREATEST(EXCLUDED."lastSentAt", o."lastSentAt"),
      "lastReplyAt" = GREATEST(EXCLUDED."lastReplyAt", o."lastReplyAt"),
      "nextAt" = EXCLUDED."nextAt",
      "observedAt" = EXCLUDED."observedAt"
    WHERE o."observedAt" <= EXCLUDED."observedAt"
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
    offset: number;
    limit: number;
  },
): Promise<{
  items: SentPerson[];
  nextOffset: number | null;
  counts: { emailed: number; waiting: number; replied: number };
}> {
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
      observed_at: Date;
      emailed: bigint;
      waiting: bigint;
      replied: bigint;
    }[]
  >(Prisma.sql`
    SELECT *, count(*) FILTER (WHERE last_sent_at IS NOT NULL) OVER () AS emailed,
      count(*) FILTER (WHERE status = 'waiting') OVER () AS waiting,
      count(*) FILTER (WHERE status = 'replied') OVER () AS replied
    FROM (
      SELECT DISTINCT ON (o.email, o."roleId") o.email, person.name, o."roleId" AS role_id, r.title AS role_title,
        -- The same test as an open role: neither the role nor its chat is archived.
        (r.id IS NOT NULL AND (r."archivedAt" IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM threads t LEFT JOIN chat_groups g ON g.id = t."groupId"
            LEFT JOIN bots b ON b.id = t."botId"
          WHERE t.id = r."sourceThreadId" AND (g."archivedAt" IS NULL AND g.id IS NOT NULL
            OR b."archivedAt" IS NULL AND b.id IS NOT NULL)))) AS role_archived,
        o.status, o."lastSentAt" AS last_sent_at, o."lastReplyAt" AS last_reply_at,
        o."nextAt" AS next_at, o."observedAt" AS observed_at
      FROM recruiting_outreach_people o
      LEFT JOIN recruiting_roles r ON r.id = o."roleId"
      LEFT JOIN LATERAL (
        SELECT cp.name FROM recruiting_contact_people cp
        WHERE cp.user_id = o."userId" AND cp.space_id = o."spaceId" AND lower(cp.email) = o.email
          AND cp.name IS NOT NULL
        ORDER BY (o."roleId" = ANY(cp.role_ids)) DESC LIMIT 1
      ) person ON true
      WHERE o."userId" = ${actor.userId} AND o."spaceId" = ${actor.spaceId}
        ${input.roleId ? Prisma.sql`AND (o."roleId" = ${input.roleId} OR 'role-' || o."roleId" = ${input.roleId})` : Prisma.empty}
        ${
          input.threadId
            ? Prisma.sql`AND o."roleId" = (SELECT t."activeRecruitingRoleId" FROM threads t
                WHERE t.id = ${input.threadId} AND t."userId" = ${actor.userId} AND t."spaceId" = ${actor.spaceId})`
            : Prisma.empty
        }
        ${input.email ? Prisma.sql`AND o.email = lower(${input.email})` : Prisma.empty}
      ORDER BY o.email, o."roleId", o."observedAt" DESC
    ) people
    ORDER BY GREATEST(last_reply_at, last_sent_at, next_at) DESC NULLS LAST, email
    OFFSET ${input.offset} LIMIT ${input.limit + 1}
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
      observedAt: row.observed_at.toISOString(),
    })),
    nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
    counts: {
      emailed: Number(rows[0]?.emailed ?? 0),
      waiting: Number(rows[0]?.waiting ?? 0),
      replied: Number(rows[0]?.replied ?? 0),
    },
  };
}

/** When each of these campaigns' people were last observed for this account (absent: never). */
export async function outreachPeopleObservedAt(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  campaignIds: readonly string[],
): Promise<Map<string, Date>> {
  if (!campaignIds.length) return new Map();
  const rows = await prisma.$queryRaw<{ campaign_id: string; observed_at: Date }[]>(Prisma.sql`
    SELECT "campaignId" AS campaign_id, max("observedAt") AS observed_at
    FROM recruiting_outreach_people
    WHERE "userId" = ${actor.userId} AND "spaceId" = ${actor.spaceId}
      AND "campaignId" = ANY(${[...campaignIds]}::text[])
    GROUP BY "campaignId"
  `);
  return new Map(rows.map((row) => [row.campaign_id, row.observed_at]));
}

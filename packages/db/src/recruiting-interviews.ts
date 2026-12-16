import { createHash } from "node:crypto";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * A role's Interview read as its last assembly returned it: the read, and the role's plans
 * (undefined when the reader did not read them; a save then keeps the saved plans).
 */
export type SavedRoleInterviews = {
  roleId: string;
  correspondence: RecruitingCorrespondence;
  scheduling: unknown;
};

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * "<read>:<plans>". checkedAt changes on every read; it is kept but does not make a read
 * "changed". A save without plans (a reader that does not read them, such as Home) keeps the
 * saved plans and their half of the digest.
 */
function digestOf(interviews: SavedRoleInterviews, saved: string | null) {
  const { checkedAt: _checkedAt, ...correspondence } = interviews.correspondence as {
    checkedAt?: unknown;
  };
  const plans =
    interviews.scheduling === undefined
      ? (saved?.split(":")[1] ?? hash(null))
      : hash(interviews.scheduling);
  return `${hash(correspondence)}:${plans}`;
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

/**
 * Saves a role's assembled Interview read when what the page shows changed, in one transaction
 * that replaces the role's rows: one row per interview, and the rest of the read beside them. The
 * read row's trigger tells open pages to re-read, so an unchanged read writes nothing. Refused
 * (false) once the conversation no longer has this role.
 */
export async function saveRoleInterviews(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: SavedRoleInterviews & { threadId: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw<{ live: boolean; digest: string | null }[]>`
      SELECT EXISTS (
          SELECT 1 FROM threads t
          WHERE t.id = ${input.threadId} AND t."spaceId" = ${actor.spaceId}
            AND t."userId" = ${actor.userId} AND t."activeRecruitingRoleId" = ${input.roleId}
        ) AS live,
        (SELECT r.digest FROM recruiting_interview_reads r WHERE r."roleId" = ${input.roleId}) AS digest`;
    if (!current?.live) return false;
    const digest = digestOf(input, current.digest);
    if (current.digest === digest) return true;
    const scope = { userId: actor.userId, spaceId: actor.spaceId };
    const { events, ...rest } = input.correspondence;
    const read = {
      ...scope,
      threadId: input.threadId,
      status: input.correspondence.status,
      digest,
      correspondence: json(rest),
      scheduling: input.scheduling === undefined ? undefined : json(input.scheduling),
      checkedAt: input.correspondence.checkedAt ? new Date(input.correspondence.checkedAt) : null,
    };
    // The read row is written first: its row lock orders two saves of one role.
    await tx.recruitingInterviewRead.upsert({
      where: { roleId: input.roleId },
      create: { roleId: input.roleId, ...read },
      update: read,
      select: { roleId: true },
    });
    await tx.recruitingInterviewEvent.deleteMany({ where: { roleId: input.roleId } });
    if (events.length)
      await tx.recruitingInterviewEvent.createMany({
        skipDuplicates: true,
        data: events.map((event) => ({
          ...scope,
          roleId: input.roleId,
          eventId: event.id,
          start: new Date(event.start),
          event: json(event),
        })),
      });
    return true;
  });
}

/** Load saved interviews in a batch, excluding events that belong to a different role. */
export async function readSavedInterviews(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleIds: readonly string[],
): Promise<Map<string, SavedRoleInterviews>> {
  if (roleIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<
    {
      roleId: string;
      correspondence: Omit<RecruitingCorrespondence, "events">;
      scheduling: unknown;
      events: RecruitingCorrespondence["events"];
    }[]
  >(Prisma.sql`
    SELECT r."roleId", r.correspondence, r.scheduling,
      COALESCE((
        SELECT json_agg(e.event ORDER BY e.start, e."eventId")
        FROM recruiting_interview_events e
        WHERE e."roleId" = r."roleId" AND e."userId" = r."userId" AND e."spaceId" = r."spaceId"
      ), '[]'::json) AS events
    FROM recruiting_interview_reads r
    WHERE r."roleId" = ANY(${[...roleIds]}::text[])
      AND r."userId" = ${actor.userId} AND r."spaceId" = ${actor.spaceId}`);
  const owners = await interviewBookingOwners(prisma, actor, rows.flatMap(r => r.events.map(e => e.id)));
  return new Map(
    rows.map((row) => [
      row.roleId,
      {
        roleId: row.roleId,
        correspondence: {
          ...row.correspondence,
          events: row.events.filter(e => !owners.has(e.id) || owners.get(e.id) === row.roleId),
        },
        scheduling: row.scheduling ?? undefined,
      },
    ]),
  );
}

/** A guest may be a contact on many roles. Only the booking's role may see or
 * change an event once a calendar receipt establishes which role owns it.
 * Match the connection and provider event together, including legacy catalog calls. */
export async function interviewBookingOwners(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "userId" | "spaceId">,
  ids: string[],
) {
  const keys = [...new Set(ids.filter(id => id.includes(":") && !id.startsWith("plan:")))];
  if (!keys.length) return new Map<string, string>();
  const rows = await prisma.$queryRaw<{ id: string; role: string }[]>`
    SELECT DISTINCT ON (b.id) b.id, b.role
    FROM (
      SELECT COALESCE(f.request #>> '{2,route,resourceId}', f.request #>> '{3,resourceId}')
               || ':' || COALESCE(f.result #>> '{structuredContent,id}', f.request #>> '{2,args,eventId}',
                   f.request #>> '{2,arguments,eventId}', (
                     SELECT (block->>'text')::jsonb->>'id'
                     FROM jsonb_array_elements(f.result->'content') block
                     WHERE block->>'type' = 'text' AND pg_input_is_valid(block->>'text', 'jsonb')
                     LIMIT 1
                   )) AS id,
             COALESCE(v."roleId", t."activeRecruitingRoleId") AS role, f."createdAt", f.id AS receipt
      FROM external_effects f
      JOIN runs r ON r.id=f."runId" AND r."spaceId"=f."spaceId"
      JOIN threads t ON t.id=r."threadId" AND t."spaceId"=r."spaceId" AND t."userId"=r."userId"
      LEFT JOIN recruiting_role_revisions v ON v.id=r."initialRecruitingRoleRevisionId"
      WHERE f."spaceId"=${actor.spaceId} AND r."userId"=${actor.userId}
        AND f.status='completed' AND f.request->>0='__rakazoCatalogTool'
        AND (f.kind LIKE '%create_event' OR f.kind LIKE '%update_event' OR f.kind LIKE '%delete_event')
        AND COALESCE(f.request #>> '{2,route,connectorId}', f.request #>> '{3,connectorId}')='mcp'
        AND COALESCE(f.request #>> '{2,route,toolName}', f.request #>> '{3,toolName}')
          IN ('create_event','update_event','delete_event')
    ) b WHERE b.id=ANY(${keys}::text[]) AND b.role IS NOT NULL
    ORDER BY b.id, b."createdAt", b.receipt`;
  return new Map(rows.map(({ id, role }) => [id, role]));
}

import { createHash } from "node:crypto";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/** A role's Interview read as its last assembly returned it: the read, and the role's plans. */
export type SavedRoleInterviews = {
  roleId: string;
  correspondence: RecruitingCorrespondence;
  scheduling: unknown;
};

function digestOf(interviews: SavedRoleInterviews) {
  // checkedAt changes on every read; it is kept but does not make a read "changed".
  const { checkedAt: _checkedAt, ...correspondence } = interviews.correspondence as {
    checkedAt?: unknown;
  };
  return createHash("sha256")
    .update(JSON.stringify([correspondence, interviews.scheduling ?? null]))
    .digest("hex");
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
  const digest = digestOf(input);
  return prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw<{ live: boolean; digest: string | null }[]>`
      SELECT EXISTS (
          SELECT 1 FROM threads t
          WHERE t.id = ${input.threadId} AND t."spaceId" = ${actor.spaceId}
            AND t."userId" = ${actor.userId} AND t."activeRecruitingRoleId" = ${input.roleId}
        ) AS live,
        (SELECT r.digest FROM recruiting_interview_reads r WHERE r."roleId" = ${input.roleId}) AS digest`;
    if (!current?.live) return false;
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

/** Every listed role's saved Interview read in one statement; a role never read is absent. */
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
  return new Map(
    rows.map((row) => [
      row.roleId,
      {
        roleId: row.roleId,
        correspondence: { ...row.correspondence, events: row.events },
        scheduling: row.scheduling ?? undefined,
      },
    ]),
  );
}

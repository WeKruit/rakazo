import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * A person's own facts for one role live on their `recruiting_candidates` row, once each: the
 * recruiter's latest verdict and the first grade a search gave (P2). Readers read these columns;
 * receipts and messages stay the record of how they were said.
 */

type Db = Pick<PrismaClient, "$executeRaw">;

/** The four grade words a search may give. Anything else (old letter grades) is no grade. */
export const RECRUITING_GRADES = ["Strong", "Promising", "Partial", "Uncertain"] as const;

/** An occurrence `o`'s saved tier as text; a {value} object is unwrapped. */
const tierText = Prisma.sql`CASE WHEN jsonb_typeof(o."matchFields"->'match_tier') = 'object'
  THEN o."matchFields"#>>'{match_tier,value}' ELSE o."matchFields"->>'match_tier' END`;

/**
 * Gives each person in `scope` (a filter on occurrence alias `o`) who has no grade yet the grade
 * of their earliest saved row with one. A person already graded keeps theirs. Idempotent.
 */
export async function recordFirstGrades(db: Db, scope: Prisma.Sql): Promise<void> {
  await db.$executeRaw(Prisma.sql`WITH first AS (
    SELECT DISTINCT ON (o."roleId", o."candidateKey") o."roleId", o."candidateKey", o."pageId",
      ${tierText} AS grade
    FROM "recruiting_candidate_occurrences" o
    JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
    JOIN "recruiting_candidates" c ON c."roleId" = o."roleId" AND c."candidateKey" = o."candidateKey"
    WHERE ${scope} AND c."grade" IS NULL AND ${tierText} IN (${Prisma.join([...RECRUITING_GRADES])})
    ORDER BY o."roleId", o."candidateKey", page."observedAt", page."effectId" COLLATE "C", o."rowIndex"
  )
  UPDATE "recruiting_candidates" c SET "grade" = first.grade, "gradedPageId" = first."pageId"
  FROM first
  WHERE c."roleId" = first."roleId" AND c."candidateKey" = first."candidateKey" AND c."grade" IS NULL`);
}

/**
 * Records the recruiter's verdict on these people of the actor's role, replacing an earlier one:
 * the latest word stands; "withdrawn" (the recruiter took their word back) leaves no verdict.
 * `messageId` is the recruiter's message it came from, when known.
 */
export async function recordRecruitingVerdict(
  db: Db,
  actor: Actor,
  input: {
    roleId: string;
    candidateKeys: readonly string[];
    fit: "good_example" | "not_fit" | "withdrawn";
    messageId: string | null;
    at?: Date;
  },
): Promise<void> {
  if (!input.candidateKeys.length) return;
  const verdict =
    input.fit === "withdrawn"
      ? null
      : JSON.stringify({
          fit: input.fit,
          messageId: input.messageId,
          at: (input.at ?? new Date()).toISOString(),
        });
  await db.$executeRaw(Prisma.sql`UPDATE "recruiting_candidates" c SET "verdict" = ${verdict}::jsonb
    FROM "recruiting_roles" r
    WHERE r."id" = c."roleId" AND r."id" = ${input.roleId}
      AND r."spaceId" = ${actor.spaceId} AND r."userId" = ${actor.userId}
      AND c."candidateKey" IN (${Prisma.join([...input.candidateKeys])})`);
}

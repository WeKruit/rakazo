import type { RecruitingCandidateReport } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * The judge's verdicts on a person live once, in `recruiting_assessments`: one row per person per
 * revision of the role's requirements (P3). A row without criteria marks the person as not checked,
 * with why (P11). Saved search rows stay what the search returned. Callers pass a role they have
 * already authorized.
 */

type Db = Pick<PrismaClient, "$queryRaw">;

export type PersonAssessment = {
  requirementsRevision: number;
  /** One verdict per requirement; null while the person is not checked. */
  criteria: unknown[] | null;
  /** The person's "Requirements assessment" line: the verdicts, or "Not checked - why". */
  summary: string;
  locationTag: string | null;
};

export type RecruitingAssessmentWrite = PersonAssessment & { candidateKey: string };

/** A pass that took a person and never answered frees them after this long (a deadlock timeout). */
const CLAIM_TIMEOUT_SECONDS = 300;

/**
 * Saves verdicts and "not checked" marks. Verdicts replace a mark; a mark never replaces verdicts;
 * verdicts replace earlier verdicts for the same revision only on the recruiter's re-check
 * (`replace`). Returns the people whose row was written.
 */
export async function saveRecruitingAssessments(
  db: Db,
  roleId: string,
  items: readonly RecruitingAssessmentWrite[],
  options: { replace?: boolean } = {},
): Promise<string[]> {
  if (!items.length) return [];
  const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
    INSERT INTO "recruiting_assessments" AS a
      ("roleId", "candidateKey", "requirementsRevision", "criteria", "summary", "locationTag")
    VALUES ${Prisma.join(
      items.map(
        (item) =>
          Prisma.sql`(${roleId}, ${item.candidateKey}, ${item.requirementsRevision},
            ${item.criteria ? JSON.stringify(item.criteria) : null}::jsonb, ${item.summary},
            ${item.locationTag})`,
      ),
    )}
    ON CONFLICT ("roleId", "candidateKey", "requirementsRevision") DO UPDATE
    SET "criteria" = EXCLUDED."criteria", "summary" = EXCLUDED."summary",
      "locationTag" = EXCLUDED."locationTag", "updatedAt" = CURRENT_TIMESTAMP
    WHERE a."criteria" IS NULL OR (EXCLUDED."criteria" IS NOT NULL AND ${options.replace === true})
    RETURNING a."candidateKey"`);
  return rows.map((row) => row.candidateKey);
}

/**
 * Takes the people this pass will judge: those with no row for this revision, or whose "not
 * checked" row a pass took longer ago than the timeout. Each is marked with `summary` until judged,
 * so a pass that never answers leaves them honestly not checked. Concurrent passes take each person
 * once (the row's key), so nobody is judged twice.
 */
export async function claimRecruitingAssessments(
  db: Db,
  roleId: string,
  requirementsRevision: number,
  candidateKeys: readonly string[],
  summary: string,
): Promise<string[]> {
  if (!candidateKeys.length) return [];
  const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
    INSERT INTO "recruiting_assessments" AS a
      ("roleId", "candidateKey", "requirementsRevision", "summary")
    VALUES ${Prisma.join(
      candidateKeys.map(
        (key) => Prisma.sql`(${roleId}, ${key}, ${requirementsRevision}, ${summary})`,
      ),
    )}
    ON CONFLICT ("roleId", "candidateKey", "requirementsRevision") DO UPDATE
    SET "claimedAt" = CURRENT_TIMESTAMP, "summary" = EXCLUDED."summary"
    WHERE a."criteria" IS NULL
      AND a."claimedAt" < CURRENT_TIMESTAMP - make_interval(secs => ${CLAIM_TIMEOUT_SECONDS})
    RETURNING a."candidateKey"`);
  return rows.map((row) => row.candidateKey);
}

/**
 * Each person's assessment on the role: their verdicts on the latest revision they were judged on,
 * else their latest "not checked" mark. Optionally only the people named.
 */
export async function readRecruitingAssessments(
  db: Pick<PrismaClient, "recruitingAssessment">,
  roleId: string,
  candidateKeys?: readonly string[],
): Promise<Map<string, PersonAssessment>> {
  if (candidateKeys && !candidateKeys.length) return new Map();
  const rows = await db.recruitingAssessment.findMany({
    where: { roleId, ...(candidateKeys ? { candidateKey: { in: [...candidateKeys] } } : {}) },
    orderBy: { requirementsRevision: "desc" },
    select: {
      candidateKey: true,
      requirementsRevision: true,
      criteria: true,
      summary: true,
      locationTag: true,
    },
  });
  const assessments = new Map<string, PersonAssessment>();
  for (const { candidateKey, criteria, ...row } of rows) {
    const assessment = { ...row, criteria: Array.isArray(criteria) ? criteria : null };
    const kept = assessments.get(candidateKey);
    if (!kept || (!kept.criteria && assessment.criteria)) assessments.set(candidateKey, assessment);
  }
  return assessments;
}

/** An assessment as the person's report lines in Results. */
export function recruitingAssessmentFields(assessment: PersonAssessment | undefined) {
  if (!assessment) return [];
  // These levels come from the saved judge result. The display summary is also
  // returned verbatim so clients can quote or export the original assessment.
  const checks = assessment.criteria?.flatMap((raw) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("statement" in raw) ||
      typeof raw.statement !== "string" ||
      !("level" in raw) ||
      typeof raw.level !== "string"
    )
      return [];
    if ("avoid" in raw && raw.avoid && raw.level !== "opposite") return [];
    const place =
      "place" in raw && typeof raw.place === "string" ? ` (${raw.place.replaceAll("_", " ")})` : "";
    return [
      {
        label: raw.statement.replace(/\s*\n\s*/g, " ") + place,
        level: raw.level,
        evidence: "evidence" in raw && typeof raw.evidence === "string" ? raw.evidence : "",
      },
    ];
  });
  // Null criteria is the database's explicit unfinished/unchecked state.
  const retained: Pick<RecruitingCandidateReport["fields"][number], "structuredValue"> =
    !assessment.criteria
      ? { structuredValue: { assessmentChecked: false } }
      : checks?.length
        ? { structuredValue: { requirementChecks: checks } }
        : {};
  return [
    ...(assessment.summary
      ? [
          {
            label: "Requirements assessment",
            value: assessment.summary,
            sourceUrls: [],
            ...retained,
          },
        ]
      : []),
    ...(assessment.locationTag
      ? [{ label: "Location tag", value: assessment.locationTag, sourceUrls: [] }]
      : []),
  ];
}

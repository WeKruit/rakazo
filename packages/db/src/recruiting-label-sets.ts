import type {
  AdminLabelGrade,
  AdminLabelOverview,
  AdminLabelPerson,
  AdminLabelSet,
  AdminLabelSetSummary,
  AdminSaveLabelInput,
  RecruitingCriterion,
} from "@rakazo/contracts";
import { recruitingCriterionText } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { RECRUITING_OPERATOR_EMAIL_DOMAIN } from "./recruiting-bootstrap.js";

/**
 * Blind labelling of staff test roles by staff (the evaluation holdout, admin view). Only roles
 * whose owner is a verified staff account can be frozen, so no customer's people are ever shown.
 * The caller authorizes staff first and passes a client that reads every account. Each labeller
 * sees a set's people in an order of their own (a hash of labeller and person), with only the
 * profile: never the search's grade, score, reasons or rank.
 */
type Db = Pick<PrismaClient, "$queryRaw" | "$executeRaw" | "$transaction">;

/**
 * People per set: a labeller reads about one profile a minute, and the holdout plan is 30–50
 * people a role. A larger Results list is sampled at random (a hash of role and person), so the
 * sample does not follow the search's order.
 */
export const LABEL_SET_SIZE = 40;

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
      )
    : [];

/** "linkedin:/in/<handle>" → the public profile address. */
function linkedinUrl(candidateKey: string) {
  return candidateKey.startsWith("linkedin:/in/")
    ? `https://www.linkedin.com${candidateKey.slice("linkedin:".length)}`
    : null;
}

function dates(job: Record<string, unknown>) {
  const from = text(job.start_date);
  const to = job.is_current === true ? "now" : text(job.end_date);
  return from || to ? `${from ?? "?"} – ${to ?? "?"}` : null;
}

async function summaries(
  db: Db,
  labellerId: string,
  roleId?: string,
): Promise<AdminLabelSetSummary[]> {
  const rows = await db.$queryRaw<
    {
      id: string;
      roleId: string;
      title: string;
      frozenAt: Date;
      people: number;
      labelled: number;
    }[]
  >`
    SELECT s.id::text AS id, s."roleId", r.title, s."frozenAt",
      (SELECT count(*)::int FROM recruiting_label_set_people p WHERE p."setId" = s.id) AS people,
      (SELECT count(*)::int FROM recruiting_labels l
        WHERE l."setId" = s.id AND l."labellerId" = ${labellerId}) AS labelled
    FROM recruiting_label_sets s JOIN recruiting_roles r ON r.id = s."roleId"
    WHERE ${roleId ?? null}::text IS NULL OR s."roleId" = ${roleId ?? null}
    ORDER BY s."frozenAt" DESC`;
  return rows.map((row) => ({ ...row, frozenAt: row.frozenAt.toISOString() }));
}

/** Frozen sets with the caller's progress, and staff test roles with people not frozen yet. */
export async function adminLabelOverview(db: Db, labellerId: string): Promise<AdminLabelOverview> {
  const roles = await db.$queryRaw<
    { roleId: string; title: string; people: number; createdAt: Date }[]
  >`
    SELECT r.id AS "roleId", r.title,
      (SELECT min(rev."createdAt") FROM recruiting_role_revisions rev WHERE rev."roleId" = r.id) AS "createdAt",
      (SELECT count(*)::int FROM recruiting_candidates c WHERE c."roleId" = r.id
        AND EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o
          WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey")) AS people
    FROM recruiting_roles r
    WHERE r."archivedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM recruiting_label_sets s WHERE s."roleId" = r.id)
      AND (SELECT operator FROM public.rakazo_account_operator(r."userId", ${RECRUITING_OPERATOR_EMAIL_DOMAIN})) IS TRUE
    ORDER BY 3 DESC
    LIMIT 200`;
  return {
    sets: await summaries(db, labellerId),
    roles: roles
      .filter((role) => role.people > 0)
      .map((role) => ({ ...role, createdAt: role.createdAt.toISOString() })),
  };
}

/**
 * Freeze a staff test role's Results people (a random sample of at most LABEL_SET_SIZE) and its
 * current requirements. A role already frozen keeps its first set (the holdout never changes under
 * its labels). Null when the role is missing or not owned by a staff account.
 */
export async function freezeAdminLabelSet(
  db: Db,
  labellerId: string,
  roleId: string,
): Promise<AdminLabelSetSummary | null> {
  const [role] = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT TRUE AS ok FROM recruiting_roles r
    WHERE r.id = ${roleId}
      AND (SELECT operator FROM public.rakazo_account_operator(r."userId", ${RECRUITING_OPERATOR_EMAIL_DOMAIN})) IS TRUE`;
  if (!role) return null;
  await db.$transaction([
    db.$executeRaw`
      INSERT INTO recruiting_label_sets ("roleId", "createdBy", revision, criteria, preferences)
      SELECT r.id, ${labellerId}, rev.revision, rev.criteria, rev.preferences
      FROM recruiting_roles r JOIN recruiting_role_revisions rev ON rev.id = r."currentRevisionId"
      WHERE r.id = ${roleId}
      ON CONFLICT ("roleId") DO NOTHING`,
    db.$executeRaw`
      INSERT INTO recruiting_label_set_people ("setId", "candidateKey")
      SELECT s.id, c."candidateKey"
      FROM recruiting_label_sets s JOIN recruiting_candidates c ON c."roleId" = s."roleId"
      WHERE s."roleId" = ${roleId}
        AND NOT EXISTS (SELECT 1 FROM recruiting_label_set_people p WHERE p."setId" = s.id)
        AND EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o
          WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey")
      ORDER BY md5(s."roleId" || c."candidateKey")
      LIMIT ${LABEL_SET_SIZE}`,
  ]);
  const [summary] = await summaries(db, labellerId, roleId);
  return summary ?? null;
}

/** One set as the caller labels it, or null when it does not exist. */
export async function adminLabelSet(
  db: Db,
  labellerId: string,
  setId: string,
): Promise<AdminLabelSet | null> {
  const [set] = await db.$queryRaw<
    { title: string; frozenAt: Date; criteria: unknown; preferences: unknown }[]
  >`
    SELECT r.title, s."frozenAt", s.criteria, s.preferences
    FROM recruiting_label_sets s JOIN recruiting_roles r ON r.id = s."roleId"
    WHERE s.id = ${setId}::uuid`;
  if (!set) return null;
  const rows = await db.$queryRaw<
    {
      candidateKey: string;
      name: string | null;
      title: string | null;
      company: string | null;
      location: string | null;
      profile: unknown;
      grade: AdminLabelGrade | null;
      reason: string | null;
      changeMind: string | null;
    }[]
  >`
    SELECT p."candidateKey", COALESCE(c."sourcingName", o.name) AS name, o.title, o.company, o.location,
      COALESCE(saved.profile, pool.profile) AS profile, l.grade, l.reason, l."changeMind"
    FROM recruiting_label_set_people p
    JOIN recruiting_label_sets s ON s.id = p."setId"
    JOIN recruiting_roles r ON r.id = s."roleId"
    JOIN recruiting_candidates c ON c."roleId" = s."roleId" AND c."candidateKey" = p."candidateKey"
    LEFT JOIN LATERAL (
      SELECT o.name, o.title, o.company, o.location FROM recruiting_candidate_occurrences o
      WHERE o."roleId" = s."roleId" AND o."candidateKey" = p."candidateKey"
      ORDER BY o."pageId" DESC, o."rowIndex" LIMIT 1
    ) o ON TRUE
    LEFT JOIN recruiting_saved_profiles saved ON saved."spaceId" = r."spaceId"
      AND saved."ownerUserId" = r."userId" AND saved."personKey" = p."candidateKey"
    LEFT JOIN recruiting_pool_people pool ON pool."personKey" = p."candidateKey"
    LEFT JOIN recruiting_labels l ON l."setId" = p."setId" AND l."candidateKey" = p."candidateKey"
      AND l."labellerId" = ${labellerId}
    WHERE p."setId" = ${setId}::uuid
    ORDER BY md5(${labellerId} || p."candidateKey")`;
  const criteria = list(set.criteria) as unknown as RecruitingCriterion[];
  return {
    id: setId,
    title: set.title,
    frozenAt: set.frozenAt.toISOString(),
    requirements: criteria.map((criterion) => ({
      text: recruitingCriterionText(criterion.expression),
      hard: criterion.priority === "hard",
    })),
    preferences: (Array.isArray(set.preferences) ? set.preferences : []).flatMap(
      (item) => text(item) ?? [],
    ),
    people: rows.map((row): AdminLabelPerson => {
      const profile = (typeof row.profile === "object" && row.profile ? row.profile : {}) as Record<
        string,
        unknown
      >;
      const jobs = list(profile.experience);
      return {
        candidateKey: row.candidateKey,
        name: text(row.name),
        headline:
          text(profile.headline) ??
          ([text(row.title), text(row.company)].filter(Boolean).join(" · ") || null),
        location: text(row.location),
        linkedinUrl: linkedinUrl(row.candidateKey),
        summary: text(profile.summary),
        skills: (Array.isArray(profile.skills) ? profile.skills : []).flatMap(
          (skill) => text(skill) ?? [],
        ),
        experience: jobs.map((job) => ({
          title: text(job.title),
          company: text(job.company_name),
          dates: dates(job),
          description: text(job.description),
        })),
        education: list(profile.education).map((school) => ({
          school: text(school.school_name),
          degree:
            [text(school.degree), text(school.field_of_study)].filter(Boolean).join(", ") || null,
        })),
        label:
          row.grade && row.reason !== null
            ? { grade: row.grade, reason: row.reason, changeMind: row.changeMind }
            : null,
      };
    }),
  };
}

/** Save or replace the caller's label; the caller's labelled count, or null for a person not in the set. */
export async function saveAdminLabel(
  db: Db,
  labellerId: string,
  input: AdminSaveLabelInput,
): Promise<{ labelled: number } | null> {
  const written = await db.$executeRaw`
    INSERT INTO recruiting_labels ("setId", "candidateKey", "labellerId", grade, reason, "changeMind")
    SELECT p."setId", p."candidateKey", ${labellerId}, ${input.grade}, ${input.reason}, ${input.changeMind || null}
    FROM recruiting_label_set_people p
    WHERE p."setId" = ${input.setId}::uuid AND p."candidateKey" = ${input.candidateKey}
    ON CONFLICT ("setId", "candidateKey", "labellerId") DO UPDATE
      SET grade = EXCLUDED.grade, reason = EXCLUDED.reason, "changeMind" = EXCLUDED."changeMind",
        "updatedAt" = CURRENT_TIMESTAMP`;
  if (!written) return null;
  const [row] = await db.$queryRaw<{ labelled: number }[]>`
    SELECT count(*)::int AS labelled FROM recruiting_labels
    WHERE "setId" = ${input.setId}::uuid AND "labellerId" = ${labellerId}`;
  return { labelled: row?.labelled ?? 0 };
}

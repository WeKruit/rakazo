import type { PrismaClient, RecruitingAssessmentWrite } from "@rakazo/db";
import {
  claimRecruitingAssessments,
  readRecruitingAssessments,
  saveRecruitingAssessments,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { CriterionQuestion, CriterionVerdict, LanguageSignal, TextJudge } from "./judge.js";
import type { PageReader } from "./keyless-http-web.js";
import type { RoundCriterion } from "./recruiting-round-check.js";
import { NOT_CHECKED, roundCriteria } from "./recruiting-round-check.js";

/**
 * Each person a search returned is checked against every requirement the role has saved: one
 * judge request per person answers them all. The verdicts are shown beside the person; they never
 * grade anyone: a person's grade comes only from the search service (the recruiter's choice,
 * 11-26). The verdicts are kept as the person's assessment, apart from the saved search rows.
 */

/** A Worker keeps six outgoing requests open at once, so six people are judged together. */
const TOGETHER = 6;
/**
 * The page reader needs a size; this is above any profile's length, so the judge reads the whole
 * profile (P3: never a snippet or a cut profile).
 */
const WHOLE_PROFILE_CHARS = 200_000;

type NotChecked = "profile not read" | "check did not answer" | "no check available";
/**
 * A person the check could not judge carries this in place of an assessment, with why, so they
 * read as not checked rather than as checked with nothing found (P11).
 */
const notChecked = (why: NotChecked) => `${NOT_CHECKED} - ${why}`;

export type CriteriaCheck = {
  /** The role revision whose requirements judged this person. */
  requirementsRevision: number;
  criteria: Array<{
    id: string;
    statement: string;
    level: string;
    confidence?: number;
    evidence?: string;
    /** Where the person is relative to the place a requirement states. */
    place?: string;
  }>;
  /** The search service's grade, when it gave one. */
  match_tier?: string;
  match_score?: number;
};

const ASSESSED = {
  strong: "Met",
  partial: "Partial",
  // The names judgements saved before the four levels carry; they stay as they were judged (P2).
  medium: "Partial",
  weak: "Partial",
  silent: "Unknown",
  not_checked: NOT_CHECKED,
  opposite: "Gap",
};

/**
 * The verdicts as the person's "Requirements assessment" in Results: one line per requirement,
 * the verdict and then the requirement in the recruiter's words, which is the line's name there.
 * A turned-down reason is listed only when the profile shows it.
 */
export function criteriaAssessment(
  criteria: ReadonlyArray<{ statement: string; level: string; avoid?: boolean; place?: string }>,
): string {
  return criteria
    .filter((item) => !item.avoid || item.level === "opposite")
    .map(
      (item) =>
        `${ASSESSED[item.level as keyof typeof ASSESSED] ?? "Unknown"} - ${item.statement.replace(/\s*\n\s*/g, " ")}${item.place ? ` (${placeWords(item.place)})` : ""}`,
    )
    .join("\n");
}

/** A place tag as people read it: "there_before" is "there before". */
const placeWords = (tag: string) => tag.replace(/_/g, " ");

const ABOUT_THE_PERSON = (statement: string) =>
  `Could a person's public professional profile (titles, employers, years, skills, schools, certificates, location, languages) show whether the person meets this requirement? Answer no when it is a term of the job offer (pay, benefits, office days, work mode, start date, visa, head count) rather than something about the person. Requirement: "${statement}"`;

const STATES_A_PLACE = (statement: string) =>
  `Does this requirement state where the person must live or be based (a city, region or country), rather than a skill, an employer or the job's work mode? Requirement: "${statement}"`;

const STATES_A_LANGUAGE = (statement: string) =>
  `Does this requirement state a language the person must speak or work in, rather than a skill, a place or a programming language? Requirement: "${statement}"`;
/** A requirement on the person; a language they must speak goes to the deployment's language check. */
type PersonRequirement = CriterionQuestion & { language?: boolean };

/**
 * How the language check's answer reads as a requirement's level. Profiles rarely list languages,
 * so the check also counts a school or job where the language is spoken; asked like any other
 * requirement, Mandarin came back "not stated" for engineers who studied and work in Shanghai
 * (11-26). "no sign" is a profile that shows nothing, not one that shows the opposite.
 */
const SPOKEN_LEVEL: Record<LanguageSignal, CriterionVerdict["level"]> = {
  confirmed: "strong",
  strong: "partial",
  possible: "partial",
  unknown: "silent",
  "no sign": "silent",
};

/**
 * The role's saved requirements as questions on a profile, each asked in the words saved. The
 * judge itself says which ones no profile can show (terms of the offer such as pay or office
 * days), which state a place and which a spoken language.
 */
export async function personRequirements(
  judge: TextJudge,
  criteria: readonly RoundCriterion[],
): Promise<PersonRequirement[]> {
  if (!criteria.length) return [];
  const facts = criteria.map(({ id, statement }) => ({ id, statement }));
  const about = await judge.yesAll?.(
    Object.fromEntries(
      facts.flatMap((fact) => [
        [fact.id, ABOUT_THE_PERSON(fact.statement)],
        [`place:${fact.id}`, STATES_A_PLACE(fact.statement)],
        [`language:${fact.id}`, STATES_A_LANGUAGE(fact.statement)],
      ]),
    ),
    { requirements: facts.map((fact) => fact.statement) },
  );
  // A judge that did not answer leaves every requirement in, asked the plain way.
  return (about ? facts.filter((fact) => (about.get(fact.id) ?? 1) >= 0.5) : facts).map((fact) =>
    (about?.get(`place:${fact.id}`) ?? 0) >= 0.5
      ? { ...fact, place: true }
      : (about?.get(`language:${fact.id}`) ?? 0) >= 0.5
        ? { ...fact, language: true }
        : fact,
  );
}

/**
 * What the judge reads about a person: the profile's full text (dated jobs with their own
 * descriptions), never a search's short row. The search's own sentence on why the person fits is
 * never passed: with it, the judge agreed "5+ years" for people whose dated jobs showed about
 * three (five real profiles, 11-26).
 */
function profileState(row: Record<string, unknown>): Record<string, unknown> | undefined {
  const full = row._profile_text;
  return typeof full === "string" && full
    ? { name: row.name, location: row.location, profile: full }
    : undefined;
}

const PROFILE_READ_MS = 15_000;

/**
 * A deeper search returns a short row per person, so each row without the profile's full text
 * gets it by its profile link from the search service's reader (the same text a quick search
 * returns). A person whose text could not be read stays without it and is not judged.
 */
async function readMissingProfiles(
  read: PageReader | undefined,
  entries: Array<{ row: Record<string, unknown> }>,
): Promise<void> {
  if (!read) return;
  const signal = AbortSignal.timeout(PROFILE_READ_MS);
  await Promise.all(
    entries.map(async ({ row }) => {
      if (row._profile_text || typeof row.linkedin_url !== "string" || !row.linkedin_url) return;
      const page = await read(row.linkedin_url, WHOLE_PROFILE_CHARS, signal).catch((error) => {
        getLogger().warn("recruiting.criteria.profile not read", { error: String(error) });
        return undefined;
      });
      if (page?.text) row._profile_text = page.text;
    }),
  );
}

/**
 * Judges the entries' people on the role's saved requirements and writes each one's verdicts
 * beside their row. A role with no saved requirements yet leaves the entries as they were; once
 * it has some, everyone the check could not judge (no judge, an unread profile, a failure or the
 * time running out) is marked not checked, with why.
 */
export async function checkPeopleCriteria(
  judgeSettings: { resolve(): Promise<TextJudge | undefined> } | undefined,
  prisma: PrismaClient,
  role: { roleId: string; spaceId: string; revision: number },
  entries: Array<{ row: Record<string, unknown>; check?: CriteriaCheck }>,
  readProfile?: PageReader,
): Promise<void> {
  if (!entries.length) return;
  // Set once the role has requirements on the person: from then on nobody is left unmarked.
  let why: NotChecked | undefined;
  try {
    const criteria = await roundCriteria(prisma, role);
    if (!criteria.length) {
      getLogger().info("recruiting.criteria.check skipped", { requirements: 0 });
      return;
    }
    const judge = await judgeSettings?.resolve();
    if (!judge?.criteria) {
      why = "no check available";
      getLogger().info("recruiting.criteria.check skipped", { judge: false });
      return;
    }
    const requirements = await personRequirements(judge, criteria);
    if (!requirements.length) {
      getLogger().info("recruiting.criteria.check skipped", { requirements: 0 });
      return;
    }
    why = "check did not answer";
    // The recruiter's choice (11-25, again 11-26): a language goes to the deployment's own
    // language check. Without its answer the language requirement remains unchecked.
    const spoken = requirements.filter((requirement) => requirement.language);
    const questions = requirements
      .filter((requirement) => !requirement.language)
      .map(({ language: _language, ...requirement }) => requirement);
    await readMissingProfiles(readProfile, entries);
    const deadline = AbortSignal.timeout(12_000);
    const rows = entries.flatMap(({ row }, index) =>
      typeof row._profile_text === "string" && row._profile_text
        ? [
            {
              id: String(index),
              ...(typeof row.name === "string" ? { name: row.name } : {}),
              profile: row._profile_text,
            },
          ]
        : [],
    );
    const speaks = new Map(
      await Promise.all(
        spoken.map(
          async (requirement) =>
            [
              requirement.id,
              await judge.language?.(requirement.statement, rows, deadline),
            ] as const,
        ),
      ),
    );
    for (let at = 0; at < entries.length && !deadline.aborted; at += TOGETHER)
      await Promise.all(
        entries.slice(at, at + TOGETHER).map(async (entry) => {
          const profile = profileState(entry.row);
          if (!profile) {
            entry.row.requirements_assessment = notChecked("profile not read");
            return;
          }
          const verdicts =
            (questions.length ? await judge.criteria?.(profile, questions, deadline) : undefined) ??
            new Map<string, CriterionVerdict>();
          const index = String(entries.indexOf(entry));
          for (const [id, signals] of speaks) {
            const signal = signals?.get(index);
            if (signal)
              verdicts.set(id, {
                level: SPOKEN_LEVEL[signal.signal],
                confidence: 1,
                against: 0,
                evidence: signal.evidence,
              });
          }
          if (!requirements.some(({ id }) => verdicts.has(id))) return;
          const { match_tier: tier, match_score: score } = entry.row;
          const criteria = requirements.map(
            ({ place: _place, language: _language, ...requirement }) => {
              const verdict = verdicts.get(requirement.id);
              if (!verdict) return { ...requirement, level: "not_checked" };
              return {
                ...requirement,
                level: verdict.level,
                confidence: verdict.confidence,
                ...(verdict.evidence?.trim() &&
                typeof profile.profile === "string" &&
                profile.profile.includes(verdict.evidence)
                  ? { evidence: verdict.evidence }
                  : {}),
                ...(verdict.place ? { place: verdict.place } : {}),
              };
            },
          );
          entry.check = {
            requirementsRevision: role.revision,
            criteria,
            // The verdicts explain a person; only the search grades one (P2).
            ...(typeof tier === "string" && typeof score === "number"
              ? { match_tier: tier, match_score: score }
              : {}),
          };
          entry.row.requirements_assessment = criteriaAssessment(entry.check.criteria);
          const place = entry.check.criteria.find((item) => item.place)?.place;
          if (place) entry.row.location_tag = placeWords(place);
        }),
      );
    getLogger().info("recruiting.criteria.check", {
      roleId: role.roleId,
      requirements: requirements.length,
      people: entries.length,
      checked: entries.filter((entry) => entry.check).length,
      withoutFullProfile: entries.filter((entry) => !entry.row._profile_text).length,
      timedOut: deadline.aborted,
    });
  } catch (error) {
    getLogger().warn("recruiting.criteria.check failed", { error: String(error) });
  } finally {
    if (why)
      for (const entry of entries)
        if (!entry.check && typeof entry.row.requirements_assessment !== "string")
          entry.row.requirements_assessment = notChecked(why);
  }
}

type SavedRow = {
  candidateKey: string;
  name: string | null;
  location: string | null;
  linkedinUrl: string | null;
};

/** The role's revision and each person's newest saved row, optionally only the people named. */
async function newestRows(prisma: PrismaClient, roleId: string, candidateKeys?: string[]) {
  const [saved, occurrences] = await Promise.all([
    prisma.recruitingRole.findUnique({ where: { id: roleId }, select: { revision: true } }),
    prisma.recruitingCandidateOccurrence.findMany({
      where: { roleId, ...(candidateKeys ? { candidateKey: { in: candidateKeys } } : {}) },
      orderBy: [{ page: { observedAt: "desc" } }, { rowIndex: "asc" }],
      select: { candidateKey: true, name: true, location: true, linkedinUrl: true },
    }),
  ]);
  const newest = new Map<string, SavedRow>();
  for (const row of occurrences)
    if (!newest.has(row.candidateKey)) newest.set(row.candidateKey, row);
  return { revision: saved?.revision, newest };
}

/** A checked entry as the person's assessment; an unmarked entry has nothing to save. */
function assessmentOf(
  candidateKey: string,
  revision: number,
  { row, check }: { row: Record<string, unknown>; check?: CriteriaCheck },
): RecruitingAssessmentWrite | undefined {
  if (typeof row.requirements_assessment !== "string") return undefined;
  return {
    candidateKey,
    requirementsRevision: check?.requirementsRevision ?? revision,
    criteria: check?.criteria ?? null,
    summary: row.requirements_assessment,
    locationTag: typeof row.location_tag === "string" ? row.location_tag : null,
  };
}

const entryOf = (row: SavedRow): { row: Record<string, unknown>; check?: CriteriaCheck } => ({
  row: { name: row.name, location: row.location, linkedin_url: row.linkedinUrl },
});

/**
 * People saved before the role had requirements were never judged: the first quick searches run
 * before the brief is saved (play 11-26: all first ten stayed without a verdict). So each save of
 * the role judges its people who have no verdicts yet. Several saves of one role land together
 * (four within a second, 11-26): each person is taken by one pass only (their assessment row).
 */
export async function checkUnjudgedPeople(
  judgeSettings: { resolve(): Promise<TextJudge | undefined> } | undefined,
  prisma: PrismaClient,
  role: { roleId: string; spaceId: string },
  readProfile?: PageReader,
): Promise<void> {
  try {
    const [{ revision, newest }, assessed] = await Promise.all([
      newestRows(prisma, role.roleId),
      readRecruitingAssessments(prisma, role.roleId),
    ]);
    if (revision === undefined) return;
    const unjudged = [...newest.keys()].filter((key) => !assessed.get(key)?.criteria);
    const taken = await claimRecruitingAssessments(
      prisma,
      role.roleId,
      revision,
      unjudged,
      notChecked("check did not answer"),
    );
    const people = taken.map((key) => newest.get(key)!);
    const entries = people.map(entryOf);
    await checkPeopleCriteria(judgeSettings, prisma, { ...role, revision }, entries, readProfile);
    await saveRecruitingAssessments(
      prisma,
      role.roleId,
      entries.flatMap((entry, at) => assessmentOf(people[at]!.candidateKey, revision, entry) ?? []),
    );
  } catch (error) {
    getLogger().warn("recruiting.criteria.unjudged failed", { error: String(error) });
  }
}

export type RecheckResult = {
  /** The role revision whose requirements the people were checked against. */
  requirementsRevision: number;
  checked: Array<{ candidateKey: string; name: string | null }>;
  partiallyChecked: Array<{
    candidateKey: string;
    name: string | null;
    uncheckedRequirements: string[];
  }>;
  /** People who keep the judgement they had, with why this check did not replace it. */
  notChecked: Array<{ candidateKey: string; name: string | null; why: string }>;
};

/**
 * The recruiter's re-check (P3): the named people's full profiles are read again and judged on
 * the role's latest requirements, one judge request per person, and the new verdicts replace the
 * old. A person the check could not judge keeps the judgement they had.
 */
export async function recheckPeople(
  judgeSettings: { resolve(): Promise<TextJudge | undefined> } | undefined,
  prisma: PrismaClient,
  role: { roleId: string; spaceId: string },
  candidateKeys: string[],
  readProfile?: PageReader,
): Promise<RecheckResult> {
  const keys = [...new Set(candidateKeys)];
  const { revision, newest } = await newestRows(prisma, role.roleId, keys);
  if (revision === undefined) throw new Error("The role was not found.");
  const result: RecheckResult = {
    requirementsRevision: revision,
    checked: [],
    partiallyChecked: [],
    notChecked: [],
  };
  const found = keys.flatMap((key) => {
    const saved = newest.get(key);
    if (!saved)
      result.notChecked.push({ candidateKey: key, name: null, why: "not in this role's results" });
    return saved ? [saved] : [];
  });
  const entries = found.map(entryOf);
  await checkPeopleCriteria(judgeSettings, prisma, { ...role, revision }, entries, readProfile);
  const judged = entries.flatMap((entry, at) =>
    entry.check ? (assessmentOf(found[at]!.candidateKey, revision, entry) ?? []) : [],
  );
  const written = new Set(
    await saveRecruitingAssessments(prisma, role.roleId, judged, { replace: true }),
  );
  entries.forEach((entry, at) => {
    const saved = found[at]!;
    const person = { candidateKey: saved.candidateKey, name: saved.name };
    if (written.has(saved.candidateKey) && entry.check) {
      const uncheckedRequirements = entry.check.criteria
        .filter(({ level }) => level === "not_checked")
        .map(({ statement }) => statement);
      if (uncheckedRequirements.length)
        result.partiallyChecked.push({ ...person, uncheckedRequirements });
      else result.checked.push(person);
    } else {
      const why = entry.row.requirements_assessment;
      result.notChecked.push({
        ...person,
        why: entry.check
          ? "the new assessment was not saved"
          : typeof why === "string"
            ? why
            : "the role has no saved requirements",
      });
    }
  });
  return result;
}

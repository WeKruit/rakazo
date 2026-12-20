import type { Actor, ListRecruitingCandidatesInput, RolePeopleCounts } from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { candidateIndexQuery } from "./recruiting.js";
import { readRecruitingAssessmentPage } from "../search/recruiting-assessments.js";
import { readRoleMailContacts } from "../mail/recruiting-role-mail-contacts.js";
import { STAGE_FIXTURE_PROVIDER } from "./recruiting-stage-contacts.js";
import { requestPeople } from "../search/recruiting-request-count.js";
import { currentCandidateQualification, roleRequestFacts, unconfirmedRequirements } from "../search/recruiting-request-progress.js";

/**
 * One state per saved person of a role, for every row Results holds. The Results page, the agents'
 * people reads and request_state filter and count by it, so no reader rebuilds it from a page of
 * rows (round Q 12-10: seven reads covered different people and agents counted names themselves).
 */
export type RolePerson = {
  kind: "candidate" | "contact";
  /** A shared-stage test contact the product added to the role (P17), by name; not one the recruiter saved. */
  stageTestContact?: string;
  /** Null for a contact the recruiter added: it is not judged against the requirements. */
  state: "verified" | "pending" | "ineligible" | null;
  /** Why an ineligible person does not qualify, as their qualification records it. */
  ineligibleBecause?: string;
  grade: string | null;
  /** The role chat's first list that showed the person; null while not shown. */
  shownInList: number | null;
  counted: boolean;
  /** Current hard requirements the evidence leaves unconfirmed, no check running (empty for contacts). */
  unconfirmed: readonly string[];
  /** Unconfirmed current hard requirements whose language check is still running. */
  beingChecked: readonly string[];
  linkedinKey: string | null;
};

export type RolePeopleFilter = Pick<ListRecruitingCandidatesInput, "state" | "kind" | "shownInChat" | "counted">;

type Db = Pick<PrismaClient, "$queryRaw" | "recruitingAssessment" | "user" | "recruitingRole" | "recruitingCandidatePage"> & Parameters<typeof readRoleMailContacts>[0];

/** Reads every saved row of the role, as the Results index lists them. */
export async function readRolePeople(
  db: Db,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleId: string,
): Promise<Map<string, RolePerson>> {
  const owned = await db.recruitingRole.findFirst({
    where: { id: roleId, userId: actor.userId, spaceId: actor.spaceId },
    select: { id: true },
  });
  if (!owned) throw new IsolationError();
  // The same grade domain the Results list sorts by: the role's newest saved result.
  const newest = await db.recruitingCandidatePage.findFirst({
    where: { roleId },
    select: { effectId: true },
    orderBy: [{ observedAt: "desc" }, { effectId: "desc" }],
  });
  const index = candidateIndexQuery(roleId, "ranking", newest?.effectId, undefined, await readRoleMailContacts(db, actor, roleId));
  const [rows, shown, facts] = await Promise.all([
    db.$queryRaw<
      {
        candidateKey: string;
        origin: string | null;
        unsourced: boolean;
        consideration: unknown;
        recruiterVerdict: string | null;
        reviewerGrade: string | null;
        linkedinUrl: string | null;
        stageFixture: string | null;
      }[]
    >(Prisma.sql`${index} SELECT "candidateKey", origin, consideration, "recruiterVerdict",
      "reviewerGrade", "linkedinUrl", EXISTS (SELECT 1 FROM recruiting_candidates c WHERE c."roleId" = ${roleId}
        AND c."candidateKey" = base."candidateKey" AND (c."contactEmail" IS NOT NULL
          OR starts_with(c."candidateKey", 'linkedin:')) AND NOT EXISTS (
          SELECT 1 FROM recruiting_candidate_occurrences o
          WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey")) AS unsourced,
      (SELECT COALESCE(c."contactName", c."contactEmail") FROM recruiting_candidates c
        WHERE c."roleId" = ${roleId} AND c."candidateKey" = base."candidateKey" AND EXISTS (
          SELECT 1 FROM recruiting_saved_profiles p WHERE p."spaceId" = ${actor.spaceId}
            AND p."ownerUserId" = ${actor.userId} AND p."personKey" = base."candidateKey"
            AND p.provider = ${STAGE_FIXTURE_PROVIDER})) AS "stageFixture" FROM base`),
    db.$queryRaw<{ key: string; round: number }[]>(Prisma.sql`
      SELECT p.key, min(c.round)::int AS round FROM recruiting_calibration_rounds c
      CROSS JOIN LATERAL unnest(c."candidateKeys") AS p(key)
      WHERE c."roleId" = ${roleId} GROUP BY p.key`),
    roleRequestFacts(db, actor, [roleId]),
  ]);
  // A saved address or profile link no search ever returned is a contact (a recruiter-saved person
  // or a stage test contact), never a candidate (P22; round X 12-10 counted the stage contacts as candidates).
  const contact = (row: (typeof rows)[number]) => Boolean(row.origin) || row.unsourced;
  const candidates = rows.filter((row) => !contact(row)).map((row) => row.candidateKey);
  const { evidenceByKey, hardCriteria } = await readRecruitingAssessmentPage(db, roleId, candidates);
  const firstList = new Map(shown.map((row) => [row.key, row.round]));
  const roleFacts = facts.get(roleId);
  const counted = new Set(roleFacts ? requestPeople(roleFacts).counted : []);
  return new Map(
    rows.map((row) => {
      const qualification = contact(row)
        ? null
        : currentCandidateQualification(
            row.consideration,
            actor,
            row.recruiterVerdict,
            evidenceByKey.get(row.candidateKey),
            hardCriteria,
            row.reviewerGrade,
          );
      return [
        row.candidateKey,
        {
          kind: contact(row) ? "contact" : "candidate",
          ...(contact(row) && row.stageFixture ? { stageTestContact: row.stageFixture } : {}),
          state: qualification?.state ?? null,
          // Round BD PM: asked about the people left out of the chat, the role could name and explain
          // the pending ones but not the ineligible ones, whose reason was only on Results.
          ...(qualification?.state === "ineligible" ? { ineligibleBecause: qualification.reason } : {}),
          grade: row.reviewerGrade,
          shownInList: firstList.get(row.candidateKey) ?? null,
          counted: counted.has(row.candidateKey),
          ...unconfirmedSplit(
            contact(row) ? [] : unconfirmedRequirements(evidenceByKey.get(row.candidateKey), hardCriteria),
            roleFacts?.beingChecked.get(row.candidateKey) ?? [],
          ),
          linkedinKey: row.linkedinUrl ? recruitingLinkedinPersonKey(row.linkedinUrl) : null,
        } satisfies RolePerson,
      ] as const;
    }),
  );
}

function unconfirmedSplit(open: readonly string[], checking: readonly string[]) {
  return {
    unconfirmed: open.filter((statement) => !checking.includes(statement)),
    beingChecked: open.filter((statement) => checking.includes(statement)),
  };
}

export function countRolePeople(people: ReadonlyMap<string, RolePerson>): RolePeopleCounts {
  const counts: RolePeopleCounts = {
    total: people.size,
    candidates: 0,
    contacts: 0,
    qualifying: 0,
    notCounting: 0,
    ineligible: 0,
    countedByGrade: {},
    shownInChat: 0,
    qualifyingNotShownInChat: 0,
    countedForRequest: 0,
    qualifyingOutsideRequest: 0,
    countedUnconfirmed: 0,
    countedConfirmed: 0,
    distinctLinkedIn: 0,
  };
  const linkedin = new Set<string>();
  const byMissing = new Map<string, { missing: string[]; people: number }>();
  const notCountingByMissing = new Map<string, { missing: string[]; people: number }>();
  const notCountingByGrade: Record<string, number> = {};
  const countedLacking: Record<string, number> = {};
  const countedBeingChecked: Record<string, number> = {};
  const notCountingLacking: Record<string, number> = {};
  const ineligibleBecause: Record<string, number> = {};
  for (const person of people.values()) {
    if (person.state === "ineligible" && person.kind === "candidate" && person.ineligibleBecause)
      ineligibleBecause[person.ineligibleBecause] = (ineligibleBecause[person.ineligibleBecause] ?? 0) + 1;
    counts[person.kind === "contact" ? "contacts" : "candidates"] += 1;
    if (person.state) counts[person.state === "verified" ? "qualifying" : person.state === "pending" ? "notCounting" : person.state] += 1;
    if (person.state === "verified") {
      if (person.shownInList === null) counts.qualifyingNotShownInChat += 1;
      if (!person.counted) counts.qualifyingOutsideRequest += 1;
    }
    if (person.shownInList !== null) counts.shownInChat += 1;
    if (person.counted) {
      counts.countedForRequest += 1;
      const grade = person.grade ?? "ungraded";
      counts.countedByGrade[grade] = (counts.countedByGrade[grade] ?? 0) + 1;
    }
    if (person.counted && person.unconfirmed.length) counts.countedUnconfirmed += 1;
    if (person.counted && !person.unconfirmed.length && !person.beingChecked.length) counts.countedConfirmed += 1;
    if (person.counted)
      for (const requirement of new Set(person.beingChecked))
        countedBeingChecked[requirement] = (countedBeingChecked[requirement] ?? 0) + 1;
    if (person.counted && person.unconfirmed.length) {
      const missing = [...person.unconfirmed].sort();
      const group = byMissing.get(JSON.stringify(missing)) ?? { missing, people: 0 };
      group.people += 1;
      byMissing.set(JSON.stringify(missing), group);
      for (const requirement of new Set(missing)) countedLacking[requirement] = (countedLacking[requirement] ?? 0) + 1;
    }
    if (person.state === "pending" && person.kind === "candidate") {
      const grade = person.grade ?? "ungraded";
      notCountingByGrade[grade] = (notCountingByGrade[grade] ?? 0) + 1;
      if (person.unconfirmed.length) {
        const missing = [...person.unconfirmed].sort();
        const group = notCountingByMissing.get(JSON.stringify(missing)) ?? { missing, people: 0 };
        group.people += 1;
        notCountingByMissing.set(JSON.stringify(missing), group);
        for (const requirement of new Set(missing))
          notCountingLacking[requirement] = (notCountingLacking[requirement] ?? 0) + 1;
      }
    }
    if (person.linkedinKey) linkedin.add(person.linkedinKey);
  }
  if (Object.keys(notCountingByGrade).length) counts.notCountingByGrade = notCountingByGrade;
  if (Object.keys(countedLacking).length) counts.countedLacking = countedLacking;
  if (Object.keys(countedBeingChecked).length) counts.countedBeingChecked = countedBeingChecked;
  if (Object.keys(notCountingLacking).length) counts.notCountingLacking = notCountingLacking;
  if (Object.keys(ineligibleBecause).length) counts.ineligibleBecause = ineligibleBecause;
  if (notCountingByMissing.size)
    counts.notCountingByMissing = [...notCountingByMissing.values()].sort((a, b) => b.people - a.people);
  counts.distinctLinkedIn = linkedin.size;
  if (byMissing.size)
    counts.countedUnconfirmedByMissing = [...byMissing.values()].sort((a, b) => b.people - a.people);
  const stageTestContacts = [...people.values()].flatMap((person) =>
    person.stageTestContact ? [person.stageTestContact] : [],
  );
  return stageTestContacts.length ? { ...counts, stageTestContacts } : counts;
}

/** The keys matching every filter given; null when no filter narrows the role. */
export function selectRolePeople(people: ReadonlyMap<string, RolePerson>, filter: RolePeopleFilter) {
  if (filter.state === undefined && filter.kind === undefined && filter.shownInChat === undefined && filter.counted === undefined)
    return null;
  return [...people].flatMap(([key, person]) =>
    (filter.state === undefined || person.state === filter.state)
      && (filter.kind === undefined || person.kind === filter.kind)
      && (filter.shownInChat === undefined || (person.shownInList !== null) === filter.shownInChat)
      && (filter.counted === undefined || person.counted === filter.counted)
      ? [key]
      : [],
  );
}

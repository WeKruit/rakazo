import { requestPeople } from "./recruiting-request-count.js";
import { pendingRoundDirections } from "./recruiting-round-direction.js";
import { requestRoundYield } from "./recruiting-round-yield.js";
import type { RecruitingBriefDraft, RecruitingCriterion, Actor, ExaRunBinding, RecruitingCandidateQualification, RecruitingRequirementOutcome } from "@rakazo/contracts";
import {
  recruitingSearchBriefMarkdown,
  MIN_SEARCH_RUN_USD,
  RECRUITING_CALIBRATION_ROUND_SIZE,
  RecruitingSearchReadIssueSchema,
  verifiedRequestCount,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { originalRecruiterMessageId, quotesText } from "@rakazo/db";
import { originalExaGradesSql } from "./recruiting-exa-grades.js";
import {
  historicalExaEvidence,
  pendingExaFindingReason,
  languageCheckMeets,
  pendingVerificationReason,
  savedHardCriteria,
} from "./recruiting-assessments.js";
import { readRecruitingSearchBudgets } from "./recruiting-request-budget.js";
import {
  historicalRequestOwners,
  lockRequestOwners,
  persistRequestOwners,
} from "./recruiting-request-ownership.js";
import { recruiterDecision, resultsMark } from "./recruiting-search-quality.js";
import {
  priorModelBlockSql,
  RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX,
  terminalDeliveryAttemptSql,
} from "../roles/recruiting-terminal-delivery.js";
import { IsolationError } from "@rakazo/db";
import { submitConversationWakeOnce } from "../conversations/session-inputs.js";
import { accountSpend } from "../billing/usage.js";

type ReadDb = Pick<PrismaClient, "$queryRaw">;
type Owner = Pick<Actor, "userId" | "spaceId">;
type Scope = Owner & { roleId: string };
type Criterion = ExaRunBinding["hardCriteria"][number];
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const sourced = (urls: unknown) =>
  Array.isArray(urls) &&
  urls.some((url: unknown) => typeof url === "string" && /^https?:\/\/[^\s/]+/i.test(url));

export type CandidateQualification = RecruitingCandidateQualification;

/** Exa owns the semantic finding. The product checks only its identity, coverage and citations. */
export function exaQualification(
  raw: unknown,
  criteria: readonly Criterion[],
): CandidateQualification {
  return evaluateExaRequirements(raw, criteria);
}

/**
 * Each current hard requirement's outcome for one person, from the same saved finding the count
 * reads: met (sourced confirmation, or the language check met it), not met (sourced contradiction)
 * or open. Results shows it per requirement; who counts derives from it too.
 */
export function requirementOutcomes(
  raw: unknown,
  criteria: readonly Criterion[],
): RecruitingRequirementOutcome[] {
  const findings = (Array.isArray(record(raw)?.hardCriteria) ? (record(raw)!.hardCriteria as unknown[]) : []).map(record);
  return criteria.map((criterion) => {
    const matches = findings.filter((f) => f?.id === criterion.id && f.statement === criterion.statement);
    const finding = matches.length === 1 ? matches[0] : undefined;
    const pending = pendingVerificationReason(criterion, finding ?? undefined);
    const cited = nonempty(finding?.evidence) && sourced(finding?.sourceUrls);
    const status: RecruitingRequirementOutcome["status"] =
      (finding?.status === "confirmed" && cited) || (!pending && languageDecided(criterion, finding))
        ? "met"
        : finding?.status === "contradicted" && cited && !pending
          ? "not_met"
          : "open";
    return { id: criterion.id, statement: criterion.statement, status };
  });
}

/** The current hard requirements the search has not confirmed with sourced evidence for a person. */
export function unconfirmedRequirements(raw: unknown, criteria: readonly Criterion[]): string[] {
  return requirementOutcomes(raw, criteria).flatMap((outcome) =>
    outcome.status === "met" ? [] : [outcome.statement],
  );
}

/** A spoken-language requirement the configured language check met on this sourced person. */
function languageDecided(criterion: Criterion, finding: Record<string, unknown> | null | undefined) {
  return (
    (criterion.verificationMethod === "spoken_language" ||
      finding?.verificationMethod === "spoken_language") &&
    languageCheckMeets(finding ?? undefined) &&
    sourced(finding?.sourceUrls)
  );
}

/** Admission may wait for already running checks without crediting these people to the target. */
function awaitsOnlyLanguageChecks(
  raw: unknown,
  criteria: readonly Criterion[],
  outstanding: ReadonlySet<string>,
) {
  return (
    outstanding.size > 0 &&
    exaQualification(raw, criteria).state === "pending" &&
    evaluateExaRequirements(raw, criteria, outstanding).state === "verified"
  );
}

function evaluateExaRequirements(
  raw: unknown,
  criteria: readonly Criterion[],
  inFlight?: ReadonlySet<string>,
): CandidateQualification {
  const evidence = record(raw);
  if (
    !evidence ||
    !nonempty(evidence.runId) ||
    !nonempty(evidence.sourceEffectId) ||
    !sourced(evidence.sourceUrls) ||
    !Array.isArray(evidence.hardCriteria)
  )
    return {
      state: "pending",
      reason: "Awaiting sourced evidence for the current requirements.",
    };
  const findings = evidence.hardCriteria.map(record);
  for (const criterion of criteria) {
    const matches = findings.filter(
      (f) => f?.id === criterion.id && f.statement === criterion.statement,
    );
    const finding = matches.length === 1 ? matches[0] : undefined;
    if (
      finding?.status === "contradicted" &&
      !pendingVerificationReason(criterion, finding) &&
      nonempty(finding.evidence) &&
      sourced(finding.sourceUrls)
    )
      return { state: "ineligible", reason: criterion.statement };
  }
  for (const criterion of criteria) {
    const matches = findings.filter(
      (f) => f?.id === criterion.id && f.statement === criterion.statement,
    );
    const finding = matches.length === 1 ? matches[0] : undefined;
    const pendingReason = pendingVerificationReason(criterion, finding);
    const waitingForProfile =
      inFlight?.has(criterion.id) &&
      !finding?.languageCheck &&
      (criterion.verificationMethod === "spoken_language" ||
        finding?.verificationMethod === "spoken_language");
    if (pendingReason && !waitingForProfile) return { state: "pending", reason: pendingReason };
    if (!pendingReason && languageDecided(criterion, finding)) continue;
    if (
      finding?.status !== "confirmed" ||
      !nonempty(finding.evidence) ||
      !sourced(finding.sourceUrls)
    )
      return { state: "pending", reason: pendingExaFindingReason(criterion.statement, finding) };
  }
  return findings.length === criteria.length
    ? { state: "verified", reason: "The search verified the current hard requirements." }
    : { state: "pending", reason: "The saved findings do not cover the current requirements." };
}

/** Here "verified" means eligible to count. A grade can leave current requirements open. */
function countQualification(
  consideration: unknown,
  actor: Owner,
  verdict: unknown,
  evidence: unknown,
  hardCriteria: readonly Criterion[],
  grade?: string | null,
): CandidateQualification {
  if (resultsMark(recruiterDecision(consideration, actor), verdict === "not_fit") === "not a fit")
    return { state: "ineligible", reason: "Ruled out by the recruiter." };
  const qualification = exaQualification(evidence, hardCriteria);
  // "Find N" counts every person the search found and graded, whatever the grade (maintainer
  // 2026-12-19: "不要再卡人，找出来是什么就是什么"); a profile silent on a requirement still counts.
  // Only the recruiter's own words hold a person back: their Results mark, a requirement they said
  // counts only once confirmed (user card 12-11 12:52), and a must-have the person's sourced
  // evidence shows unmet (ineligible above).
  const mustConfirm = hardCriteria.filter((criterion) => criterion.confirmationRequired);
  if (
    qualification.state !== "pending" ||
    !grade ||
    unconfirmedRequirements(evidence, mustConfirm).length
  )
    return qualification;
  // Counting by the grade is not confirmation: say how many requirements still lack a source.
  const unconfirmed = unconfirmedRequirements(evidence, hardCriteria).length;
  return {
    state: "verified",
    reason: `The search graded this person ${grade}.`,
    ...(unconfirmed ? { unconfirmed } : {}),
  };
}

/** The person's qualification, with each current hard requirement's outcome for Results. */
export function currentCandidateQualification(
  consideration: unknown,
  actor: Owner,
  verdict: unknown,
  evidence: unknown,
  hardCriteria: readonly Criterion[],
  grade?: string | null,
): CandidateQualification {
  const qualification = countQualification(consideration, actor, verdict, evidence, hardCriteria, grade);
  return hardCriteria.length
    ? { ...qualification, requirements: requirementOutcomes(evidence, hardCriteria) }
    : qualification;
}

export type RecruitingRequestProgress = import("@rakazo/contracts").RecruitingRequestProgress;
export type RoleRequestFacts = {
  hasSavedCandidates: boolean;
  progress: RecruitingRequestProgress;
  candidates: Map<string, CandidateQualification>;
  /** Per person not ineligible, the current hard requirements the search left unconfirmed. */
  openRequirements: Map<string, string[]>;
  /** Per person: unconfirmed current hard requirements whose language check is still running. */
  beingChecked: Map<string, string[]>;
  /** Current hard requirements the recruiter said count only once confirmed (confirmationRequired). */
  countedOnlyOnceConfirmed: string[];
  readyToShow: number;
  awaitingLanguageChecks: number;
  unclaimed: string[];
  qualifiedAwaiting: Set<string>;
  /** People of this request shown in one of its lists (first list after its afterRound). */
  inRequest: Set<string>;
  /** Per person of this request: the chat list that first showed them, null while not shown. */
  shownInList: Map<string, number | null>;
  /** Per person of this request: the search's first grade. */
  grades: Map<string, string | null>;
  usedByAnotherRequest: Set<string>;
  availableForCalibration: number;
  hasRound: boolean;
  /** Distinct people shown in this role's rounds so far: the first sample fills across rounds. */
  sampleShown: number;
  awaitingCalibration: boolean;
  needsNewCalibrationSample: boolean;
  replacementCalibration: boolean;
  /** The request can expand beyond its first sample. Human decisions remain on the round. */
  calibrated: boolean;
  /** The request holds its search slot or a people search for it is running. */
  searching: boolean;
  /** A people search (not a re-check of people already shown) is running in the role's chat. */
  sourcingRun: boolean;
};

/** request_state's `searching`: the request holds its search slot or a people search runs for it. */
export function requestSearchRunning(facts: Pick<RoleRequestFacts, "searching" | "progress">) {
  return !facts.progress.stopped && (facts.searching || Boolean(facts.progress.activeSearchRunId));
}

/**
 * A people search with a provider receipt is finding people for the role now, the answer the run
 * facts and the sidebar share. A re-check of people already shown is not one (stage PM14 12-14).
 */
export function confirmedSearchRunning(facts: Pick<RoleRequestFacts, "sourcingRun" | "progress">) {
  return !facts.progress.stopped && (facts.sourcingRun || Boolean(facts.progress.activeSearchRunId));
}

function emptyFacts(): RoleRequestFacts {
  return {
    progress: { requestId: null, target: null, counted: 0, remaining: null, stopped: false },
    candidates: new Map(),
    openRequirements: new Map(),
    beingChecked: new Map(),
    countedOnlyOnceConfirmed: [],
    hasSavedCandidates: false,
    readyToShow: 0,
    awaitingLanguageChecks: 0,
    unclaimed: [],
    qualifiedAwaiting: new Set(),
    inRequest: new Set(),
    shownInList: new Map(),
    grades: new Map(),
    usedByAnotherRequest: new Set(),
    availableForCalibration: 0,
    hasRound: false,
    sampleShown: 0,
    awaitingCalibration: false,
    needsNewCalibrationSample: false,
    replacementCalibration: false,
    calibrated: false,
    searching: false,
    sourcingRun: false,
  };
}

/** The first revision in the current uninterrupted set of hard requirements. An unrelated
 * brief edit preserves valid evidence, while undoing a material change starts a fresh check. */
export function hardRevision(roleId: Prisma.Sql, current: Prisma.Sql) {
  return Prisma.sql`(
    SELECT max(revision) FILTER (WHERE signature IS DISTINCT FROM previous)
    FROM (
      SELECT revision, signature, lag(signature) OVER (ORDER BY revision) AS previous
      FROM (
        SELECT v.revision, coalesce((
          SELECT jsonb_agg(jsonb_build_array(item->'id',item->'expression',coalesce(item->>'verificationMethod','profile')) ORDER BY item->>'id')
          FROM jsonb_array_elements(v.criteria) item WHERE item->>'priority'='hard'
        ),'[]'::jsonb) AS signature
        FROM recruiting_role_revisions v WHERE v."roleId"=${roleId} AND v.revision<=${current}
      ) signatures
    ) changes
  )`;
}

export async function roleHardRequirementsSnapshot(db: ReadDb, scope: Scope | { roleId: string }) {
  const {revision, hardCriteria} = await roleSearchRevision(db, scope);
  return {revision, hardCriteria};
}

export async function roleSearchRevision(db: ReadDb, scope: Scope | { roleId: string }) {
  const [row] = await db.$queryRaw<{ revision: number; criteria: RecruitingCriterion[]; brief: RecruitingBriefDraft | null; ideals: unknown; preferences: string[] }[]>(Prisma.sql`
    SELECT ${hardRevision(Prisma.sql`r.id`, Prisma.sql`v.revision`)} AS revision, v.criteria, v.brief, v.ideals, v.preferences
    FROM recruiting_roles r JOIN recruiting_role_revisions v ON v.id=r."currentRevisionId"
    WHERE r.id=${scope.roleId} ${"userId" in scope ? Prisma.sql`AND r."userId"=${scope.userId} AND r."spaceId"=${scope.spaceId}` : Prisma.empty}
  `);
  if (!row) throw new IsolationError();
  return { ...row, hardCriteria: savedHardCriteria(row.criteria) };
}

export async function roleSearchRequirementsSnapshot(db: ReadDb, scope: Scope | { roleId: string }) {
  const row = await roleSearchRevision(db, scope);
  return { revision: row.revision, hardCriteria: row.hardCriteria, searchBrief: recruitingSearchBriefMarkdown(row) };
}

/** Only a completed native decision identifying the exact published round can authorize its replacement. */
function calibrationRoundRejected(roundEffectId: Prisma.Sql) {
  return Prisma.sql`EXISTS (SELECT 1 FROM external_effects f WHERE f.kind='recruiting_feedback'
    AND f.status='completed' AND f.request @> '{"target":"round","operation":"reject","intent":{"basis":"direct"}}'::jsonb
    AND f.result->>'status' IN ('recorded','already_recorded') AND f.result->>'roundEffectId'=${roundEffectId})`;
}

export async function readCalibrationRejection(db: ReadDb, roundEffectId: string) {
  const [decision] = await db.$queryRaw<{ rejected: boolean }[]>(Prisma.sql`
    SELECT ${calibrationRoundRejected(Prisma.sql`${roundEffectId}`)} AS rejected`);
  return decision?.rejected ?? false;
}

/** One SQL snapshot across roles, the current human request, first presentation, current
 * requirements, recruiter marks and Exa evidence. Presentation in a previous request can
 * never earn a second place. No historical cardinality is treated as a verified count. */
export async function roleRequestFacts(
  db: ReadDb & Pick<PrismaClient, "user">,
  actor: Owner,
  roleIds: readonly string[],
  unshown?: readonly string[] | "discovery",
) {
  const facts = new Map<string, RoleRequestFacts>();
  if (!roleIds.length) return facts;
  type Row = {
    roleId: string;
    requirementsRevision: number;
    criteria: unknown;
    requestId: string | null;
    target: number | null;
    stopped: boolean;
    providerRefusal: string | null;
    hasRound: boolean;
    awaitingCalibration: boolean;
    sampleShown: number;
    replacementCalibration: boolean;
    calibrated: boolean;
    searchSlotHeld: boolean;
    sourcingRun: boolean;
    activeSearchRunId: string | null;
    searchReadIssue: unknown;
    sourceUpdates: number | null;
    searchSteps: number | null;
    sourceStarted: boolean | null;
    unconfirmedSearch: boolean;
    searchDelivery: "pending" | "blocked" | null;
    shortlistedCount: number;
    hasSavedCandidates: boolean;
    resultsSaved: boolean;
    awaitingPresentation: boolean;
    priorOwner: boolean;
    candidateKey: string | null;
    firstShownAt: Date | null;
    firstRound: number | null;
    inRequest: boolean;
    verdict: unknown;
    consideration: unknown;
    exaEvidence: unknown;
    pendingLanguageCriteria: string[] | null;
  };
  const historical = await historicalRequestOwners(db, actor, roleIds);
  const rows = await db.$queryRaw<
    Row[]
  >(Prisma.sql`
    WITH roles AS (
      SELECT r.id, ${hardRevision(Prisma.sql`r.id`, Prisma.sql`rev.revision`)} AS revision, r."sourceThreadId", rev.criteria,
        EXISTS (SELECT 1 FROM recruiting_candidates saved WHERE saved."roleId"=r.id) AS "hasSavedCandidates",
        (SELECT count(*)::int FROM recruiting_candidates sc WHERE sc."roleId"=r.id AND sc.shortlisted) AS "shortlistedCount"
        FROM recruiting_roles r JOIN recruiting_role_revisions rev ON rev.id=r."currentRevisionId"
       WHERE r.id IN (${Prisma.join([...new Set(roleIds)])}) AND r."spaceId"=${actor.spaceId} AND r."userId"=${actor.userId}
    ), owners AS (
      SELECT c."roleId",c."candidateKey",c."creditedRequestId" AS "requestId" FROM recruiting_candidates c
      JOIN roles r ON r.id=c."roleId" WHERE c."creditedRequestId" IS NOT NULL
      UNION ALL SELECT h.* FROM jsonb_to_recordset(${JSON.stringify(historical)}::jsonb) AS h("roleId" text,"candidateKey" text,"requestId" text)
      WHERE NOT EXISTS(SELECT 1 FROM recruiting_candidates c WHERE c."roleId"=h."roleId" AND c."candidateKey"=h."candidateKey" AND c."creditedRequestId" IS NOT NULL)
    ), requests AS (
      SELECT DISTINCT ON (q."roleId") q.* FROM recruiting_search_requests q
        JOIN roles r ON r.id=q."roleId" ORDER BY q."roleId", q."sourceSeq" DESC
    ), rounds AS (
      SELECT c.* FROM recruiting_calibration_rounds c JOIN roles r ON r.id=c."roleId"
    ), sample AS (
      -- People are shown as each search returns them, so the first sample of ten can span rounds.
      SELECT c."roleId", count(DISTINCT p.key)::int AS shown
      FROM rounds c CROSS JOIN LATERAL unnest(c."candidateKeys") AS p(key) GROUP BY c."roleId"
    ), expansion AS (
      -- Only the recruiter's review of the first ten (feedback sent or skipped) lets the search go
      -- on past them (maintainer 2026-12-14: the first ten get feedback unless the recruiter skips).
      SELECT DISTINCT c."roleId" FROM rounds c WHERE c."approvedAt" IS NOT NULL
    ), shown AS (
      SELECT c."roleId", p.key, min(c.round) AS first_round, min(c."createdAt") AS first_shown
      FROM rounds c CROSS JOIN LATERAL unnest(c."candidateKeys") AS p(key) GROUP BY c."roleId",p.key
    ), observed AS (
      SELECT r.id AS "roleId", n."threadId",n."botId",e.result->>'recruitingTerminalEffectId' AS receipt,
        e.result ? 'recruitingResultsSaved' AS saved,
        e."idempotencyKey"=q."activeSearchKey" AS active,
        concat(${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}::text,e.result#>>'{recruitingSearchBinding,runId}',':ended') AS key,
        e."createdAt"
      FROM requests q JOIN roles r ON r.id=q."roleId"
      JOIN runs n ON n."threadId"=r."sourceThreadId" AND n."userId"=${actor.userId} AND n."spaceId"=${actor.spaceId}
      JOIN external_effects e ON e."runId"=n.id AND e."spaceId"=n."spaceId" AND e."recruitingExaSource"
      WHERE e.status='completed' AND e.result ? 'recruitingTerminalEffectId'
        AND e.result#>>'{recruitingSearchBinding,creationKey}'=e."idempotencyKey"
        AND e.result#>>'{recruitingSearchBinding,roleId}'=r.id AND e.result#>>'{recruitingSearchBinding,requestId}'=q."sourceMessageId"
        AND e.result#>'{recruitingSearchBinding,candidateKeys}'='[]'::jsonb
    ), awaiting AS (
      SELECT DISTINCT a."roleId",o."candidateKey",a.receipt FROM observed a JOIN recruiting_candidate_occurrences o
        ON o."profileSourceEffectId"=a.receipt AND o."roleId"=a."roleId"
      WHERE NOT EXISTS (SELECT 1 FROM shown s WHERE s."roleId"=o."roleId" AND s.key=o."candidateKey")
    ), queued_languages AS (
      SELECT DISTINCT ON (r.id,a."candidateKey") r.id AS "roleId",a."candidateKey",
        saving.result->'languageCheckRows'->(o."rowIndex"::text) AS criteria
      FROM roles r JOIN requests q ON q."roleId"=r.id
      JOIN recruiting_assessments a ON a."roleId"=r.id AND a."requirementsRevision"=r.revision
        AND a."exaEvidence"->>'requestId'=q."sourceMessageId"
      JOIN recruiting_candidate_occurrences o ON o."roleId"=a."roleId" AND o."candidateKey"=a."candidateKey"
        AND o."profileSourceEffectId"=a."exaEvidence"->>'sourceEffectId'
      JOIN recruiting_candidate_pages p ON p."effectId"=o."pageId"
      JOIN external_effects saving ON saving.id=p."effectId" AND saving.kind='recruiting_research' AND saving.status='completed'
      WHERE (saving.result->'languageCheckRows') ? (o."rowIndex"::text)
        AND NOT EXISTS (SELECT 1 FROM external_effects done WHERE done."idempotencyKey"=
          concat('recruiting-profile-project:',p."effectId",':',p."artifactHash") AND done.status='completed')
    ), delivery AS (
      SELECT DISTINCT ON (a."roleId") a."roleId",CASE WHEN (w.status IN ('failed','completed') AND (w.blocked OR w."stopKind" IS NOT NULL))
        OR (w.id IS NULL AND ${priorModelBlockSql(Prisma.sql`a."threadId"`, Prisma.sql`a."botId"`, Prisma.sql`a."createdAt"`)})
        THEN 'blocked'
        -- A notice is delivered once (nextTerminalDeliveryKey): after the role's turn on it
        -- completes, no chat update is coming (prod 12-14: "Preparing chat update" beside a stop).
        WHEN w.status='completed' THEN NULL ELSE 'pending' END AS state
      FROM observed a LEFT JOIN LATERAL (${terminalDeliveryAttemptSql(Prisma.sql`a."threadId"`, Prisma.sql`a."botId"`, Prisma.sql`a.key`)}) w ON true
      -- A published sample settles its own delivery even when unverified rows remain in Results.
      WHERE a.active OR (EXISTS(SELECT 1 FROM awaiting p WHERE p.receipt=a.receipt)
        AND NOT EXISTS (
          SELECT 1 FROM recruiting_candidate_occurrences o
          JOIN shown s ON s."roleId"=o."roleId" AND s.key=o."candidateKey"
          JOIN requests q ON q."roleId"=s."roleId" AND s.first_round>q."afterRound"
          WHERE o."roleId"=a."roleId" AND o."profileSourceEffectId"=a.receipt
        ))
      ORDER BY a."roleId",a."createdAt" DESC
    ), people AS (
      SELECT s.* FROM shown s LEFT JOIN requests q ON q."roleId"=s."roleId"
      WHERE s.first_round>q."afterRound" ${Array.isArray(unshown) && unshown.length ? Prisma.sql`OR s.key IN (${Prisma.join(unshown)})` : Prisma.empty}
      UNION SELECT a."roleId",a."candidateKey",NULL,NULL FROM awaiting a
      UNION SELECT l."roleId",l."candidateKey",NULL,NULL FROM queued_languages l
        WHERE NOT EXISTS (SELECT 1 FROM shown s WHERE s."roleId"=l."roleId" AND s.key=l."candidateKey")
      UNION SELECT own."roleId",own."candidateKey",NULL,NULL FROM owners own
        JOIN requests q ON q."roleId"=own."roleId" AND q."sourceMessageId"=own."requestId"
        WHERE NOT EXISTS(SELECT 1 FROM shown s WHERE s."roleId"=own."roleId" AND s.key=own."candidateKey")
      ${
        // Every person a search saved to the role is read, shown in a chat list or not: the
        // Results table is where found people are seen and counted (user 12-19), so a count never
        // waits on a chat list or on a credit stored under an older rule (prod 12-20: 11 people
        // in Results, never listed in chat, left out of "19 counted").
        !Array.isArray(unshown) || unshown.length
          ? Prisma.sql`
        UNION SELECT c."roleId",c."candidateKey",NULL,NULL FROM recruiting_candidates c
        JOIN roles r ON r.id=c."roleId"
        WHERE NOT EXISTS (SELECT 1 FROM shown s WHERE s."roleId"=r.id AND s.key=c."candidateKey")
        AND ${
          unshown === "discovery"
            ? Prisma.sql`(EXISTS (SELECT 1 FROM recruiting_assessments a WHERE a."roleId"=r.id
              AND a."candidateKey"=c."candidateKey" AND a."requirementsRevision"=r.revision AND a."exaEvidence" IS NOT NULL)
              OR (NOT EXISTS (SELECT 1 FROM expansion x WHERE x."roleId"=r.id)
                AND EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o WHERE o."roleId"=r.id AND o."candidateKey"=c."candidateKey")))`
            : unshown === undefined
              ? Prisma.sql`EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o WHERE o."roleId"=r.id AND o."candidateKey"=c."candidateKey")`
              : Prisma.sql`c."candidateKey" IN (${Prisma.join([...unshown])})`
        }
      `
          : Prisma.empty
      }
    )
    SELECT r.id AS "roleId", r.criteria, r."shortlistedCount", r."hasSavedCandidates", q."sourceMessageId" AS "requestId", q.target,
      q."stoppedAt" IS NOT NULL AS stopped, q."providerRefusal",
      latest.round IS NOT NULL AS "hasRound",
      (latest.round IS NOT NULL AND NOT latest.rejected AND latest."approvedAt" IS NULL
        AND COALESCE(sample.shown,0)>=${RECRUITING_CALIBRATION_ROUND_SIZE})
        AS "awaitingCalibration", COALESCE(sample.shown,0) AS "sampleShown",
      COALESCE(latest.rejected,false) AS "replacementCalibration",
      EXISTS (SELECT 1 FROM expansion c WHERE c."roleId"=r.id) AS calibrated,
      -- A stopped request adds nobody: its run is being cancelled, so it does not read as searching
      -- (round AS pause: stopped and still "searching" for 80 s, Kruit said the pause was unconfirmed).
      (q."stoppedAt" IS NULL AND q."activeSearchKey" IS NOT NULL) AS "searchSlotHeld",
      (q."stoppedAt" IS NULL AND (EXISTS (SELECT 1 FROM external_effects e JOIN runs n ON n.id=e."runId"
        WHERE n."threadId"=r."sourceThreadId" AND e.kind='work_estimate' AND e.status='running'
          AND starts_with(e."idempotencyKey",'work_estimate:agent_run_')
          AND (e.request->>'requestId' IS NULL OR
            (e.request->>'roleId'=r.id AND e.request->>'requestId'=q."sourceMessageId"))
          -- A re-check of people already shown finds nobody new, so it is not a search (stage PM14
          -- 12-14: the role told the recruiter "the search is still running" during a re-check).
          AND NOT EXISTS (SELECT 1 FROM external_effects b WHERE b."runId"=e."runId"
            AND b.result#>>'{recruitingSearchBinding,runId}'=substr(e."idempotencyKey",15)
            AND COALESCE(b.result#>'{recruitingSearchBinding,candidateKeys}','[]'::jsonb)<>'[]'::jsonb)))) AS "sourcingRun",
      CASE WHEN active.status='completed' AND active."recruitingExaSource"
        AND active.result#>>'{recruitingSearchBinding,roleId}'=q."roleId"
        AND active.result#>>'{recruitingSearchBinding,requestId}'=q."sourceMessageId"
        AND active.result#>>'{recruitingSearchBinding,creationKey}'=q."activeSearchKey"
        AND starts_with(active.result#>>'{recruitingSearchBinding,runId}','agent_run_')
        THEN active.result#>>'{recruitingSearchBinding,runId}' END AS "activeSearchRunId",
      CASE WHEN NOT active.result ? 'recruitingTerminalEffectId' THEN active.result#>'{recruitingSearchRead,issue}' END AS "searchReadIssue",
      CASE WHEN jsonb_typeof(active.result#>'{recruitingSearchPreview,eventIds}')='array' THEN
        (active.result#>>'{recruitingSearchPreview,sources}')::integer END AS "sourceUpdates",
      (active.result#>>'{recruitingSearchPreview,steps}')::integer AS "searchSteps",
      (active.result#>>'{recruitingSearchPreview,started}')::boolean AS "sourceStarted",
      active.status='uncertain' AS "unconfirmedSearch", d.state AS "searchDelivery",
      EXISTS(SELECT 1 FROM observed a WHERE a."roleId"=r.id AND a.saved) AS "resultsSaved",
      (own."requestId"=q."sourceMessageId" AND s.first_shown IS NULL) AS "awaitingPresentation",
      (own."requestId"<>q."sourceMessageId") AS "priorOwner",
      s.key AS "candidateKey", s.first_shown AS "firstShownAt", s.first_round AS "firstRound", s.first_round>q."afterRound" AS "inRequest",
      r.revision AS "requirementsRevision", c.verdict,c.consideration,a."exaEvidence",
      language.criteria AS "pendingLanguageCriteria"
    FROM roles r LEFT JOIN requests q ON q."roleId"=r.id
    LEFT JOIN external_effects active ON active."idempotencyKey"=q."activeSearchKey"
    LEFT JOIN LATERAL (SELECT c.*, ${calibrationRoundRejected(Prisma.sql`c."effectId"`)} AS rejected
      FROM rounds c WHERE c."roleId"=r.id ORDER BY c.round DESC LIMIT 1) latest ON true
    LEFT JOIN delivery d ON d."roleId"=r.id
    LEFT JOIN sample ON sample."roleId"=r.id
    LEFT JOIN people s ON s."roleId"=r.id
    LEFT JOIN queued_languages language ON language."roleId"=r.id AND language."candidateKey"=s.key
    LEFT JOIN owners own ON own."roleId"=r.id AND own."candidateKey"=s.key
    LEFT JOIN recruiting_candidates c ON c."roleId"=r.id AND c."candidateKey"=s.key
    LEFT JOIN recruiting_assessments a ON a."roleId"=r.id AND a."candidateKey"=s.key AND a."requirementsRevision"=r.revision
  `);
  const replayed = await historicalExaEvidence(db, rows);
  const gradeRows = rows.some((row) => row.candidateKey)
    ? await db.$queryRaw<{ roleId: string; candidateKey: string; grade: string | null }[]>(
        originalExaGradesSql(roleIds),
      )
    : [];
  const grades = new Map(gradeRows.map((g) => [`${g.roleId}\u0000${g.candidateKey}`, g.grade]));
  const criteria = new Map<string, Criterion[]>();
  for (const row of rows) {
    let role = facts.get(row.roleId);
    if (!role) {
      role = emptyFacts();
      role.hasSavedCandidates = row.hasSavedCandidates;
      const issue = RecruitingSearchReadIssueSchema.safeParse(row.searchReadIssue).data;
      role.progress = {
        requestId: row.requestId,
        target: row.target,
        shortlistedCount: row.shortlistedCount,
        counted: 0,
        remaining: row.target,
        stopped: row.stopped,
        activeSearchRunId: row.activeSearchRunId,
        ...(row.activeSearchRunId && !row.stopped && !row.searchDelivery && issue
          ? { searchReadIssue: issue }
          : {}),
        ...(row.activeSearchRunId &&
        !row.stopped &&
        !row.searchDelivery &&
        (row.sourceUpdates || row.searchSteps || row.sourceStarted)
          ? {
              sourceProgress: {
                sources: row.sourceUpdates ?? 0,
                ...(row.searchSteps ? { steps: row.searchSteps } : {}),
                started: Boolean(row.sourceStarted),
              },
            }
          : {}),
        ...(row.searchDelivery && !row.stopped ? { searchDelivery: row.searchDelivery } : {}),
        ...(row.resultsSaved ? { verifiedAwaitingPresentation: 0 } : {}),
        ...(row.providerRefusal
          ? { limit: "provider", providerRefusal: row.providerRefusal }
          : {}),
        ...(row.unconfirmedSearch ? { unconfirmedSearch: true } : {}),
      };
      role.hasRound = row.hasRound;
      role.sampleShown = row.sampleShown;
      role.awaitingCalibration = row.awaitingCalibration && !row.calibrated;
      if (role.awaitingCalibration) role.progress.awaitingFirstTenReview = true;
      role.replacementCalibration = row.replacementCalibration && !row.calibrated;
      role.needsNewCalibrationSample = row.hasRound && !row.calibrated && !role.awaitingCalibration;
      role.calibrated = row.calibrated;
      role.searching = row.searchSlotHeld || row.sourcingRun;
      role.sourcingRun = row.sourcingRun;
      facts.set(row.roleId, role);
      criteria.set(row.roleId, savedHardCriteria(row.criteria));
      role.countedOnlyOnceConfirmed = criteria
        .get(row.roleId)!
        .flatMap((criterion) => (criterion.confirmationRequired ? [criterion.statement] : []));
    }
    if (!row.candidateKey) continue;
    if (row.priorOwner) {
      role.usedByAnotherRequest.add(row.candidateKey);
      continue;
    }
    const evidence = replayed.has(row.exaEvidence)
      ? replayed.get(row.exaEvidence)
      : row.exaEvidence;
    const hardCriteria = criteria.get(row.roleId)!;
    const qualification = currentCandidateQualification(
      row.consideration,
      actor,
      record(row.verdict)?.fit,
      evidence,
      hardCriteria,
      grades.get(`${row.roleId}\u0000${row.candidateKey}`),
    );
    role.candidates.set(row.candidateKey, qualification);
    role.shownInList.set(row.candidateKey, row.firstRound);
    if (row.inRequest) role.inRequest.add(row.candidateKey);
    role.grades.set(row.candidateKey, grades.get(`${row.roleId}\u0000${row.candidateKey}`) ?? null);
    // A person can count on their first grade with a current hard requirement still unconfirmed
    // (P5); every reader of this list (re-check notices, request_state) gets that fact too.
    // A requirement whose language check is still running is reported apart from one the
    // evidence left unconfirmed (round DE 12-13: "24 lack 中英流利" read 8 s before 14 checks landed).
    if (qualification.state !== "ineligible") {
      const running = new Set(
        hardCriteria.filter((c) => row.pendingLanguageCriteria?.includes(c.id)).map((c) => c.statement),
      );
      const open = unconfirmedRequirements(evidence, hardCriteria);
      role.openRequirements.set(row.candidateKey, open.filter((statement) => !running.has(statement)));
      const checking = open.filter((statement) => running.has(statement));
      if (checking.length) role.beingChecked.set(row.candidateKey, checking);
    }
    if (
      qualification.state === "pending" &&
      row.pendingLanguageCriteria?.length &&
      (!row.firstShownAt || row.inRequest) &&
      awaitsOnlyLanguageChecks(evidence, hardCriteria, new Set(row.pendingLanguageCriteria))
    )
      role.awaitingLanguageChecks++;
    if (!row.firstShownAt && qualification.state !== "ineligible") role.availableForCalibration++;
    if (!row.firstShownAt && qualification.state === "verified") role.readyToShow++;
    if (!row.firstShownAt && !row.awaitingPresentation && qualification.state === "verified")
      role.unclaimed.push(row.candidateKey);
    if (row.awaitingPresentation && qualification.state === "verified") {
      role.qualifiedAwaiting.add(row.candidateKey);
    }
  }
  for (const role of facts.values()) {
    const { progress, calibrated } = role;
    const { counted } = requestPeople(role);
    progress.counted = counted.filter((key) => !role.qualifiedAwaiting.has(key)).length;
    if (role.qualifiedAwaiting.size) progress.verifiedAwaitingPresentation = counted.length - progress.counted;
    if (progress.target !== null)
      progress.remaining = Math.max(0, progress.target - verifiedRequestCount(progress));
    if (
      calibrated &&
      !progress.activeSearchRunId &&
      (progress.remaining === 0 || progress.verifiedAwaitingPresentation === 0)
    ) {
      // After calibration, verified Results fulfill sourcing independently of a chat list.
      delete progress.searchDelivery;
    }
  }
  const budgets = await readRecruitingSearchBudgets(db, actor, roleIds);
  for (const [roleId, budget] of budgets) {
    const role = facts.get(roleId);
    if (!role || role.progress.requestId !== budget.requestId) continue;
    const progress = role.progress;
    const { requestId: _request, ...visible } = budget;
    progress.searchBudget = visible;
    if (
      progress.remaining &&
      !role.searching &&
      !(role.calibrated && outstandingDiscoveryPlaces(role) <= 0) &&
      !progress.unconfirmedSearch &&
      !progress.limit &&
      !progress.stopped &&
      budget.approvedTotalUsd !== null &&
      budget.approvedTotalUsd - budget.settledUsd - budget.reservedUsd < MIN_SEARCH_RUN_USD - 1e-8
    )
      progress.limit = "request_budget";
  }
  for (const [roleId, role] of facts) {
    const { progress } = role;
    // What each round of an open request with nothing running added is a fact for the role.
    if (!progress.requestId || !role.calibrated || !progress.remaining || role.searching || progress.stopped || progress.limit)
      continue;
    const { rounds } = await requestRoundYield(
      db,
      { roleId },
      progress.requestId,
      requestPeople(role).counted,
    );
    if (rounds.length) progress.roundsAdded = rounds.slice(-3).map((round) => round.added);
  }
  const open = [...facts.values()].filter(
    ({ progress, needsNewCalibrationSample }) =>
      (progress.remaining || needsNewCalibrationSample) && !progress.stopped && !progress.limit,
  );
  if (open.length && (await accountSpend(db, actor.userId))?.reached)
    for (const { progress } of open) progress.limit = "account";
  return facts;
}

/** Assign free stock only at the human request, or specific candidates at their native receipt.
 * The candidate owner is immutable; its current eligibility can rise or fall independently. */
export async function assignQualifiedRequestPeople(
  tx: Prisma.TransactionClient,
  scope: Scope,
  source: "discovery" | readonly string[] | undefined,
  expected?: string,
) {
  if (Array.isArray(source) && !source.length) return;
  await lockRequestOwners(tx, scope);
  const facts = (await roleRequestFacts(tx, scope, [scope.roleId], source)).get(
    scope.roleId,
  );
  const progress = facts?.progress;
  if (
    !facts ||
    !progress?.requestId ||
    progress.stopped ||
    progress.remaining == null ||
    (expected && expected !== progress.requestId)
  )
    return;
  // People verified beyond the target belong to the open request too and are shown and counted
  // like the rest (user decision 12-09); capping the credit at the target left them "extras"
  // the role kept out of the chat (round T scarce: 13, round S PMs: 19).
  const eligible = new Set(facts.unclaimed);
  const keys =
    source && source !== "discovery"
      ? [...new Set(source)].filter((key) => eligible.has(key))
      : [...eligible].sort();
  const requestId = progress.requestId;
  await persistRequestOwners(
    tx,
    keys.map((candidateKey) => ({ roleId: scope.roleId, requestId, candidateKey })),
  );
}

export async function roleRequestProgress(
  db: ReadDb & Pick<PrismaClient, "user">,
  scope: Scope,
): Promise<RecruitingRequestProgress> {
  const facts = (await roleRequestFacts(db, scope, [scope.roleId])).get(scope.roleId);
  if (!facts) throw new IsolationError();
  return facts.progress;
}

/** The upstream HTTP receipt remains distinct from the recruiter's account spending cap. */
export class RecruitingSearchProviderRefusal extends Error {
  constructor(reason: string, progress?: RecruitingRequestProgress) {
    const counts =
      progress?.remaining != null
        ? ` ${verifiedRequestCount(progress)} / ${progress.target} counted toward the target. ${progress.remaining} still needed.`
        : "";
    super(
      // Facts only (K8). The limit is the search service's on the platform's own account, so the
      // recruiter's spending choices cannot lift it; the operator alert `people_search_refused`
      // reports it (rounds 12-05…12-12: roles asked recruiters to add credits up to 29 times).
      `People search creation refused (HTTP 402): ${reason}.${counts} The limit is on the platform's own search account: the recruiter's spending settings and approvals do not change it, and the operator is alerted. The request stays open.`,
    );
  }
}

/** Paid discovery only covers places that current saved people and their queued checks cannot fill. */
export function outstandingDiscoveryPlaces(facts: RoleRequestFacts) {
  const ready = facts.readyToShow - (facts.progress.verifiedAwaitingPresentation ?? 0);
  return (facts.progress.remaining ?? 0) - ready - facts.awaitingLanguageChecks;
}

/** A local recruiting decision made before any paid provider call is dispatched. */
export class RecruitingDiscoveryDeferred extends Error {}

export async function roleDiscoveryGate(db: ReadDb & Pick<PrismaClient, "user">, scope: Scope) {
  const facts = (await roleRequestFacts(db, scope, [scope.roleId], "discovery")).get(
    scope.roleId,
  );
  if (!facts) throw new IsolationError();
  const { requestId, target, remaining, stopped } = facts.progress;
  const counted = verifiedRequestCount(facts.progress);
  if (requestId === null || target === null || remaining === null)
    throw new RecruitingDiscoveryDeferred(
      "No recruiter request is saved for this role: a dispatch for a new request carries it as searchTarget.",
    );
  if (stopped)
    throw new RecruitingDiscoveryDeferred(
      `This search was stopped by the recruiter (${counted} / ${target} counted toward the target).`,
    );
  // A search the agent starts goes ahead whatever the count says (no-blocks audit 12-20: a met
  // target, saved people not yet shown or pending language checks used to refuse it); what
  // Results already holds comes back as facts beside it.
  if (facts.progress.providerRefusal)
    throw new RecruitingSearchProviderRefusal(facts.progress.providerRefusal, facts.progress);
  // The account's monthly cap holds whatever the count says: a search may now start after the
  // target is met (no-blocks audit 12-20), when roleRequestFacts no longer marks the request.
  // allowed-gate: spend-cap
  if (
    facts.progress.limit === "account" ||
    (await accountSpend(db, scope.userId))?.reached
  )
    throw new RecruitingDiscoveryDeferred(
      `The account spending limit has been reached (${counted} / ${target} counted toward the target).`,
    );
  if (facts.progress.limit === "request_budget")
    throw new RecruitingDiscoveryDeferred(
      "The cumulative USD authorization for this search request is exhausted. Deliver available results and clarify any additional spend with the recruiter before another paid search.",
    );
  // allowed-gate: spend-cap — a paid start the provider never confirmed may already be charging.
  if (facts.progress.unconfirmedSearch)
    throw new RecruitingDiscoveryDeferred(
      "The previous paid search's start was never confirmed by the search service, so it may already be running and charging. Its receipt is checked automatically; a new search can start once that check settles it.",
    );
  // A search started before the hard requirements changed no longer serves the request: the
  // search for the new requirements starts now and takes the slot, while the earlier one runs to
  // its end and its people are saved and re-checked (recruiter 12-10: no waiting on a change;
  // cancelling would return none of its people and still be charged).
  // A search already running never blocks another: the agent may run several at once (Exa's
  // guide suggests parallel narrower runs for larger lists; maintainer 12-20: no fixed limits).
  // The request's slot names its lead search (progress preview); others run beside it.
  const supersedes = facts.searching ? await supersededSearch(db, scope, requestId) : undefined;
  const sampleOpen = facts.replacementCalibration
    ? RECRUITING_CALIBRATION_ROUND_SIZE
    : RECRUITING_CALIBRATION_ROUND_SIZE - facts.sampleShown;
  const otherSaved = facts.readyToShow - (facts.progress.verifiedAwaitingPresentation ?? 0);
  const calibrationPlaces = sampleOpen - facts.availableForCalibration;
  // Filling the first ten, a search asks only for the places left in them. Once they are shown, a
  // search the agent starts before their review is its decision (user 12-19 18:14: the first-ten
  // review is a default the agent may use, never a precondition) and asks for the outstanding places.
  const places =
    facts.calibrated || facts.awaitingCalibration
      ? outstandingDiscoveryPlaces(facts)
      : Math.min(facts.replacementCalibration ? calibrationPlaces : remaining, calibrationPlaces);
  // With no open place by the count, the search still runs, for a first round's size unless the
  // call asks for another number (requestedPeople).
  const maxPeople = places > 0 ? places : RECRUITING_CALIBRATION_ROUND_SIZE;
  const savedFacts = {
    savedNotYetShown: Math.max(0, otherSaved),
    awaitingLanguageChecks: facts.awaitingLanguageChecks,
  };
  return { requestId, target, counted, remaining, stopped, maxPeople, savedFacts, ...(supersedes ? { supersedes } : {}) };
}

/** The in-flight search's slot key when it was started for older hard requirements. */
export async function supersededSearch(db: ReadDb, scope: Scope, requestId: string) {
  const [active] = await db.$queryRaw<{ key: string; revision: number | null }[]>(Prisma.sql`
    SELECT q."activeSearchKey" AS key,
      COALESCE(e.result#>>'{recruitingSearchBinding,requirementsRevision}',
        e.result#>>'{pendingRecruitingSearch,binding,requirementsRevision}')::int AS revision
    FROM recruiting_search_requests q
    LEFT JOIN external_effects e ON e."idempotencyKey"=q."activeSearchKey"
    WHERE q."roleId"=${scope.roleId} AND q."sourceMessageId"=${requestId} AND q."activeSearchKey" IS NOT NULL`);
  if (!active || active.revision === null) return undefined;
  const { revision } = await roleSearchRequirementsSnapshot(db, scope);
  return active.revision < revision ? active.key : undefined;
}

/** First-ten review is optional. Only an explicit replacement can reopen a met target. */
export function requestNeedsSourcing(
  request: Pick<RecruitingRequestProgress, "remaining" | "stopped" | "limit"> & { searching: boolean },
  replacementCalibration = false,
) {
  return !request.stopped && !request.searching && !request.limit &&
    ((request.remaining ?? 0) > 0 || replacementCalibration);
}

/** Assign qualifying people before deciding whether to wake the role or continue its turn. */
export async function openRequestFacts(
  tx: Prisma.TransactionClient,
  key: Scope,
  expectedRequestId?: string,
  resumeUnsubmitted = false,
  minimumShortage = 1,
  atStop = false,
) {
  await assignQualifiedRequestPeople(tx, key, "discovery", expectedRequestId);
  const facts = (await roleRequestFacts(tx, key, [key.roleId], "discovery")).get(
    key.roleId,
  );
  if (
    !facts ||
    // Before a first list, the opening turn or an explicit resume owns the request.
    (!facts.hasRound && !facts.calibrated && !resumeUnsubmitted && !atStop) ||
    !requestNeedsSourcing({ ...facts.progress, searching: requestSearchRunning(facts) }, facts.replacementCalibration) ||
    ((facts.calibrated || facts.awaitingCalibration) && outstandingDiscoveryPlaces(facts) < minimumShortage)
  )
    return null;
  const { requestId } = facts.progress;
  if (!requestId || (expectedRequestId && expectedRequestId !== requestId)) return null;
  const directions = await pendingRoundDirections(tx, key);
  return {
    requestId,
    text:
      (facts.replacementCalibration
        ? `The recruiter rejected the current calibration profile on request ${requestId} and requested a replacement sample of ten different people. Their round feedback is recorded.`
        : facts.needsNewCalibrationSample
          ? `On request ${requestId}, ${facts.sampleShown} of the first ${RECRUITING_CALIBRATION_ROUND_SIZE} people have been shown to the recruiter.`
          : `The recruiter authorized sourcing on request ${requestId} and it is not complete. Optional feedback is open.`) +
      (directions.length
        ? "\nPending recruiter guidance for the next discovery, oldest first: " +
          JSON.stringify(directions.map(({ quote, summary }) => ({ quote, summary })))
        : ""),
  };
}

/** In the same transaction as a partial publication or human calibration acceptance, place a
 * follow-up on the role's existing session. Its outbox is driven even if every browser closes. */
export async function continueRoleDiscovery(
  tx: Prisma.TransactionClient,
  key: Scope & { threadId: string; botId: string },
  cause: string,
  expectedRequestId?: string,
  resumeUnsubmitted = false,
  minimumShortage = 1,
) {
  const open = await openRequestFacts(tx, key, expectedRequestId, resumeUnsubmitted, minimumShortage);
  if (!open) return null;
  const { spaceId, userId, threadId, botId } = key;
  const notice = await submitConversationWakeOnce(
    tx,
    { spaceId, userId, threadId, botId },
    {
      kind: "followUp",
      trigger: "recruiting_research",
      payload: {
        internal: true,
        recruitingRequestId: open.requestId,
        wakeKey: `recruiting-request:${key.roleId}:${open.requestId}:${cause}`,
        text: open.text,
      },
    },
  );
  return notice?.sessionId ?? null;
}

/** A recruiter edit can reopen an authorized request that had already been filled. Keep
 * working in the role's original calibration owner's session, including for an edit in the UI. */
export async function continueChangedRoleDiscovery(
  tx: Prisma.TransactionClient,
  scope: Scope,
  cause: string,
  change?: { requestId: string; minimumShortage: number },
) {
  await assignQualifiedRequestPeople(tx, scope, undefined, change?.requestId);
  const [owner] = await tx.$queryRaw<{ threadId: string; botId: string }[]>`
    SELECT r."sourceThreadId" AS "threadId", c."ownerBotId" AS "botId" FROM recruiting_roles r
    JOIN recruiting_calibration_rounds c ON c."roleId"=r.id
    WHERE r.id=${scope.roleId} AND r."spaceId"=${scope.spaceId} AND r."userId"=${scope.userId}
      AND r."archivedAt" IS NULL AND c."ownerBotId" IS NOT NULL
      AND EXISTS(SELECT 1 FROM recruiting_search_requests q WHERE q."roleId"=r.id)
    ORDER BY c.round DESC LIMIT 1`;
  if (owner?.botId)
    await continueRoleDiscovery(
      tx,
      { ...scope, ...owner },
      cause,
      change?.requestId,
      false,
      change?.minimumShortage,
    );
}

/** Stop every discovery on this request, including parallel starts before their countdowns exist. */
export async function stopRoleDiscovery(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: Owner & { threadId: string },
  providerRunId?: string,
) {
  const stopped = await tx.$queryRaw<
    { activeSearchKey: string | null; creationKey: string | null; runId: string | null; botId: string | null; savedPeople: number }[]
  >`WITH stopped AS (
    UPDATE recruiting_search_requests current_request SET "stoppedAt"=CURRENT_TIMESTAMP
    WHERE ("roleId","sourceMessageId") = (SELECT q."roleId",q."sourceMessageId" FROM recruiting_search_requests q
      JOIN recruiting_roles r ON r.id=q."roleId" JOIN threads t ON t."activeRecruitingRoleId"=r.id
      WHERE t.id=${scope.threadId} AND t."spaceId"=${scope.spaceId} AND t."userId"=${scope.userId}
        AND r."sourceThreadId"=t.id AND r."spaceId"=t."spaceId" AND r."userId"=t."userId"
      ORDER BY q."sourceSeq" DESC LIMIT 1) AND "stoppedAt" IS NULL
    ${
      providerRunId === undefined
        ? Prisma.empty
        : Prisma.sql`AND EXISTS (
      SELECT 1 FROM external_effects e JOIN runs n ON n.id=e."runId" AND n."spaceId"=e."spaceId"
      WHERE e."spaceId"=${scope.spaceId} AND n."threadId"=${scope.threadId} AND n."userId"=${scope.userId}
        AND e.status='completed' AND e.result#>>'{recruitingSearchBinding,creationKey}'=e."idempotencyKey"
        AND NOT e.result ? 'recruitingCollectionEffectId'
        AND COALESCE(e.result#>'{recruitingSearchBinding,candidateKeys}', '[]'::jsonb)='[]'::jsonb
        AND e.result#>>'{recruitingSearchBinding,runId}'=${providerRunId}
        AND e.result#>>'{recruitingSearchBinding,roleId}'=current_request."roleId"
        AND e.result#>>'{recruitingSearchBinding,requestId}'=current_request."sourceMessageId"
    )`
    } RETURNING "roleId","sourceMessageId","activeSearchKey")
    SELECT q."activeSearchKey", bound."creationKey", bound."runId", bound."botId",
      (SELECT count(*)::int FROM recruiting_candidates c WHERE c."roleId"=q."roleId") AS "savedPeople"
    FROM stopped q LEFT JOIN LATERAL (
    SELECT e."idempotencyKey" AS "creationKey", CASE WHEN e.status='completed' THEN b->>'runId' END AS "runId", n."botId"
    FROM external_effects e JOIN runs n ON n.id=e."runId" AND n."spaceId"=e."spaceId"
    CROSS JOIN LATERAL (SELECT CASE WHEN e.status='completed' THEN e.result->'recruitingSearchBinding'
      WHEN e.status IN ('executing','uncertain') THEN e.result#>'{pendingRecruitingSearch,binding}' END AS b) binding
    WHERE e."spaceId"=${scope.spaceId} AND n."threadId"=${scope.threadId} AND n."userId"=${scope.userId}
      AND e."recruitingExaSource" AND NOT e.result ? 'recruitingCollectionEffectId'
      AND b->>'creationKey'=e."idempotencyKey" AND b->>'roleId'=q."roleId"
      AND b->>'requestId'=q."sourceMessageId" AND b->'candidateKeys'='[]'::jsonb
      AND (e.status<>'completed' OR starts_with(b->>'runId', 'agent_run_'))) bound ON true`;
  return {
    bindings: stopped.flatMap((row) =>
      row.runId && row.botId && row.creationKey
        ? [{ providerRunId: row.runId, botId: row.botId, creationKey: row.creationKey }]
        : [],
    ),
    stopped: stopped.length > 0,
    savedPeople: stopped[0]?.savedPeople,
    awaitingReceipt: stopped.some((row) => (row.creationKey || row.activeSearchKey) && !row.runId),
    searches: stopped.flatMap((row) => (row.runId ? [row.runId] : [])),
  };
}

/** Caller owns the locked role and verified the human message in its conversation. */
export async function setRoleSearchTarget(
  tx: Prisma.TransactionClient,
  scope: Scope,
  source: { id: string; clientNonce: string | null; seq: number; createdAt: Date },
  input: { asked: number; total?: boolean } | { resume: true },
) {
  await lockRequestOwners(tx, scope);
  const key = originalRecruiterMessageId(source.clientNonce) ?? source.id;
  const [latest, previous] = await tx.recruitingSearchRequest.findMany({
    where: { roleId: scope.roleId },
    orderBy: { sourceSeq: "desc" },
    take: 2,
  });
  if ("resume" in input) {
    if (!latest) throw new Error("This role has no saved search request.");
    // The search service's refusal is not the recruiter's decision: the agent may retry it at any
    // time (no-blocks audit 12-20).
    if (latest.providerRefusedThroughSeq != null) {
      await tx.recruitingSearchRequest.update({
        where: {
          roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: latest.sourceMessageId },
        },
        data: { providerRefusal: null, providerRefusedThroughSeq: null },
      });
    }
    if (latest.stoppedAt) {
      if (source.createdAt <= latest.stoppedAt)
        throw new Error("Resuming a stopped request requires a new recruiter instruction.");
      await tx.recruitingSearchRequest.update({
        where: {
          roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: latest.sourceMessageId },
        },
        data: { stoppedAt: null },
      });
      // Resume observation of every uncollected discovery. Each terminal receipt
      // releases the original reservation even when the earlier external cancel was uncertain.
      await tx.$executeRaw`UPDATE external_effects estimate SET status='running'
          FROM external_effects creation JOIN runs owner ON owner.id=creation."runId"
          JOIN threads t ON t.id=owner."threadId"
          WHERE creation.status='completed' AND (creation."idempotencyKey"=${latest.activeSearchKey}
              OR (creation."recruitingExaSource" AND creation.result#>'{recruitingSearchBinding,candidateKeys}'='[]'::jsonb))
            AND starts_with(creation.result#>>'{recruitingSearchBinding,runId}', 'agent_run_')
            AND creation."spaceId"=${scope.spaceId} AND owner."spaceId"=${scope.spaceId}
            AND owner."userId"=${scope.userId} AND t."activeRecruitingRoleId"=${scope.roleId}
            AND creation.result#>>'{recruitingSearchBinding,creationKey}'=creation."idempotencyKey"
            AND creation.result#>>'{recruitingSearchBinding,roleId}'=${scope.roleId}
            AND creation.result#>>'{recruitingSearchBinding,requestId}'=${latest.sourceMessageId}
            AND NOT creation.result ? 'recruitingCollectionEffectId'
            AND estimate."spaceId"=creation."spaceId" AND estimate.kind='work_estimate'
            AND estimate.status='cancelled' AND estimate."idempotencyKey"=
              concat('work_estimate:', creation.result#>>'{recruitingSearchBinding,runId}')
            AND EXISTS (SELECT 1 FROM runs observer WHERE observer.id=estimate."runId"
              AND observer."threadId"=owner."threadId" AND observer."userId"=owner."userId")`;
    }
  } else if (latest?.sourceMessageId === key) {
    // An additional request already includes the people counted when the message
    // arrived. Replaying its increment must not replace that saved total. The initial
    // brief has no prior count and an explicit total always sets the full target.
    if ((input.total || !previous) && latest.target !== input.asked) {
      await tx.recruitingSearchRequest.update({
        where: { roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: key } },
        data: { target: input.asked },
      });
    }
  } else {
    if (latest && latest.sourceSeq >= source.seq)
      throw new Error(
        `This message is older than the role's current request (message ${latest.sourceMessageId}); cite that request or a newer recruiter message as the source.`,
      );
    // Every request is a role total, so the request, the role page, the chat and Results report one
    // number: "get me to 25" is 25, and "N more" is everyone the role counts now plus N (prod walk
    // 12-13: "get me to 25" after 19 dropped the 19; stage 12-19: "10 more" searches made the page
    // say 14 counted while 40 were found).
    const already = input.total || !latest ? 0 : verifiedRequestCount(await roleRequestProgress(tx, scope));
    await tx.recruitingSearchRequest.create({
      data: {
        roleId: scope.roleId,
        sourceMessageId: key,
        sourceSeq: source.seq,
        target: already + input.asked,
        afterRound: 0,
      },
    });
    await tx.recruitingCandidate.updateMany({
      where: { roleId: scope.roleId, creditedRequestId: { not: null } },
      data: { creditedRequestId: key },
    });
  }
  await assignQualifiedRequestPeople(tx, scope, "discovery");
  return roleRequestProgress(tx, scope);
}

/**
 * Opening a role from the recruiter's request records that request's find-N target, as the role's
 * own search would: the recruiter's copied message is its source and `asked` is how many they asked
 * for (ten, the first round, when they named no number). A role that already has a request keeps
 * it. Since 2026-11-15 a new role searches first; with the request recorded, the role's Stop hook
 * (openRequestAtStop) keeps its turn going until the first ten are shown, whatever words opened it
 * (12-16: "open it and save the requirements" opened roles that saved and never searched).
 */
export async function recordOpeningRequest(
  prisma: PrismaClient,
  scope: Scope & { threadId: string },
  clientNonce: string,
  asked: number,
  /** The recruiter's words saying not to search yet; a request is recorded unless their message has them. */
  notYetQuote?: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockRequestOwners(tx, scope);
    if (await tx.recruitingSearchRequest.findFirst({ where: { roleId: scope.roleId }, select: { roleId: true } }))
      return null;
    const message = await tx.message.findUnique({
      where: { threadId_clientNonce: { threadId: scope.threadId, clientNonce } },
      select: { id: true, clientNonce: true, seq: true, createdAt: true, role: true, botId: true, blocks: true },
    });
    if (!message || message.role !== "user" || message.botId) return null;
    // 12-16 stage: Kruit read "open this role and save the requirements" as "not yet" (3/3). Only
    // the recruiter's own words, quoted from this message, hold the search back.
    if (notYetQuote && quotesText(message.blocks, notYetQuote.trim())) return null;
    return setRoleSearchTarget(tx, scope, message, { asked });
  });
}

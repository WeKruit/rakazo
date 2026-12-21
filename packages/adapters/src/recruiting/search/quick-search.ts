import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  BackgroundJobPayloads,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { ExaAssessmentEvidence, RunTrigger } from "@rakazo/contracts";
import { ExaRunBinding } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { roleRequestFacts, rolePreferredCriteria, roleSearchRequirementsSnapshot } from "@rakazo/domain/search"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import {
  completedSearchFacts,
  recruiterRequestText,
  recruitingCompletionMessage,
} from "../../recruiting-agent-run-wait.js";
import { isPeopleSearchEndpoint, linkedinPersonKey } from "../candidates/profiles.js";
import type { CriterionVerdict, TextJudge } from "../judge/judge.js";
import { startPoolPeople } from "./account-pool.js";
import { roleExclusionSource } from "./source-exclusions.js";
import { saveReturnedPeopleReceipt } from "./terminal-collection.js";

/*
 * The quick people search beside the deep search (recruiter's spec, 2026-12-08): when a discovery
 * starts, the search provider's people index answers in about a second with each person's full
 * profile (https://exa.ai/docs/reference/search, category "people"), so the people reach Results
 * at once with their profile fields. The judge (Jev) reads each full profile against the role's
 * hard requirements and picks the profile passage for each (recruiter's choice, 2026-12-08: Jev's
 * level and its passage, no written reason). The rows save through the one people-search save, so
 * the count, exclusions and Results are the ones the deep search uses (P5, P7); language
 * requirements wait for the deployment's language check, as the deep search's do.
 */

const SEARCH = "https://api.exa.ai/search";
const TIMEOUT_MS = 15_000;
/** The most people one quick search returns before exclusions; the per-run paid-test cap. */
const QUICK_PEOPLE_MAX = 25;
/** The provider accepts an objective of at most 4,096 characters. */
const OBJECTIVE_MAX = 4_096;
/**
 * The most new people one quick search pays for (recruiter 2026-12-14: the quick search shows the
 * first three or four so the start feels fast; most people, the first ten included, come from the
 * deep search for quality). People already found for this account's other roles who really fit are
 * reused up to the full number wanted (recruiter 2026-12-13, 2026-12-14).
 */
const QUICK_FRESH_MAX = 4;
export const QUICK_SEARCH_TOOL = "web_search_advanced_exa";
const WAKE_PREFIX = "recruiting-quick-search:";
/** How much of a chosen passage the reason quotes per requirement. */
const REASON_PASSAGE_MAX = 160;

type Finding = ExaAssessmentEvidence["hardCriteria"][number];
export type QuickGrade = { tier: "Strong" | "Promising" | "Partial" | "Uncertain"; score: number };
/** The order of the grade words, best last, for ranking people of one round together. */
const TIER_RANK: Record<QuickGrade["tier"], number> = { Uncertain: 0, Partial: 1, Promising: 2, Strong: 3 };
type Row = Record<string, unknown>;
const record = (v: unknown): Row | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

/** The quick search's own receipt key beside the deep search it runs with. */
export const quickCreationKey = (deep: string) => `${deep}:quick`;

/**
 * One finding per hard requirement from the judge's verdict on the full profile. A requirement
 * counts as confirmed when the judge rates it strong, or partial (inferred) unless the recruiter
 * asked for confirmation, and points at the passage it rests on;
 * a language requirement stays open for the language check, which reads the same profile.
 */
export function quickFindings(
  hardCriteria: ExaRunBinding["hardCriteria"],
  verdicts: ReadonlyMap<string, CriterionVerdict> | undefined,
  profileUrl: string,
): Finding[] {
  const sources = [{ url: profileUrl, scope: "person" as const }];
  return hardCriteria.map(({ id, statement, verificationMethod, confirmationRequired }) => {
    const base = { id, statement, sourceUrls: [profileUrl], sources };
    if (verificationMethod === "spoken_language")
      return { ...base, verificationMethod, status: "insufficient", evidence: "" };
    const verdict = verdicts?.get(id);
    const evidence = verdict?.evidence?.trim() ?? "";
    // The judge read the person's profile: that is how this finding was verified.
    return {
      ...base,
      verificationMethod: verificationMethod ?? "profile",
      ...(verdict ? { judgeLevel: verdict.level } : { verificationIssue: "read_failed" as const }),
      evidence,
      status:
        // A partial level is the judge's indirect hint: the maintainer counts a reasonable
        // inference as met (12-19 "可以infer"), except where the recruiter asked for confirmation.
        evidence &&
        (verdict?.level === "strong" || (verdict?.level === "partial" && !confirmationRequired))
          ? "confirmed"
          : evidence && verdict?.level === "opposite"
            ? "contradicted"
            : "insufficient",
    };
  });
}

/**
 * The grade's reason, from the judge's findings: each requirement with the passage it chose, or
 * how it read the profile where it chose none. It is saved where the deep search's own reason
 * (`fit_reasons`) is saved, so Results, the chat list and the agent read one reason field
 * (round V 12-10: every person the quick search graded had an empty reason).
 */
export function quickReason(findings: readonly Finding[]): string | undefined {
  const parts = findings.flatMap((f) => {
    if (f.verificationMethod === "spoken_language") return [];
    const passage = f.evidence?.replace(/\s+/g, " ").trim();
    const quoted = passage
      ? `“${passage.length > REASON_PASSAGE_MAX ? `${passage.slice(0, REASON_PASSAGE_MAX).trimEnd()}…` : passage}”`
      : undefined;
    const read =
      f.status === "confirmed"
        ? quoted
        : f.status === "contradicted"
          ? `not met${quoted ? ` ${quoted}` : ""}`
          : f.judgeLevel === "partial"
            ? `partly shown${quoted ? ` ${quoted}` : ""}`
            : "not shown on the profile";
    return [`${f.statement}: ${read}`];
  });
  return parts.length ? parts.join("; ") : undefined;
}

/**
 * The person's one grade for the role (P2) from the judge's findings on the profile requirements:
 * every one confirmed is Strong, any shown unmet is Partial, else Promising. Language requirements are left to their own check and do not enter the grade.
 */
export function quickGrade(findings: readonly Finding[]): QuickGrade {
  const judged = findings.filter((f) => f.verificationMethod !== "spoken_language");
  // The maintainer allows no Uncertain grade (12-20 "完全不要给uncertain…必须可以infer"): a person
  // with no requirement shown unmet is Promising until every one is confirmed.
  if (!judged.length) return { tier: "Promising", score: 50 };
  const confirmed = judged.filter((f) => f.status === "confirmed").length;
  const score = Math.round((100 * confirmed) / judged.length);
  if (judged.some((f) => f.status === "contradicted")) return { tier: "Partial", score };
  if (confirmed === judged.length) return { tier: "Strong", score };
  return { tier: "Promising", score };
}

/**
 * One people search at the provider's index: its results (with full profile text) and cost. The
 * role's saved brief (requirements, preferences and ideals, in the recruiter's words) goes as the
 * search's objective, the provider's field for the goal a query serves and what should rank first
 * (https://exa.ai/docs/reference/search), so this search follows the same brief as the deep search.
 */
async function searchPeople(
  query: string,
  objective: string,
  numResults: number,
  options: { fetch?: typeof fetch; apiKey?: string },
): Promise<{ results: Row[]; costUsd: number }> {
  const apiKey = options.apiKey ?? process.env.EXA_API_KEY?.trim();
  if (!apiKey) return { results: [], costUsd: 0 };
  const response = await (options.fetch ?? fetch)(SEARCH, {
    method: "POST",
    redirect: "error",
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      ...(objective ? { objective } : {}),
      category: "people",
      numResults,
      // The judge reads the whole profile (P3: never a cut one; prod 12-15: most were cut at 12,000).
      contents: { text: true },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`quick people search failed: HTTP ${response.status}`);
  const body = (await response.json()) as { results?: unknown; costDollars?: { total?: unknown } };
  const total = Number(body.costDollars?.total);
  return {
    results: Array.isArray(body.results) ? (body.results as Row[]) : [],
    costUsd: Number.isFinite(total) && total > 0 ? total : 0,
  };
}

type Deps = {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  jobs?: Pick<JobPublisher, "enqueue">;
  events: Pick<ThreadEvents, "wakeSessions">;
  judge?: { resolve(): Promise<Pick<TextJudge, "criteria"> | undefined> };
  fetch?: typeof fetch;
  apiKey?: string;
};

/** Run the quick search for one started discovery, save its people, and tell the role. */
export async function runQuickPeopleSearch(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_quick_search.run"],
): Promise<void> {
  const log = getLogger();
  const creation = await deps.prisma.externalEffect.findFirst({
    where: { id: payload.creationEffectId, status: "completed", recruitingExaSource: true },
    select: {
      id: true,
      kind: true,
      spaceId: true,
      request: true,
      result: true,
      run: {
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          threadId: true,
          sourceMessageId: true,
        },
      },
    },
  });
  const run = creation?.run;
  const envelope = record(record(creation?.result)?.providerResult ?? creation?.result);
  const binding = ExaRunBinding.safeParse(envelope?.recruitingSearchBinding).data;
  if (
    !creation ||
    !run?.botId ||
    run.spaceId !== creation.spaceId ||
    run.threadId !== payload.threadId ||
    !binding?.requestId ||
    binding.candidateKeys.length
  )
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "not a discovery" });
  const scope = { roleId: binding.roleId, spaceId: run.spaceId, userId: run.userId };
  const before = (await roleRequestFacts(deps.prisma, scope, [scope.roleId])).get(scope.roleId);
  const progress = before?.progress;
  if (!progress || progress.requestId !== binding.requestId || progress.stopped || !progress.remaining)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "request settled" });

  const marker = "__rakazoCatalogTool";
  const direct = boundDirectApprovalDetails(creation.request, marker);
  const args = direct?.args ?? record(catalogApprovalDetails(creation.request, marker)?.args.arguments);
  const query = typeof args?.query === "string" ? args.query.trim().slice(0, 2_000) : "";
  const resourceId = direct?.route.resourceId;
  if (!query || !resourceId)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "no query" });

  const saved = await deps.prisma.recruitingCandidate.findMany({
    where: { roleId: scope.roleId },
    select: { candidateKey: true },
  });
  const history = await roleExclusionSource(deps.prisma, run, scope.roleId);
  const objective = (await roleSearchRequirementsSnapshot(deps.prisma, scope)).searchBrief.slice(
    0,
    OBJECTIVE_MAX,
  );
  const excluded = new Set([...saved.map((row) => row.candidateKey), ...(history?.keys ?? [])]);
  const wanted = Math.min(binding.maxPeople ?? 10, progress.remaining, QUICK_PEOPLE_MAX);
  const startedAt = Date.now();
  // The judge reads every full profile in parallel; a person it could not answer for stays
  // pending (P11) and the deep search or a recheck can still confirm them.
  const judge = await deps.judge?.resolve().catch(() => undefined);
  const questions = binding.hardCriteria
    .filter((criterion) => criterion.verificationMethod !== "spoken_language")
    .map(({ id, statement }) => ({ id, statement }));
  // People already in our pool (found by any account) compete with this round's new people on
  // one ranking: the same judge reads each full profile against this role's requirements, and a
  // found person joins when they rank no lower than the new people this round brings and at least
  // Promising, without contradicting a nice-to-have the recruiter named (recruiter 2026-12-13: reuse
  // people already found; 2026-12-14: only people who really fit, relative to the rest, no fixed
  // share). The rest stay in the pool for a role they fit.
  const criteria = judge?.criteria?.bind(judge);
  const preferred =
    criteria && questions.length ? await rolePreferredCriteria(deps.prisma, scope.roleId) : [];
  const freshWanted = Math.min(QUICK_FRESH_MAX, wanted);
  const [pool, found] = await Promise.all([
    criteria && questions.length
      ? startPoolPeople(
          deps,
          { query, excluded, limit: wanted, judge: { criteria }, questions: [...questions, ...preferred] },
        ).catch((error: unknown) => {
          log.warn("recruiting.quick_search.pool_failed", { ...payload, error: String(error) });
          return { people: [], costUsd: 0 };
        })
      : { people: [], costUsd: 0 },
    searchPeople(query, objective, Math.min(100, freshWanted + excluded.size), deps).catch((error: unknown) => {
      log.warn("recruiting.quick_search.failed", { ...payload, error: String(error) });
      return undefined;
    }),
  ]);
  const people = (found?.results ?? [])
    .flatMap((item) => {
      const key = linkedinPersonKey(item.url);
      return key && !excluded.has(key) && typeof item.text === "string" && item.text.trim()
        ? [{ item, key, url: String(item.url) }]
        : [];
    })
    .filter((person, index, all) => all.findIndex((other) => other.key === person.key) === index)
    .slice(0, freshWanted);
  await recordSearchCost(deps.prisma, run, creation.id, (found?.costUsd ?? 0) + pool.costUsd);
  if (!people.length && !pool.people.length)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "nobody new" });

  // A pause during the search call saves nothing new (round X 12-10: a pause landed while the
  // call ran and 4 people were added after "paused").
  const requestId = binding.requestId;
  const readRequest = () => deps.prisma.recruitingSearchRequest.findFirst({
    where: { roleId: scope.roleId, sourceMessageId: requestId },
    select: { stoppedAt: true },
  });
  if ((await readRequest())?.stoppedAt)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "request stopped" });
  const saveScope = {
    run: { ...run, botId: run.botId },
    roleId: scope.roleId,
    kind: creation.kind,
    resourceId,
    args: { query, ...(objective ? { objective } : {}), category: "people", numResults: wanted },
    binding: { ...binding, creationKey: quickCreationKey(binding.creationKey) },
    idempotencyPrefix: `${WAKE_PREFIX}${creation.id}`,
    preferred,
  };
  const freshAnswers = new Map<string, Answer>();
  const judged = await saveJudgedPeople(deps, saveScope, people, async (person) => {
    const answer =
      judge?.criteria && questions.length
        ? await judge.criteria({ profile: person.item.text }, [...questions, ...preferred]).catch(() => undefined)
        : undefined;
    freshAnswers.set(person.key, answer);
    return answer;
  });
  if (!judged)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "already run" });
  const freshKeys = new Set(people.map((person) => person.key));
  const rankOf = (answer: Answer, url: string) => {
    const { tier, score } = quickGrade(quickFindings(binding.hardCriteria, answer, url));
    return TIER_RANK[tier] * 1_000 + score;
  };
  const bar = Math.min(
    ...people.flatMap((person) =>
      freshAnswers.get(person.key) ? [rankOf(freshAnswers.get(person.key), person.url)] : [],
    ),
    Number.POSITIVE_INFINITY,
  );
  const floor = TIER_RANK.Promising * 1_000;
  // Only ranking needs the pool verdicts. Fresh profiles and their grades can stream meanwhile.
  const offered = await Promise.all(pool.people);
  if (offered.length && (await readRequest())?.stoppedAt)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "request stopped" });
  const reused = offered
    .filter((person) => !freshKeys.has(person.key))
    .map((person) => ({ person, rank: rankOf(person.answer, person.url) }))
    .filter(
      ({ person, rank }) =>
        rank >= floor &&
        (bar === Number.POSITIVE_INFINITY || rank >= bar) &&
        !preferred.some(({ id }) => person.answer?.get(id)?.level === "opposite"),
    )
    .sort((a, b) => b.rank - a.rank)
    .slice(0, Math.max(0, wanted - people.length))
    .map(({ person }) => person);
  const poolAnswers = new Map(reused.map((person) => [person.key, person.answer]));
  const reusedSaved = reused.length
    ? await saveJudgedPeople(
        deps,
        { ...saveScope, idempotencyPrefix: `${saveScope.idempotencyPrefix}:pool` },
        reused.map(({ item, key, url }) => ({ item, key, url })),
        async (person) => poolAnswers.get(person.key),
      )
    : undefined;
  if (pool.people.length)
    log.info("recruiting.quick_search.pool", {
      ...payload,
      offered: pool.people.length,
      confirmed: reused.length,
      paidFor: people.length,
    });
  const rows = [...judged.rows, ...(reusedSaved?.rows ?? [])];
  log.info("recruiting.quick_search.saved", {
    ...payload,
    people: people.length + reused.length,
    judged: judged.judged + (reusedSaved?.judged ?? 0),
    waves: judged.waves,
    ms: Date.now() - startedAt,
  });
  if (!rows.some((row) => !row.alreadyInPool)) return;
  const key = { spaceId: run.spaceId, userId: run.userId, threadId: run.threadId, botId: run.botId };
  const sessionId = await deps.prisma.$transaction(async (tx) => {
    const facts = (await roleRequestFacts(tx, scope, [scope.roleId])).get(scope.roleId);
    if (!facts || facts.progress.requestId !== requestId || facts.progress.stopped) return null;
    const profiles = await tx.recruitingSavedProfile.findMany({
      where: {
        spaceId: run.spaceId,
        ownerUserId: run.userId,
        personKey: { in: rows.map((row) => row.candidateKey) },
      },
      select: { personKey: true },
    });
    const completion = completedSearchFacts(
      rows,
      facts.progress,
      new Set(profiles.map((row) => row.personKey)),
    );
    // Facts only, like the deep search's completion notice: the deep search is still running.
    const text = `A quick people search beside your running people search ${binding.runId} returned. ${recruitingCompletionMessage(
      completion,
      await recruiterRequestText(tx, run.threadId, requestId),
    )}`;
    const submitted = await submitConversationWakeOnce(tx, key, {
      kind: "followUp",
      trigger: "recruiting_research" satisfies RunTrigger,
      payload: {
        text,
        internal: true,
        wakeKey: `${WAKE_PREFIX}${creation.id}`,
        ...{ recruitingSearchCompletion: completion },
        recruitingRequestId: requestId,
      },
    });
    return submitted?.sessionId ?? null;
  });
  if (sessionId) await deps.events.wakeSessions([sessionId]);
}

export type JudgedPerson = { item: Row; key: string; url: string };
type Answer = ReadonlyMap<string, CriterionVerdict> | undefined;

/**
 * Save people whose full profiles are in hand through the one people-search save, then their
 * grades as the judge answers: each person reaches Results at once with their profile fields, and
 * the first graded save is their one grade for the role (P2, P3). The quick search's people and
 * people the recruiter supplied by profile link both come through here. Returns the saved rows,
 * or undefined when this save already ran.
 */
export async function saveJudgedPeople(
  deps: Pick<Deps, "prisma" | "artifacts" | "jobs" | "events">,
  scope: {
    run: { id: string; spaceId: string; userId: string; botId: string; threadId: string; sourceMessageId: string | null };
    roleId: string;
    /** The saved call's kind and the people-search connection it is filed under. */
    kind: string;
    resourceId: string;
    args: Prisma.InputJsonObject;
    binding: ExaRunBinding;
    idempotencyPrefix: string;
    /** The role's nice-to-haves the judge also answered; their findings never enter the grade. */
    preferred?: readonly { id: string; statement: string }[];
  },
  people: readonly JudgedPerson[],
  answer: (person: JudgedPerson) => Promise<Answer>,
): Promise<{ rows: { candidateKey: string; alreadyInPool: boolean }[]; judged: number; waves: number } | undefined> {
  const { run, binding } = scope;
  const context = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    runId: run.id,
    operationId: run.id,
    traceId: run.id,
    signal: new AbortController().signal,
  };
  // A recruiter stop on the run ends a re-check's save (a named binding): grades the judge returns
  // afterwards are not written and the caller tells nobody. A paid quick search or supplied people
  // run detached from the chat and keep their result across a chat-only stop.
  let stopped = false;
  const save = async (key: string, batch: JudgedPerson[], quick?: object, effectId = randomUUID()) => {
    stopped ||= binding.candidateKeys.length > 0 &&
      (await deps.prisma.run.count({ where: { id: run.id, status: "cancelled" } })) > 0;
    if (stopped) return undefined;
    const created = await deps.prisma.externalEffect.createMany({
      data: [
        {
          id: effectId,
          idempotencyKey: key,
          spaceId: run.spaceId,
          runId: run.id,
          kind: scope.kind,
          status: "completed",
          recruitingExaSource: true,
          request: [
            "__rakazoCatalogTool",
            "direct",
            {
              route: { connectorId: "mcp", resourceId: scope.resourceId, toolName: QUICK_SEARCH_TOOL },
              args: scope.args,
            },
          ],
          result: {
            content: [{ type: "text", text: JSON.stringify({ results: batch.map((p) => p.item) }) }],
            ...(quick ? { recruitingQuickSearch: quick } : {}),
          },
        },
      ],
      skipDuplicates: true,
    });
    if (!created.count) return undefined;
    // A re-check's end save names nobody to show.
    if (!batch.length) return [];
    const receipt = await saveReturnedPeopleReceipt(deps, run, scope.roleId, effectId, context);
    return (record(receipt?.output)?.candidateRows ?? []) as {
      candidateKey: string;
      alreadyInPool: boolean;
    }[];
  };
  // The people reach Results at once with their profile fields and no grade; their grade follows
  // as the judge answers for each (recruiter 12-10: people appear one by one, grading streamed).
  const shown = people.map((person) => ({ ...person, item: { ...person.item, highlights: [] } }));
  const firstRows = shown.length ? await save(`${scope.idempotencyPrefix}:rows`, shown) : [];
  if (!firstRows) return undefined;
  const questions = binding.hardCriteria.filter((c) => c.verificationMethod !== "spoken_language");
  const answered: JudgedPerson[] = [];
  const findingsByKey = new Map<string, Finding[]>();
  const preferredByKey = new Map<string, Finding[]>();
  const graded = (person: JudgedPerson, verdicts: Answer) => {
    // An answer with no hard question in it is no reading of the hard requirements: it must not
    // replace a saved grade with "not shown" findings.
    if (questions.length && !questions.some((q) => verdicts?.has(q.id))) return;
    // The row's short evidence line is the passages the judge chose, never the profile's opening
    // (big-ask play 12-08: rows without a passage quoted the profile header as their reason).
    const hardCriteria = quickFindings(binding.hardCriteria, verdicts, person.url);
    const passages = [...new Set(hardCriteria.flatMap((f) => (f.evidence ? [f.evidence] : [])))];
    answered.push({
      ...person,
      item: { ...person.item, highlights: passages, fit_reasons: quickReason(hardCriteria) },
    });
    findingsByKey.set(person.key, hardCriteria);
    if (scope.preferred?.length && verdicts)
      preferredByKey.set(person.key, quickFindings([...scope.preferred], verdicts, person.url));
  };
  let wave = 0;
  let flushing: Promise<void> = Promise.resolve();
  const rows = [...firstRows];
  // Each wave saves every grade that landed while the previous wave was saving.
  const flush = () => {
    flushing = flushing.then(async () => {
      const batch = answered.splice(0);
      if (!batch.length) return;
      const effectKey = `${scope.idempotencyPrefix}:grades:${wave++}`;
      const sourceEffectId = randomUUID();
      const assessments: Record<string, ExaAssessmentEvidence> = {};
      const grades: Record<string, QuickGrade> = {};
      for (const person of batch) {
        const hardCriteria = findingsByKey.get(person.key)!;
        assessments[person.key] = {
          runId: binding.runId,
          creationKey: binding.creationKey,
          createdAt: binding.createdAt,
          requestId: binding.requestId,
          sourceEffectId,
          sourceUrls: [person.url],
          hardCriteria,
          ...(preferredByKey.has(person.key) ? { preferredCriteria: preferredByKey.get(person.key) } : {}),
        };
        grades[person.key] = quickGrade(hardCriteria);
      }
      rows.push(...((await save(effectKey, batch, { binding, assessments, grades }, sourceEffectId)) ?? []));
    });
    return flushing;
  };
  await Promise.all(
    people.map(async (person) => {
      graded(person, await answer(person));
      await flush();
    }),
  );
  await flushing;
  // A re-check that ends with someone the judge did not answer saves that end, with no grade, so
  // they read as finished without a result instead of never started (shownPeopleRecheck).
  if (binding.candidateKeys.length && findingsByKey.size < people.length)
    await save(`${scope.idempotencyPrefix}:grades:end`, [], { binding, assessments: {}, grades: {} });
  return stopped ? undefined : { rows, judged: findingsByKey.size, waves: wave };
}

/** Read the quick search's grade and findings for one saved call, when it is one. */
export function quickSearchResult(result: unknown) {
  const quick = record(record(result)?.recruitingQuickSearch);
  const binding = ExaRunBinding.safeParse(quick?.binding).data;
  if (!quick || !binding) return undefined;
  return {
    binding,
    assessments: new Map(
      Object.entries(record(quick.assessments) ?? {}) as [string, ExaAssessmentEvidence][],
    ),
    grades: new Map(Object.entries(record(quick.grades) ?? {}) as [string, QuickGrade][]),
  };
}

/** The search's cost, once per search, in the usage ledger the account limit reads. */
export async function recordSearchCost(
  prisma: Pick<PrismaClient, "usageRecord">,
  run: { id: string; spaceId: string; userId: string },
  creationId: string,
  costUsd: number,
) {
  if (!(costUsd > 0)) return;
  await prisma.usageRecord
    .createMany({
      data: [
        {
          spaceId: run.spaceId,
          userId: run.userId,
          runId: run.id,
          parentRunId: run.id,
          provider: "people-search",
          model: "search",
          unit: "credits",
          quantity: costUsd,
          costUsd,
          costSource: "provider-reported",
          usageSource: "provider_receipt",
          callId: `credits:people-search:quick:${creationId}`,
          operationKind: "retrieval",
        },
      ],
      skipDuplicates: true,
    })
    .catch((error: unknown) =>
      getLogger().warn("quick people search cost not recorded", { error: String(error) }),
    );
}


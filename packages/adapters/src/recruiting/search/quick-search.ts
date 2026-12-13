import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  BackgroundJobPayloads,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { ExaAssessmentEvidence, RunTrigger } from "@rakazo/contracts";
import { ExaRunBinding } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { readOriginalExaGrades, roleRequestFacts, submitConversationWakeOnce } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  completedSearchFacts,
  recruiterRequestText,
  recruitingCompletionMessage,
} from "../../recruiting-agent-run-wait.js";
import { postPeopleBeyondTarget } from "../candidates/post-beyond-target.js";
import { isPeopleSearchEndpoint, linkedinPersonKey } from "../candidates/profiles.js";
import type { CriterionVerdict, TextJudge } from "../judge/judge.js";
import { accountPoolPeople } from "./account-pool.js";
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
const PROFILE_TEXT_MAX = 12_000;
/** The most people one quick search returns before exclusions; the per-run paid-test cap. */
const QUICK_PEOPLE_MAX = 25;
export const QUICK_SEARCH_TOOL = "web_search_advanced_exa";
const WAKE_PREFIX = "recruiting-quick-search:";
const OPENING_PREFIX = "recruiting-quick-opening:";
/** How much of a chosen passage the reason quotes per requirement. */
const REASON_PASSAGE_MAX = 160;
/**
 * People the opening search saves before the role has saved its requirements: half the first
 * ten, so the role's first deep search still starts for the rest of the sample (roleDiscoveryGate
 * refuses a discovery while unshown saved people already fill the first ten).
 */
const OPENING_PEOPLE = 5;

type Finding = ExaAssessmentEvidence["hardCriteria"][number];
export type QuickGrade = { tier: "Strong" | "Promising" | "Partial" | "Uncertain"; score: number };
type Row = Record<string, unknown>;
const record = (v: unknown): Row | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

/** The quick search's own receipt key beside the deep search it runs with. */
export const quickCreationKey = (deep: string) => `${deep}:quick`;

/**
 * One finding per hard requirement from the judge's verdict on the full profile. A requirement
 * counts as confirmed only when the judge rates it strong and points at the passage that shows it;
 * a language requirement stays open for the language check, which reads the same profile.
 */
export function quickFindings(
  hardCriteria: ExaRunBinding["hardCriteria"],
  verdicts: ReadonlyMap<string, CriterionVerdict> | undefined,
  profileUrl: string,
): Finding[] {
  const sources = [{ url: profileUrl, scope: "person" as const }];
  return hardCriteria.map(({ id, statement, verificationMethod }) => {
    const base = { id, statement, sourceUrls: [profileUrl], sources };
    if (verificationMethod === "spoken_language")
      return { ...base, verificationMethod, status: "insufficient", evidence: "" };
    const verdict = verdicts?.get(id);
    const evidence = verdict?.evidence?.trim() ?? "";
    // The judge read the person's profile: that is how this finding was verified.
    return {
      ...base,
      verificationMethod: verificationMethod ?? "profile",
      ...(verdict ? { judgeLevel: verdict.level } : {}),
      evidence,
      status:
        evidence && verdict?.level === "strong"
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
 * every one confirmed is Strong, any shown unmet is Partial, more than half confirmed is Promising,
 * else Uncertain. Language requirements are left to their own check and do not enter the grade.
 */
export function quickGrade(findings: readonly Finding[]): QuickGrade {
  const judged = findings.filter((f) => f.verificationMethod !== "spoken_language");
  if (!judged.length) return { tier: "Uncertain", score: 50 };
  const confirmed = judged.filter((f) => f.status === "confirmed").length;
  const score = Math.round((100 * confirmed) / judged.length);
  if (judged.some((f) => f.status === "contradicted")) return { tier: "Partial", score };
  if (confirmed === judged.length) return { tier: "Strong", score };
  return { tier: confirmed * 2 > judged.length ? "Promising" : "Uncertain", score };
}

/** One people search at the provider's index: its results (with full profile text) and cost. */
async function searchPeople(
  query: string,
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
      category: "people",
      numResults,
      contents: { text: { maxCharacters: PROFILE_TEXT_MAX } },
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
  const excluded = new Set([...saved.map((row) => row.candidateKey), ...(history?.keys ?? [])]);
  const wanted = Math.min(binding.maxPeople ?? 10, progress.remaining, QUICK_PEOPLE_MAX);
  const startedAt = Date.now();
  // The judge reads every full profile in parallel; a person it could not answer for stays
  // pending (P11) and the deep search or a recheck can still confirm them.
  const judge = await deps.judge?.resolve().catch(() => undefined);
  const questions = binding.hardCriteria
    .filter((criterion) => criterion.verificationMethod !== "spoken_language")
    .map(({ id, statement }) => ({ id, statement }));
  // People this account already found for other roles come first; only those the judge confirms
  // shrink the paid search (recruiter 2026-12-13: people already searched must be reused).
  const criteria = judge?.criteria?.bind(judge);
  const pool =
    criteria && questions.length
      ? await accountPoolPeople(
          deps,
          { spaceId: run.spaceId, userId: run.userId },
          { query, excluded, limit: wanted, judge: { criteria }, questions },
        ).catch((error: unknown) => {
          log.warn("recruiting.quick_search.pool_failed", { ...payload, error: String(error) });
          return { people: [], costUsd: 0 };
        })
      : { people: [], costUsd: 0 };
  // Only people the judge confirms for this role join it: a word match alone is not a fit, and an
  // unconfirmed match stays in the account for a role it does fit.
  const reused = pool.people.filter((person) => {
    const { tier } = quickGrade(quickFindings(binding.hardCriteria, person.answer, person.url));
    return tier === "Strong" || tier === "Promising";
  });
  for (const person of reused) excluded.add(person.key);
  const stillWanted = wanted - reused.length;
  let found: Awaited<ReturnType<typeof searchPeople>> = { results: [], costUsd: 0 };
  if (stillWanted > 0) {
    try {
      found = await searchPeople(query, Math.min(100, stillWanted + excluded.size), deps);
    } catch (error) {
      log.warn("recruiting.quick_search.failed", { ...payload, error: String(error) });
      if (!reused.length) return;
    }
  }
  // People the opening search saved before the requirements existed get their grade here, from
  // the same judge read, as the first grade they receive (P2).
  const opening = await openingPeople(deps.prisma, run.spaceId, scope.roleId);
  const ungraded = opening.length
    ? await readOriginalExaGrades(deps.prisma, scope.roleId, opening.map((person) => person.key))
    : new Map();
  const toGrade = opening.filter((person) => !ungraded.has(person.key));
  const fresh = found.results
    .flatMap((item) => {
      const key = linkedinPersonKey(item.url);
      return key && !excluded.has(key) && typeof item.text === "string" && item.text.trim()
        ? [{ item, key, url: String(item.url) }]
        : [];
    })
    .filter((person, index, all) => all.findIndex((other) => other.key === person.key) === index)
    .slice(0, Math.max(stillWanted, 0));
  fresh.unshift(...reused.map(({ item, key, url }) => ({ item, key, url })));
  const poolAnswers = new Map(reused.map((person) => [person.key, person.answer]));
  const people = [...toGrade, ...fresh];
  await recordSearchCost(deps.prisma, run, creation.id, found.costUsd + pool.costUsd);
  if (pool.people.length)
    log.info("recruiting.quick_search.pool", {
      ...payload,
      offered: pool.people.length,
      confirmed: reused.length,
      paidFor: Math.max(stillWanted, 0),
    });
  if (!people.length)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "nobody new" });

  const owner = { ...run, botId: run.botId };
  const context = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    runId: run.id,
    operationId: run.id,
    traceId: run.id,
    signal: new AbortController().signal,
  };
  type Person = (typeof people)[number];
  const save = async (
    key: string,
    batch: Person[],
    quick?: object,
    effectId = randomUUID(),
  ) => {
    const created = await deps.prisma.externalEffect.createMany({
      data: [
        {
          id: effectId,
          idempotencyKey: key,
          spaceId: run.spaceId,
          runId: run.id,
          kind: creation.kind,
          status: "completed",
          recruitingExaSource: true,
          request: [
            marker,
            "direct",
            {
              route: {
                connectorId: "mcp",
                resourceId,
                toolName: QUICK_SEARCH_TOOL,
              },
              args: { query, category: "people", numResults: wanted },
            },
          ],
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ results: batch.map((p) => p.item) }),
              },
            ],
            ...(quick ? { recruitingQuickSearch: quick } : {}),
          },
        },
      ],
      skipDuplicates: true,
    });
    if (!created.count) return undefined;
    const receipt = await saveReturnedPeopleReceipt(
      deps,
      owner,
      scope.roleId,
      effectId,
      context,
    );
    return (record(receipt?.output)?.candidateRows ?? []) as {
      candidateKey: string;
      alreadyInPool: boolean;
    }[];
  };
  // The new people reach Results at once with their profile fields and no grade; their grade
  // follows as the judge answers for each (recruiter 12-10: people appear one by one, grading
  // streamed). The first graded save is each person's one grade (P2).
  const shown = fresh.map((person) => ({
    ...person,
    item: { ...person.item, highlights: [] },
  }));
  // A pause during the search call saves nothing new (round X 12-10: a pause landed while the
  // call ran and 4 people were added after "paused").
  const request = await deps.prisma.recruitingSearchRequest.findFirst({
    where: { roleId: scope.roleId, sourceMessageId: binding.requestId },
    select: { stoppedAt: true },
  });
  if (request?.stoppedAt)
    return log.info("recruiting.quick_search.skipped", { ...payload, reason: "request stopped" });
  const firstRows = shown.length
    ? await save(`${WAKE_PREFIX}${creation.id}:rows`, shown)
    : [];
  if (!firstRows)
    return log.info("recruiting.quick_search.skipped", {
      ...payload,
      reason: "already run",
    });
  if (shown.length)
    log.info("recruiting.quick_search.rows_saved", {
      ...payload,
      people: shown.length,
      ms: Date.now() - startedAt,
    });

  const quickBinding = {
    ...binding,
    creationKey: quickCreationKey(binding.creationKey),
  };
  const answered: Person[] = [];
  const findingsByKey = new Map<string, Finding[]>();
  const graded = (
    person: Person,
    answer: ReadonlyMap<string, CriterionVerdict> | undefined,
  ) => {
    if (questions.length && !answer) return;
    // The row's short evidence line is the passages the judge chose, never the profile's opening
    // (big-ask play 12-08: rows without a passage quoted the profile header as their reason).
    const hardCriteria = quickFindings(
      binding.hardCriteria,
      answer,
      person.url,
    );
    const passages = [
      ...new Set(hardCriteria.flatMap((f) => (f.evidence ? [f.evidence] : []))),
    ];
    answered.push({
      ...person,
      item: { ...person.item, highlights: passages, fit_reasons: quickReason(hardCriteria) },
    });
    findingsByKey.set(person.key, hardCriteria);
  };
  let wave = 0;
  let flushing: Promise<void> = Promise.resolve();
  const rows = [...firstRows];
  // Each wave saves every grade that landed while the previous wave was saving.
  const flush = () => {
    flushing = flushing.then(async () => {
      const batch = answered.splice(0);
      if (!batch.length) return;
      const effectKey = `${WAKE_PREFIX}${creation.id}:grades:${wave++}`;
      const sourceEffectId = randomUUID();
      const assessments: Record<string, ExaAssessmentEvidence> = {};
      const grades: Record<string, QuickGrade> = {};
      for (const person of batch) {
        const hardCriteria = findingsByKey.get(person.key)!;
        assessments[person.key] = {
          runId: binding.runId,
          creationKey: quickBinding.creationKey,
          createdAt: binding.createdAt,
          requestId: binding.requestId,
          sourceEffectId,
          sourceUrls: [person.url],
          hardCriteria,
        };
        grades[person.key] = quickGrade(hardCriteria);
      }
      rows.push(
        ...((await save(
          effectKey,
          batch,
          { binding: quickBinding, assessments, grades },
          sourceEffectId,
        )) ?? []),
      );
    });
    return flushing;
  };
  await Promise.all(
    people.map(async (person) => {
      const answer = poolAnswers.has(person.key)
        ? poolAnswers.get(person.key)
        : judge?.criteria && questions.length
          ? await judge
              .criteria({ profile: person.item.text }, questions)
              .catch(() => undefined)
          : undefined;
      graded(person, answer);
      await flush();
    }),
  );
  await flushing;
  log.info("recruiting.quick_search.saved", {
    ...payload,
    people: people.length,
    judged: findingsByKey.size,
    waves: wave,
    ms: Date.now() - startedAt,
  });
  if (!toGrade.length && !rows.some((row) => !row.alreadyInPool)) return;
  const key = { spaceId: run.spaceId, userId: run.userId, threadId: run.threadId, botId: run.botId };
  const requestId = binding.requestId;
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
  // People verified after the target is met are posted by the system before the role wakes.
  await postPeopleBeyondTarget({ prisma: deps.prisma }, key);
  if (sessionId) await deps.events.wakeSessions([sessionId]);
}

/** The people the role's opening search returned, with the profile text it saved. */
async function openingPeople(prisma: PrismaClient, spaceId: string, roleId: string) {
  const effect = await prisma.externalEffect.findFirst({
    where: { idempotencyKey: `${OPENING_PREFIX}${roleId}`, spaceId, status: "completed" },
    select: { result: true },
  });
  const content = record(effect?.result)?.content;
  const text = Array.isArray(content) ? record(content[0])?.text : undefined;
  let results: unknown;
  try {
    results = typeof text === "string" ? record(JSON.parse(text))?.results : undefined;
  } catch {
    return [];
  }
  return (Array.isArray(results) ? (results as Row[]) : []).flatMap((item) => {
    const key = linkedinPersonKey(item.url);
    return key && typeof item.text === "string" && item.text.trim()
      ? [{ item: { ...item }, key, url: String(item.url) }]
      : [];
  });
}

/**
 * The first people for a new role, from the recruiter's own words, as soon as Kruit opens it
 * (recruiter's standard 2026-12-10: the first person within about 15 s, then more one by one).
 * The provider's people index answers in one to two seconds with each full profile; the rows are
 * saved at once with their profile fields and no grade. The role's own quick search grades them
 * against the requirements it saves (above), so each keeps one first grade (P2). The query is the
 * recruiter's message as written, with no condition added (P1, P4).
 */
export async function runOpeningPeopleSearch(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_quick_search.opening"],
): Promise<void> {
  const log = getLogger();
  const startedAt = Date.now();
  const role = await deps.prisma.recruitingRole.findFirst({
    where: { id: payload.roleId, sourceThreadId: payload.threadId, archivedAt: null },
    select: { id: true, spaceId: true, userId: true },
  });
  if (!role) return log.info("recruiting.quick_search.skipped", { ...payload, query: undefined, reason: "no role" });
  const servers = await deps.prisma.mcpServer.findMany({
    where: { spaceId: role.spaceId, userId: role.userId, enabled: true },
    select: { id: true, endpoint: true },
  });
  const resourceId = servers.find((server) => server.endpoint && isPeopleSearchEndpoint(server.endpoint))?.id;
  if (!resourceId)
    return log.info("recruiting.quick_search.skipped", { roleId: role.id, reason: "no people search" });
  const query = payload.query.trim().slice(0, 2_000);
  const history = await roleExclusionSource(deps.prisma, role, role.id);
  const excluded = new Set(history?.keys ?? []);
  let found: Awaited<ReturnType<typeof searchPeople>>;
  try {
    found = await searchPeople(query, OPENING_PEOPLE + excluded.size, deps);
  } catch (error) {
    return log.warn("recruiting.quick_search.failed", { roleId: role.id, error: String(error) });
  }
  const people = found.results
    .flatMap((item) => {
      const key = linkedinPersonKey(item.url);
      return key && !excluded.has(key) && typeof item.text === "string" && item.text.trim()
        ? // No evidence line until the judge picks a passage (never the profile's opening).
          [{ ...item, highlights: [] }]
        : [];
    })
    .slice(0, OPENING_PEOPLE);
  // The save belongs to a run of the role's own conversation, as every people-search save does.
  const run = await deps.prisma.run.create({
    data: {
      spaceId: role.spaceId,
      userId: role.userId,
      botId: payload.botId,
      threadId: payload.threadId,
      status: "completed",
      trigger: "recruiting_research" satisfies RunTrigger,
      sourceMessageId: payload.messageId,
      completedAt: new Date(),
    },
    select: { id: true, spaceId: true, userId: true, botId: true, threadId: true, sourceMessageId: true },
  });
  await recordSearchCost(deps.prisma, run, `opening:${role.id}`, found.costUsd);
  if (!people.length)
    return log.info("recruiting.quick_search.skipped", { roleId: role.id, reason: "nobody new" });
  const effectId = randomUUID();
  const created = await deps.prisma.externalEffect.createMany({
    data: [
      {
        id: effectId,
        idempotencyKey: `${OPENING_PREFIX}${role.id}`,
        spaceId: role.spaceId,
        runId: run.id,
        kind: "mcp__people-search__agent_run",
        status: "completed",
        recruitingExaSource: true,
        request: [
          "__rakazoCatalogTool",
          "direct",
          {
            route: { connectorId: "mcp", resourceId, toolName: QUICK_SEARCH_TOOL },
            args: { query, category: "people", numResults: OPENING_PEOPLE },
          },
        ],
        result: { content: [{ type: "text", text: JSON.stringify({ results: people }) }] },
      },
    ],
    skipDuplicates: true,
  });
  if (!created.count)
    return log.info("recruiting.quick_search.skipped", { roleId: role.id, reason: "already run" });
  const context = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    runId: run.id,
    operationId: run.id,
    traceId: run.id,
    signal: new AbortController().signal,
  };
  await saveReturnedPeopleReceipt(deps, run, role.id, effectId, context);
  log.info("recruiting.quick_search.opening_saved", {
    roleId: role.id,
    people: people.length,
    ms: Date.now() - startedAt,
  });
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
async function recordSearchCost(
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


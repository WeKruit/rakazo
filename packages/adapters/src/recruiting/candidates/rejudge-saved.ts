import { createHash } from "node:crypto";
import type { ArtifactStore, BackgroundJobPayloads } from "@rakazo/adapter-kit";
import type { Actor, ExaRunBinding, RecruitingSavedProfile, RunTrigger } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { openRequestFacts, rolePreferredCriteria, roleRequestFacts, roleSearchRequirementsSnapshot, savePreferenceFindings, shownPreferenceChecks, shownPeopleRecheck } from "@rakazo/domain/search"
import { listRunToolResults } from "@rakazo/domain/candidates"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { readActorArtifact } from "../../artifact-read.js";
import { recruiterRequestText, recruitingCompletionMessage } from "../../recruiting-agent-run-wait.js";
import type { TextJudge } from "../judge/judge.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import type { JudgedPerson } from "../search/quick-search.js";
import {
  QUICK_SEARCH_TOOL,
  quickFindings,
  quickSearchCallId,
  recordSearchCost,
  saveJudgedPeople,
} from "../search/quick-search.js";
import { saveReturnedPeopleReceipt } from "../search/terminal-collection.js";
import { readProfileRows } from "./profile-contents.js";
import { linkedinPersonKey, peopleFromSearch } from "./profiles.js";

/*
 * After the role's hard requirements change, the people already shown are re-checked (P3). The
 * recruiter chose (card 2026-12-14) to re-read each person's saved profile first: the judge (Jev)
 * reads the full profile the product already holds against the current hard requirements, through
 * the same save and grade as the quick search and recruiter-supplied people (saveJudgedPeople), so
 * the re-check's grade replaces the earlier one (P2, migration 20261214190000). No search is paid
 * for here; the profile is read whole once (a contents read, about $0.001 a person), since text the
 * search returned before 12-15 was cut. Only a full profile is enough to re-read (P3: never a snippet or
 * a cut profile; stage 53dd7f03: people re-read from their bare saved job list lost a Strong grade
 * the search had sourced elsewhere), so anyone without it is left to the search's own re-check.
 * When the re-check is saved the role gets the same facts the search's re-check delivers.
 */

const profileUrl = (key: string) => `https://www.linkedin.com${key.slice("linkedin:".length)}`;

type Row = Record<string, unknown>;
const record = (v: unknown): Row | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

type Deps = Parameters<typeof saveJudgedPeople>[0] & {
  judge?: { resolve(): Promise<Pick<TextJudge, "criteria"> | undefined> };
  fetch?: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
};

/**
 * The full profile text kept for each of these people on this role: the text the search call
 * returned, else, with the artifact store, the text on the person's own row of the page the role
 * saved them on (read before that save, withPublicProfiles). One read per page; no contents read
 * is paid for. Each row is bound to the role's owner, its page's run and hash, its row index, the
 * person and the search call it came from. A page that cannot be read leaves its people in
 * `unreadable`.
 */
export async function savedProfileTexts(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  roleId: string,
  candidateKeys: readonly string[],
  saved: { artifacts: ArtifactStore; unreadable?: Set<string> },
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  if (!candidateKeys.length) return texts;
  const wanted = new Set(candidateKeys);
  const rows = await prisma.recruitingCandidateOccurrence.findMany({
    where: {
      roleId,
      candidateKey: { in: [...wanted] },
      profileSourceEffectId: { not: null },
      page: { role: { spaceId: actor.spaceId, userId: actor.userId } },
    },
    select: {
      candidateKey: true,
      rowIndex: true,
      profileSourceEffectId: true,
      page: { select: { artifactId: true, artifactHash: true, observedAt: true, effect: { select: { runId: true } } } },
    },
  });
  const sources = await prisma.externalEffect.findMany({
    where: {
      id: { in: [...new Set(rows.flatMap((row) => row.profileSourceEffectId ?? []))] },
      spaceId: actor.spaceId,
      status: "completed",
    },
    select: { id: true, runId: true },
  });
  for (const source of sources) {
    const [call] = await listRunToolResults(prisma, actor as Actor, source.runId, 1, 0, source.id);
    if (!call) continue;
    for (const person of peopleFromSearch(call.result, call.endpoint, call.toolName)) {
      const key = linkedinPersonKey(person.linkedin_url);
      if (key && wanted.has(key) && person._profile_text?.trim() && !texts.has(key))
        texts.set(key, person._profile_text);
    }
  }
  // Newest page first; each page once, for the people still without text.
  const pages = new Map<string, typeof rows>();
  for (const row of rows.sort((a, b) => b.page.observedAt.getTime() - a.page.observedAt.getTime()))
    if (!texts.has(row.candidateKey))
      pages.set(row.page.artifactId, [...(pages.get(row.page.artifactId) ?? []), row]);
  const failed = new Set<string>();
  for (const [artifactId, onPage] of pages) {
    const pending = onPage.filter((row) => !texts.has(row.candidateKey));
    if (!pending.length) continue;
    const { artifactHash, effect } = pending[0]!.page;
    let entries: Map<unknown, Row>;
    try {
      const file = await readActorArtifact({ prisma, artifacts: saved.artifacts }, actor, {
        artifactId,
        authorize: async (row) => row.runId === effect.runId,
      });
      if (file.row.hash !== artifactHash) throw new Error("Candidate page source changed.");
      const receipt = record(JSON.parse(Buffer.from(file.bytes).toString("utf8")));
      if (!Array.isArray(receipt?.rows)) throw new Error("Invalid candidate page.");
      entries = new Map();
      for (const item of receipt.rows) {
        const entry = record(item);
        if (entry) entries.set(entry.rowIndex, entry);
      }
    } catch {
      getLogger().warn("recruiting.rejudge.saved_page_unread", { roleId, artifactId });
      for (const row of pending) failed.add(row.candidateKey);
      continue;
    }
    for (const row of pending) {
      const entry = entries.get(row.rowIndex);
      const person = record(entry?.row);
      if (entry?.sourceEffectId !== row.profileSourceEffectId || linkedinPersonKey(person?.linkedin_url) !== row.candidateKey) {
        failed.add(row.candidateKey);
        continue;
      }
      const text = person?._profile_text;
      if (typeof text === "string" && text.trim()) texts.set(row.candidateKey, text);
    }
  }
  for (const key of failed) if (!texts.has(key)) saved.unreadable?.add(key);
  return texts;
}

/** One person's saved row in the contents shape the quick search saves, with the text read. */
function judgedPerson(
  key: string,
  latest: { name: string | null; title: string | null; company: string | null; location: string | null },
  profile: RecruitingSavedProfile | undefined,
  text: string,
): JudgedPerson {
  const url = profileUrl(key);
  const work = profile?.experience.length
    ? profile.experience.map((job) => ({
        title: job.title,
        company: { name: job.company_name, url: job.company_url, linkedin_url: job.company_linkedin_url },
        location: job.location,
        dates: { from: job.start_date, to: job.is_current ? null : job.end_date },
      }))
    : latest.title || latest.company
      ? [{ title: latest.title, company: { name: latest.company } }]
      : [];
  return {
    key,
    url,
    item: {
      url,
      title: latest.name,
      text,
      entities: [
        {
          properties: {
            name: latest.name,
            location: latest.location,
            workHistory: work,
            educationHistory: (profile?.education ?? []).map((school) => ({
              degree: [school.degree, school.field_of_study].filter(Boolean).join(", ") || null,
              institution: { name: school.school_name, url: school.school_url },
              dates: { from: school.start_date, to: school.end_date },
            })),
          },
        },
      ],
    },
  };
}

// The queue signal covers shutdown. A recruiter stop is persisted on the original run.
async function runCancelled(prisma: PrismaClient, id: string) {
  return !(await prisma.run.findFirst({ where: { id, status: { not: "cancelled" } }, select: { id: true } }));
}

export async function rejudgeSavedPeople(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_recheck.rejudge"],
): Promise<void> {
  const log = getLogger();
  deps.signal?.throwIfAborted();
  const run = await deps.prisma.run.findFirst({
    where: { id: payload.runId, threadId: payload.threadId, botId: payload.botId, thread: { activeRecruitingRoleId: payload.roleId }, status: { not: "cancelled" } },
    select: { id: true, spaceId: true, userId: true, botId: true, threadId: true, sourceMessageId: true },
  });
  if (!run?.botId) return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no run" });
  const scope = { roleId: payload.roleId, spaceId: run.spaceId, userId: run.userId };
  const role = await deps.prisma.recruitingRole.findFirst({
    where: { id: scope.roleId, spaceId: scope.spaceId, userId: scope.userId, archivedAt: null },
    select: { id: true },
  });
  if (!role) return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no role" });
  const { hardCriteria, revision } = await roleSearchRequirementsSnapshot(deps.prisma, scope);
  // Requirements changed again since this was queued: the next turn's re-check covers the newer ones.
  if (revision !== payload.requirementsRevision)
    return log.info("recruiting.rejudge.skipped", { ...payload, reason: "requirements changed" });
  const preferred = await rolePreferredCriteria(deps.prisma, scope.roleId);
  if (payload.preferencesOnly) return rejudgePreferences(deps, payload, run, scope, revision, preferred);
  // One key per re-check request (the tool call that asked for it): a replayed job finds its own
  // saved findings and reads nobody again, while a later request re-reads everyone it names, even
  // people already graded under these requirements (P3: a recruiter-asked re-check re-reads the
  // full profile; prod 12-15: the judge improved and a re-check of the role's people read none).
  const requested = [...payload.candidateKeys].sort().join(",");
  const creationKey = `rejudge:${scope.roleId}:${revision}:${createHash("sha256").update(`${payload.invocationId ?? payload.runId}|${requested}`).digest("hex").slice(0, 24)}`;
  // Waves are persisted in order. Only the last can have been interrupted between
  // recording the grade and filing it in Results. Filing the same source is idempotent.
  const lastWave = await deps.prisma.externalEffect.findFirst({
    where: {
      spaceId: run.spaceId, runId: run.id, status: "completed", recruitingExaSource: true,
      idempotencyKey: { startsWith: `${creationKey}:grades:` },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, idempotencyKey: true },
  });
  if (lastWave && lastWave.idempotencyKey !== `${creationKey}:grades:end`) {
    deps.signal?.throwIfAborted();
    await saveReturnedPeopleReceipt(deps, { ...run, botId: run.botId }, scope.roleId, lastWave.id);
  }
  const done = await deps.prisma.recruitingAssessment.findMany({
    where: {
      roleId: scope.roleId,
      requirementsRevision: revision,
      candidateKey: { in: payload.candidateKeys },
    },
    select: { candidateKey: true, exaEvidence: true },
  });
  // Automatic jobs reuse complete findings for this revision. A named recheck owns its own read.
  const covers = (evidence: unknown) => {
    if (!payload.automatic && record(evidence)?.creationKey !== creationKey) return false;
    const found = record(evidence)?.hardCriteria;
    const ids = Array.isArray(found) ? found.map((f) => record(f)?.id) : [];
    return hardCriteria.every((criterion) => ids.includes(criterion.id));
  };
  const keys = payload.candidateKeys.filter(
    (key) => !done.some((row) => row.candidateKey === key && covers(row.exaEvidence)),
  );
  // A retry after the findings were saved but before the role was told (stage 12-15: the notice's
  // transaction timed out and the retry stopped here) still tells the role, once (wakeKey).
  if (!keys.length) {
    log.info("recruiting.rejudge.skipped", { ...payload, reason: "already re-read" });
    return tellRole(deps, run, scope, creationKey, payload, payload.candidateKeys);
  }
  const server = await deps.prisma.mcpServer.findFirst({
    where: { spaceId: run.spaceId, userId: run.userId, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT },
    orderBy: [{ createdAt: "asc" }],
    select: { id: true, slug: true },
  });
  if (!server)
    return log.warn("recruiting.rejudge.skipped", { ...payload, reason: "no people-search connection" });
  // The role's open request, so a finished re-check continues it as the search's re-check does.
  const requestId =
    (await roleRequestFacts(deps.prisma, scope, [scope.roleId])).get(scope.roleId)?.progress.requestId ?? null;
  const saveScope = (candidateKeys: string[]) => ({
    run: { ...run, botId: run.botId },
    roleId: scope.roleId,
    kind: `${server.slug}__${QUICK_SEARCH_TOOL}`,
    resourceId: server.id,
    args: { recheck: candidateKeys.map(profileUrl) },
    binding: {
      roleId: scope.roleId,
      requestId,
      requirementsRevision: revision,
      hardCriteria,
      // Named people: the save and the grade read this as a re-check of them (P2).
      candidateKeys,
      creationKey,
      createdAt: new Date().toISOString(),
      runId: creationKey,
    } satisfies ExaRunBinding,
    idempotencyPrefix: creationKey,
    preferred,
  });
  // The usage receipt can precede the rows save. Either proves this invocation already
  // read profiles. Settle its remaining checks without repeating a billable read.
  const [rows, paid] = await Promise.all([
    deps.prisma.externalEffect.count({
      where: { spaceId: run.spaceId, runId: run.id, idempotencyKey: `${creationKey}:rows`, status: "completed" },
    }),
    deps.prisma.usageRecord.count({
      where: { userId: run.userId, spaceId: run.spaceId, runId: run.id, callId: quickSearchCallId(creationKey) },
    }),
  ]);
  if (rows || paid) {
    if (!(await saveJudgedPeople(deps, saveScope(keys), [], async () => undefined))) return;
    const graded = new Set(payload.candidateKeys.filter((key) => !keys.includes(key)));
    return tellRole(deps, run, scope, creationKey, payload, payload.candidateKeys, graded);
  }

  // A contents read is billable. It is useful only when we can assess the returned text.
  const questions = hardCriteria
    .filter((criterion) => criterion.verificationMethod !== "spoken_language")
    .map(({ id, statement }) => ({ id, statement }));
  if (!questions.length)
    return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no text criteria" });
  const judge = await deps.judge?.resolve().catch(() => undefined);
  if (!judge?.criteria)
    return log.warn("recruiting.rejudge.skipped", { ...payload, reason: "no judge" });

  // Each person's newest saved row, and their full profile: one contents read per person (text
  // saved before 12-15 was cut at 12,000 characters, P3), else the full text kept for them.
  const texts = new Map<string, string>();
  // Record receipts from completed batches even when a later batch is cancelled.
  let failure: string | undefined;
  const fresh = await readProfileRows(
    keys.map(profileUrl),
    { ...deps, cancelled: () => runCancelled(deps.prisma, run.id) },
    (_, reason) => { failure ??= reason; },
  );
  await recordSearchCost(deps.prisma, run, creationKey, fresh.costUsd);
  deps.signal?.throwIfAborted();
  if (failure) log.warn("recruiting.rejudge.profile_read_failed", { ...payload, error: failure });
  for (const item of fresh.results) {
    const key = linkedinPersonKey(item.url);
    if (key && keys.includes(key) && typeof item.text === "string" && item.text.trim()) texts.set(key, item.text);
  }
  const unread = keys.filter((key) => !texts.has(key));
  if (unread.length)
    for (const [key, text] of await savedProfileTexts(deps.prisma, run, scope.roleId, unread, { artifacts: deps.artifacts }))
      texts.set(key, text);
  deps.signal?.throwIfAborted();
  const occurrences = await deps.prisma.recruitingCandidateOccurrence.findMany({
    where: { roleId: scope.roleId, candidateKey: { in: [...texts.keys()] } },
    select: {
      candidateKey: true,
      name: true,
      title: true,
      company: true,
      location: true,
      profileFacts: true,
      page: { select: { observedAt: true } },
    },
  });
  occurrences.sort((a, b) => b.page.observedAt.getTime() - a.page.observedAt.getTime());
  const people = keys.flatMap((key) => {
    const rows = occurrences.filter((o) => o.candidateKey === key);
    const latest = rows[0];
    if (!latest) return [];
    const profile = rows
      .map((o) => record(o.profileFacts) as RecruitingSavedProfile | undefined)
      .find((facts) => Array.isArray(facts?.experience));
    const name = rows.find((o) => o.name)?.name ?? null;
    const text = texts.get(key);
    return text ? [judgedPerson(key, { ...latest, name }, profile, text)] : [];
  });
  if (!people.length)
    return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no saved profile text" });

  const startedAt = Date.now();
  // The people whose hard requirements the judge answered; the rest keep their saved grade.
  const reread = new Set<string>();
  if (await runCancelled(deps.prisma, run.id)) return;
  deps.signal?.throwIfAborted();
  const saved = await saveJudgedPeople(
    deps,
    saveScope(people.map((person) => person.key)),
    people,
    // A person the judge could not answer for keeps their findings and stays for the next re-check (P11).
    async (person) => {
      deps.signal?.throwIfAborted();
      const answer = await judge.criteria!({ profile: String(person.item.text) }, [...questions, ...preferred], deps.signal)
        .catch(() => undefined);
      deps.signal?.throwIfAborted();
      // Replacing a saved grade needs a complete set of answers for its hard requirements.
      if (!questions.every((q) => answer?.has(q.id))) return;
      reread.add(person.key);
      return answer;
    },
  );
  log.info("recruiting.rejudge.saved", {
    ...payload,
    people: people.length,
    judged: saved?.judged ?? 0,
    ms: Date.now() - startedAt,
  });
  // Stopped, or a replay of a save that already ran. A re-check the judge could not answer for
  // still reports, so the recruiter hears which people kept their saved grade.
  if (!saved) return;
  await tellRole(deps, run, scope, creationKey, payload, payload.candidateKeys, reread);
}

/**
 * A nice-to-have the recruiter added is read for the people already found (user 12-19, card closed
 * 00:28): the judge reads each saved full profile against the role's nice-to-haves only, and the
 * findings join the person's saved assessment. The hard findings and grade stay (P2), so no search
 * is paid for; a person without a saved profile stays unread and is listed as such.
 */
async function rejudgePreferences(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_recheck.rejudge"],
  run: { id: string; spaceId: string; userId: string; threadId: string; botId: string | null },
  scope: { roleId: string; spaceId: string; userId: string },
  revision: number,
  preferred: readonly { id: string; statement: string }[],
): Promise<void> {
  const log = getLogger();
  const creationKey = `rejudge-preferences:${scope.roleId}:${revision}:${createHash("sha256").update(`${payload.invocationId ?? payload.runId}|${[...payload.candidateKeys].sort().join(",")}|${JSON.stringify(preferred)}`).digest("hex").slice(0, 24)}`;
  let keys = payload.candidateKeys;
  if (payload.automatic) {
    const missing = new Set((await shownPreferenceChecks(deps.prisma, scope.roleId, preferred)).missing);
    keys = keys.filter(key => missing.has(key));
    if (!keys.length) return tellRole(deps, run, scope, creationKey, payload, payload.candidateKeys);
  }
  if (!preferred.length) return;
  const judge = await deps.judge?.resolve().catch(() => undefined);
  const unreadable = new Set<string>();
  const texts = await savedProfileTexts(deps.prisma, run, scope.roleId, keys, { artifacts: deps.artifacts, unreadable });
  if (await runCancelled(deps.prisma, run.id)) return;
  const findings = await Promise.all(
    [...texts].map(async ([candidateKey, text]) => {
      const url = profileUrl(candidateKey);
      deps.signal?.throwIfAborted();
      const answer = await judge?.criteria?.({ profile: text }, [...preferred], deps.signal).catch(() => undefined);
      deps.signal?.throwIfAborted();
      return answer ? [{ candidateKey, findings: quickFindings([...preferred], answer, url) }] : [];
    }),
  );
  // The run stopped while the judge read: nothing is saved or told.
  if (await runCancelled(deps.prisma, run.id)) return;
  const read = findings.flat();
  // Record a failed read separately from missing evidence. Automatic refreshes then settle
  // once for this wording, while an explicit recheck can read the person again.
  const unread = keys
    .filter((candidateKey) => !read.some((person) => person.candidateKey === candidateKey))
    .map((candidateKey) => ({
      candidateKey,
      findings: preferred.map(({ id, statement }) => ({
        id,
        statement,
        status: "insufficient" as const,
        verificationIssue: unreadable.has(candidateKey) || texts.has(candidateKey)
          ? "read_failed" as const : "missing_evidence" as const,
        evidence: "",
        sourceUrls: [],
      })),
    }));
  const saved = await savePreferenceFindings(deps.prisma, scope.roleId, revision, preferred, [...read, ...unread]);
  log.info("recruiting.rejudge.preferences_saved", { ...payload, people: payload.candidateKeys.length, saved });
  if (!run.botId || !saved) return;
  const key = { spaceId: run.spaceId, userId: run.userId, threadId: run.threadId, botId: run.botId };
  if (payload.automatic) return tellRole(deps, run, scope, creationKey, payload, payload.candidateKeys);
  const text = preferenceCheckNotice(payload.candidateKeys, texts, read, unreadable);
  const sessions = await deps.prisma.$transaction(async (tx) => {
    const notice = await submitConversationWakeOnce(tx, { ...key, activeRecruitingRoleId: scope.roleId }, {
      kind: "followUp",
      trigger: "recruiting_research" satisfies RunTrigger,
      payload: { text, internal: true, wakeKey: `recruiting-rejudge:${creationKey}` },
    });
    return notice?.sessionId ? [notice.sessionId] : [];
  });
  if (sessions.length) await deps.events.wakeSessions(sessions);
}

/**
 * Facts only: how many saved full profiles the judge read, each person's nice-to-have findings as
 * saved in Results, and for anyone unread whether the profile text was absent or the judge gave no answer.
 */
export function preferenceCheckNotice(
  candidateKeys: readonly string[],
  texts: ReadonlyMap<string, string>,
  read: readonly { candidateKey: string; findings: ReturnType<typeof quickFindings> }[],
  unreadable: ReadonlySet<string> = new Set(),
): string {
  const byKey = new Map(read.map((person) => [person.candidateKey, person.findings]));
  const judged = candidateKeys.filter((key) => byKey.has(key)).length;
  const missing = candidateKeys.filter(key => !texts.has(key) && !unreadable.has(key)).length;
  const partial = candidateKeys.filter(key => byKey.get(key)?.some(f => f.verificationIssue === "read_failed")).length;
  return `Nice-to-have check complete. In this batch the judge read the saved full profile of ${judged} of these ${candidateKeys.length} people. ${missing} lacked full text, ${candidateKeys.length - judged - missing + partial} could not be checked in full. Grades and Best match order are unchanged. Findings from this attempt (Results may retain earlier evidence for failed reads): ${JSON.stringify(
    candidateKeys.map((candidateKey) => ({
      candidateKey,
      niceToHaves: byKey.get(candidateKey)?.map(({ statement, status, evidence, verificationIssue }) =>
        ({ requirement: statement, status, evidence, verificationIssue }))
        ?? (texts.has(candidateKey)
          ? "not read: the judge returned no answer for the saved full profile"
          : unreadable.has(candidateKey)
            ? "not read: the saved profile page could not be read"
            : "not read: no saved full profile text"),
    })),
  )}.`;
}

/** The role's facts after a re-check, delivered once per request, then its search continues. */
async function tellRole(
  deps: Deps,
  run: { spaceId: string; userId: string; threadId: string; botId: string | null },
  scope: { roleId: string; spaceId: string; userId: string },
  creationKey: string,
  payload: BackgroundJobPayloads["recruiting_recheck.rejudge"],
  candidateKeys: readonly string[],
  reread: ReadonlySet<string> = new Set(candidateKeys),
): Promise<void> {
  if (!run.botId) return;
  const key = { spaceId: run.spaceId, userId: run.userId, threadId: run.threadId, botId: run.botId };
  const notice = await deps.prisma.$transaction(async (tx) => {
    const facts = (await roleRequestFacts(tx, scope, [scope.roleId])).get(scope.roleId);
    if (!facts) return null;
    const requestId = facts.progress.requestId;
    let receipt = creationKey;
    let text: string;
    if (payload.automatic) {
      // Preferences can change without a new hard revision, and another turn can finish the same edit.
      const role = await tx.recruitingRole.findUniqueOrThrow({
        where: { id: scope.roleId }, select: { currentRevisionId: true },
      });
      receipt = `auto:${scope.roleId}:${role.currentRevisionId}`;
      // All batches from the role edit share one receipt. Check the saved findings, not
      // the queue: a later batch may not have been submitted yet.
      const preferred = await rolePreferredCriteria(tx, scope.roleId);
      const pending = await shownPeopleRecheck(tx, scope);
      const checks = await shownPreferenceChecks(tx, scope.roleId, preferred);
      if (pending.notStarted.length || pending.running.length || checks.missing.length)
        return null;
      text = `The automatic checks of saved profiles for this role have finished in Results. Hard checks without a result: ${pending.finishedWithoutResult.length}. Nice-to-have checks unavailable for ${checks.unavailable} people.`;
    } else {
      // Facts only, the same ones a finished search re-check delivers (recruiting-agent-run-wait.ts).
      const judged = candidateKeys.filter((key) => reread.has(key)).length;
      text = `The re-check of ${candidateKeys.length} people under the role's current hard requirements finished: the judge re-read the full profile of ${judged} of these ${candidateKeys.length} people. Re-checked people, as saved in Results: ${JSON.stringify(
        candidateKeys.map((candidateKey) => ({
          candidateKey,
          ...(reread.has(candidateKey) ? {} : { notReRead: "an incomplete check left the saved grade unchanged" }),
          qualification: facts.candidates.get(candidateKey)?.state ?? "unknown",
          unconfirmedRequirements: facts.openRequirements.get(candidateKey) ?? [],
        })),
      )}. ${recruitingCompletionMessage(undefined, requestId ? await recruiterRequestText(tx, run.threadId, requestId) : "")}`;
    }
    // The saved facts and any remaining authorized work belong to the same turn.
    const open = requestId ? await openRequestFacts(tx, scope, requestId) : null;
    if (open) text += "\n" + open.text;
    return submitConversationWakeOnce(tx, { ...key, activeRecruitingRoleId: scope.roleId }, {
      kind: "followUp",
      trigger: "recruiting_research" satisfies RunTrigger,
      payload: { text, internal: true, wakeKey: `recruiting-rejudge:${receipt}`, ...(requestId ? { recruitingRequestId: requestId } : {}) },
    });
  });
  if (notice) await deps.events.wakeSessions([notice.sessionId]);
}

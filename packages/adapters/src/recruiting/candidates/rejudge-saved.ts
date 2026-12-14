import { createHash } from "node:crypto";
import type { BackgroundJobPayloads } from "@rakazo/adapter-kit";
import type { Actor, ExaRunBinding, RecruitingSavedProfile } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { listRunToolResults, roleSearchRequirementsSnapshot } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { TextJudge } from "../judge/judge.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../search/people-search-runs.js";
import type { JudgedPerson } from "../search/quick-search.js";
import { QUICK_SEARCH_TOOL, saveJudgedPeople } from "../search/quick-search.js";
import { linkedinPersonKey, peopleFromSearch } from "./profiles.js";

/*
 * After the role's hard requirements change, the people already shown are re-checked (P3). The
 * recruiter chose (card 2026-12-14) to re-read each person's saved profile first: the judge (Jev)
 * reads the full profile the product already holds against the current hard requirements, through
 * the same save and grade as the quick search and recruiter-supplied people (saveJudgedPeople), so
 * the re-check's grade replaces the earlier one (P2, migration 20261214190000). Nothing is paid for
 * here: a person with no saved profile is left to the search's own re-check.
 */

type Row = Record<string, unknown>;
const record = (v: unknown): Row | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

type Deps = Parameters<typeof saveJudgedPeople>[0] & {
  judge?: { resolve(): Promise<Pick<TextJudge, "criteria"> | undefined> };
};

/** The people among these whose saved profile can be re-read: a stored profile or its full text. */
export async function peopleWithSavedProfiles(
  prisma: Pick<PrismaClient, "recruitingCandidateOccurrence">,
  roleId: string,
  candidateKeys: readonly string[],
): Promise<string[]> {
  if (!candidateKeys.length) return [];
  const rows = await prisma.recruitingCandidateOccurrence.findMany({
    where: { roleId, candidateKey: { in: [...candidateKeys] } },
    select: { candidateKey: true, profileFacts: true },
  });
  return [
    ...new Set(
      rows.flatMap((row) =>
        Array.isArray(record(row.profileFacts)?.experience) ? [row.candidateKey] : [],
      ),
    ),
  ];
}

/** The saved profile as text the judge reads: every section the profile holds, nothing cut. */
export function savedProfileText(name: string | null, profile: RecruitingSavedProfile): string {
  const span = (from: string | null, to: string | null) =>
    from || to ? ` (${from ?? "?"} – ${to ?? "present"})` : "";
  return [
    name,
    profile.headline,
    profile.summary,
    profile.skills?.length ? `Skills: ${profile.skills.join(", ")}` : null,
    profile.experience.length ? "Experience:" : null,
    ...profile.experience.map((job) =>
      [
        `- ${[job.title, job.company_name].filter(Boolean).join(" at ")}${span(job.start_date, job.end_date)}`,
        job.location,
        job.description,
      ]
        .filter(Boolean)
        .join("\n  "),
    ),
    profile.education.length ? "Education:" : null,
    ...profile.education.map(
      (school) =>
        `- ${[school.degree, school.field_of_study, school.school_name].filter(Boolean).join(", ")}${span(school.start_date, school.end_date)}`,
    ),
    ...(profile.profileEvidence ?? []).map((item) => JSON.stringify(item)),
  ]
    .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
    .join("\n");
}

/** One person's saved row in the contents shape the quick search saves, with the text read. */
function judgedPerson(
  key: string,
  latest: { name: string | null; title: string | null; company: string | null; location: string | null },
  profile: RecruitingSavedProfile | undefined,
  text: string,
): JudgedPerson {
  const url = `https://www.linkedin.com${key.slice("linkedin:".length)}`;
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

export async function rejudgeSavedPeople(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_recheck.rejudge"],
): Promise<void> {
  const log = getLogger();
  const run = await deps.prisma.run.findFirst({
    where: { id: payload.runId, threadId: payload.threadId, botId: payload.botId },
    select: { id: true, spaceId: true, userId: true, botId: true, threadId: true, sourceMessageId: true },
  });
  if (!run?.botId) return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no run" });
  const scope = { roleId: payload.roleId, spaceId: run.spaceId, userId: run.userId };
  const role = await deps.prisma.recruitingRole.findFirst({
    where: { id: scope.roleId, spaceId: scope.spaceId, userId: scope.userId },
    select: { id: true },
  });
  if (!role) return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no role" });
  const { hardCriteria, revision } = await roleSearchRequirementsSnapshot(deps.prisma, scope);
  // Requirements changed again since this was queued: the next turn's re-check covers the newer ones.
  if (revision !== payload.requirementsRevision)
    return log.info("recruiting.rejudge.skipped", { ...payload, reason: "requirements changed" });
  const done = await deps.prisma.recruitingAssessment.findMany({
    where: {
      roleId: scope.roleId,
      requirementsRevision: revision,
      candidateKey: { in: payload.candidateKeys },
    },
    select: { candidateKey: true, exaEvidence: true },
  });
  // Findings carried over for unchanged requirements leave the new ones open: a person is done
  // only when this revision's findings cover every current hard requirement.
  const covers = (evidence: unknown) => {
    const found = record(evidence)?.hardCriteria;
    const ids = Array.isArray(found) ? found.map((f) => record(f)?.id) : [];
    return hardCriteria.every((criterion) => ids.includes(criterion.id));
  };
  const keys = payload.candidateKeys.filter(
    (key) => !done.some((row) => row.candidateKey === key && covers(row.exaEvidence)),
  );
  if (!keys.length) return log.info("recruiting.rejudge.skipped", { ...payload, reason: "already re-read" });
  const server = await deps.prisma.mcpServer.findFirst({
    where: { spaceId: run.spaceId, userId: run.userId, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT },
    orderBy: [{ createdAt: "asc" }],
    select: { id: true, slug: true },
  });
  if (!server)
    return log.warn("recruiting.rejudge.skipped", { ...payload, reason: "no people-search connection" });

  // Each person's newest saved row, and the full text the search returned for them, if any.
  const occurrences = await deps.prisma.recruitingCandidateOccurrence.findMany({
    where: { roleId: scope.roleId, candidateKey: { in: keys } },
    select: {
      candidateKey: true,
      name: true,
      title: true,
      company: true,
      location: true,
      profileFacts: true,
      profileSourceEffectId: true,
      page: { select: { observedAt: true } },
    },
  });
  occurrences.sort((a, b) => b.page.observedAt.getTime() - a.page.observedAt.getTime());
  const actor = { spaceId: run.spaceId, userId: run.userId } as Actor;
  const sources = await deps.prisma.externalEffect.findMany({
    where: {
      id: { in: [...new Set(occurrences.flatMap((o) => o.profileSourceEffectId ?? []))] },
      spaceId: run.spaceId,
      status: "completed",
    },
    select: { id: true, runId: true },
  });
  const texts = new Map<string, string>();
  for (const source of sources) {
    const [call] = await listRunToolResults(deps.prisma, actor, source.runId, 1, 0, source.id).catch(() => []);
    if (!call) continue;
    for (const person of peopleFromSearch(call.result, call.endpoint, call.toolName)) {
      const key = linkedinPersonKey(person.linkedin_url);
      if (key && keys.includes(key) && person._profile_text && !texts.has(key))
        texts.set(key, person._profile_text);
    }
  }
  const people = keys.flatMap((key) => {
    const rows = occurrences.filter((o) => o.candidateKey === key);
    const latest = rows[0];
    if (!latest) return [];
    const profile = rows
      .map((o) => record(o.profileFacts) as RecruitingSavedProfile | undefined)
      .find((facts) => Array.isArray(facts?.experience));
    const name = rows.find((o) => o.name)?.name ?? null;
    const text = texts.get(key) ?? (profile ? savedProfileText(name, profile) : undefined);
    return text?.trim() ? [judgedPerson(key, { ...latest, name }, profile, text)] : [];
  });
  if (!people.length)
    return log.info("recruiting.rejudge.skipped", { ...payload, reason: "no saved profile" });

  const judge = await deps.judge?.resolve().catch(() => undefined);
  const questions = hardCriteria
    .filter((criterion) => criterion.verificationMethod !== "spoken_language")
    .map(({ id, statement }) => ({ id, statement }));
  if (!judge?.criteria || !questions.length)
    return log.warn("recruiting.rejudge.skipped", { ...payload, reason: "no judge" });
  const named = people.map((person) => person.key).sort().join(",");
  const creationKey = `rejudge:${scope.roleId}:${revision}:${createHash("sha256").update(named).digest("hex").slice(0, 24)}`;
  const binding: ExaRunBinding = {
    roleId: scope.roleId,
    requestId: null,
    requirementsRevision: revision,
    hardCriteria,
    // Named people: the save and the grade read this as a re-check of them (P2).
    candidateKeys: people.map((person) => person.key),
    creationKey,
    createdAt: new Date().toISOString(),
    runId: creationKey,
  };
  const startedAt = Date.now();
  const saved = await saveJudgedPeople(
    deps,
    {
      run: { ...run, botId: run.botId },
      roleId: scope.roleId,
      kind: `${server.slug}__${QUICK_SEARCH_TOOL}`,
      resourceId: server.id,
      args: { recheck: people.map((person) => person.url) },
      binding,
      idempotencyPrefix: creationKey,
    },
    people,
    // A person the judge could not answer for keeps their findings and stays for the next re-check (P11).
    (person) => judge.criteria!({ profile: String(person.item.text) }, questions).catch(() => undefined),
  );
  log.info("recruiting.rejudge.saved", {
    ...payload,
    people: people.length,
    fullText: people.filter((person) => texts.has(person.key)).length,
    judged: saved?.judged ?? 0,
    ms: Date.now() - startedAt,
  });
}

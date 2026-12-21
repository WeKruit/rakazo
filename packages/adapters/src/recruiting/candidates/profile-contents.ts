import type { AdapterContext } from "@rakazo/adapter-kit";
import type { Actor, RecruitingSavedProfile } from "@rakazo/contracts";
import { RecruitingProfileSection } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { listRecruitingSavedProfiles, mergeRecruitingProfileFacts, saveRecruitingSavedProfiles } from "@rakazo/domain/candidates";
import { getLogger } from "@rakazo/logging";
import { linkedinPersonKey, peopleFromResults } from "./profiles.js";

// The search grades people; each person's own public profile comes from the same provider's
// contents index, read by the person's profile link. Asking the search agent to write work
// histories, education and stated skills doubled its run time (direct runs 12-06: 61–93 s with
// them, 29–38 s without, the same grades), while one contents read returns ten profiles with
// structured history, education, photo and full text in under a second
// (https://exa.ai/docs/reference/get-contents). That read happens before a search page is saved,
// so the language check reads each person's full profile. The skills, projects, certifications
// languages, publications and the other sections a profile states take a summarizing read of a few
// seconds; it runs after the save, with the saved profiles, and each fact cites the profile it came
// from. A profile is read again once for a section added after its last read.

const CONTENTS = "https://api.exa.ai/contents";
const TIMEOUT_MS = 15_000;
const BATCH = 25;
const FACTS_QUERY =
  "Every school this person lists under education, and every skill, project, certification, language proficiency, publication, patent, honor or award, course, volunteer role and organization membership this person states on this profile, each in the profile's own words.";
const SECTIONS = RecruitingProfileSection.options;
const FACTS_SCHEMA = {
  type: "object",
  required: ["facts"],
  properties: {
    education: {
      type: "array",
      items: {
        type: "object",
        required: ["school"],
        properties: {
          school: { type: "string" },
          degree: { type: "string" },
          fieldOfStudy: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
        },
      },
    },
    facts: {
      type: "array",
      items: {
        type: "object",
        required: ["section", "value"],
        properties: {
          section: { type: "string", enum: RecruitingProfileSection.options },
          value: { type: "string" },
        },
      },
    },
  },
} as const;

type Facts = Omit<RecruitingSavedProfile, "personKey" | "provider" | "fetchedAt">;
type Evidence = NonNullable<Facts["profileEvidence"]>;
type Stated = { evidence: Evidence; education: Facts["education"] };
/** What a company or school is, as the provider's structured summary of its own page. */
const COMPANY_SUMMARY = {
  query: "What this organization does",
  schema: {
    type: "object",
    required: ["industry", "what_it_does"],
    properties: {
      name: { type: "string", description: "The organization's own name, as it writes it" },
      industry: { type: "string", description: "The organization's industry, in a few words" },
      website: { type: "string", description: "The organization's official website URL" },
      what_it_does: { type: "string", description: "One sentence on what the organization does" },
    },
  },
} as const;
const SEARCH = "https://api.exa.ai/search";
type Row = Record<string, unknown>;
type ReadOptions = {
  fetch?: typeof globalThis.fetch;
  apiKey?: string;
  signal?: AbortSignal;
  cancelled?: () => Promise<boolean>;
};
type Attribution = Pick<AdapterContext, "userId" | "spaceId" | "runId">;
export type PublicProfile = { facts: Facts | null; text: string | null };

type ReportFailure = (url: string, reason: string) => void;

function readFailure(status?: number, tag?: unknown) {
  // An HTTP error on the endpoint is not evidence about any individual profile.
  if (tag === "ENTITY_NOT_FOUND" && (!status || status === 404))
    return status ? "not indexed (ENTITY_NOT_FOUND, HTTP 404)" : "not indexed (ENTITY_NOT_FOUND)";
  if (tag === "CRAWL_TIMEOUT") return "retryable (CRAWL_TIMEOUT)";
  if (status === 408 || status === 429 || (status && status >= 500))
    return `retryable (HTTP ${status})`;
  return status ? `service unavailable (HTTP ${status})` : "profile unavailable (read error)";
}

/** One contents request per batch of profile links: the provider's results and their cost. */
async function readContents(
  urls: readonly string[],
  contents: Record<string, unknown>,
  options: ReadOptions,
  reportFailure?: ReportFailure,
): Promise<{ results: Row[]; costUsd: number; failedIds: string[] }> {
  const apiKey = (options.apiKey ?? process.env.EXA_API_KEY)?.trim();
  const failedIds: string[] = [];
  if (!apiKey || !urls.length) {
    for (const url of urls) reportFailure?.(url, "service unavailable (not configured)");
    return { results: [], costUsd: 0, failedIds };
  }
  const fetch = options.fetch ?? globalThis.fetch;
  const results: Row[] = [];
  let costUsd = 0;
  for (let start = 0; start < urls.length; start += BATCH) {
    if (options.cancelled && await options.cancelled()) break;
    const batch = urls.slice(start, start + BATCH);
    let body: { results?: unknown; statuses?: unknown; costDollars?: { total?: unknown } };
    let response: Response | undefined;
    try {
      options.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      response = await fetch(CONTENTS, {
        method: "POST",
        redirect: "error",
        headers: { "x-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({ urls: batch, ...contents }),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      if (!response.ok) throw new Error(`profile contents read failed: HTTP ${response.status}`);
      body = JSON.parse(await response.text());
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new Error("Invalid profile contents response");
    } catch (error) {
      // A supplied list must still report earlier batches and account for their cost.
      if (!reportFailure) throw error;
      const reason = !response
        ? "retryable (connection failed)"
        : response.ok
          ? "retryable (unreadable response)"
          : readFailure(response.status);
      for (const url of batch) reportFailure(url, reason);
      for (const url of urls.slice(start + BATCH)) reportFailure(url, "not attempted after service failure");
      break;
    }
    // A successful HTTP response may include individual errors (https://exa.ai/docs/reference/get-contents).
    if (Array.isArray(body.statuses)) {
      for (const row of body.statuses)
        if (row?.status === "error" && typeof row.id === "string") {
          failedIds.push(row.id);
          const status = row.error?.httpStatusCode;
          reportFailure?.(
            row.id,
            readFailure(Number.isInteger(status) ? status : undefined, row.error?.tag),
          );
        }
    }
    const total = Number(body.costDollars?.total);
    if (Number.isFinite(total) && total > 0) costUsd += total;
    if (Array.isArray(body.results)) results.push(...(body.results as Row[]));
  }
  return { results, costUsd, failedIds };
}

/** The provider's own result rows, with full profile text, for profile links (search row shape). */
export function readProfileRows(
  urls: readonly string[],
  options: ReadOptions = {},
  reportFailure?: ReportFailure,
) {
  return readContents(urls, { text: true }, options, reportFailure);
}

/**
 * The provider's pages for organization ids it gave on people's jobs and schools (one contents
 * request per batch), each with its structured summary: industry, website, what it does.
 */
export function readCompanyPages(ids: readonly string[], options: ReadOptions = {}) {
  return readContents(ids, { summary: COMPANY_SUMMARY }, options);
}

/**
 * The provider's best company page for each organization name whose own id it could not read (the
 * search keeps several ids for some companies and only one has a page): one company search per
 * name, with the same structured summary.
 */
export async function findCompanyPages(
  names: readonly string[],
  options: ReadOptions = {},
): Promise<{ results: Map<string, Row>; costUsd: number }> {
  const apiKey = options.apiKey ?? process.env.EXA_API_KEY?.trim();
  const results = new Map<string, Row>();
  if (!apiKey) return { results, costUsd: 0 };
  const fetch = options.fetch ?? globalThis.fetch;
  let costUsd = 0;
  for (const name of new Set(names)) {
    const response = await fetch(SEARCH, {
      method: "POST",
      redirect: "error",
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({ query: name, category: "company", numResults: 1, contents: { summary: COMPANY_SUMMARY } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`company search failed: HTTP ${response.status}`);
    const body = (await response.json()) as { results?: unknown; costDollars?: { total?: unknown } };
    const total = Number(body.costDollars?.total);
    if (Number.isFinite(total) && total > 0) costUsd += total;
    const first = Array.isArray(body.results) ? (body.results[0] as Row | undefined) : undefined;
    if (first) results.set(name, first);
  }
  return { results, costUsd };
}

/** Each person's structured profile and full text, by profile key. */
export async function readPublicProfiles(
  urls: readonly string[],
  options: ReadOptions = {},
): Promise<{ profiles: Map<string, PublicProfile>; costUsd: number }> {
  const { results, costUsd } = await readContents(
    urls,
    // The whole profile (P3: the judge never reads a cut one).
    { text: true },
    options,
  );
  const profiles = new Map<string, PublicProfile>();
  for (const person of peopleFromResults(JSON.stringify({ results }))) {
    const key = linkedinPersonKey(person.linkedin_url);
    if (!key) continue;
    profiles.set(key, {
      text: typeof person._profile_text === "string" ? person._profile_text : null,
      facts: (person._profile as Facts | undefined) ?? null,
    });
  }
  return { profiles, costUsd };
}

/** The sections each profile states beyond work and education, citing it. */
export async function readStatedFacts(
  urls: readonly string[],
  options: ReadOptions = {},
): Promise<{ facts: Map<string, Stated>; costUsd: number }> {
  const { results, costUsd } = await readContents(
    urls,
    { text: false, summary: { query: FACTS_QUERY, schema: FACTS_SCHEMA } },
    options,
  );
  const facts = new Map<string, Stated>();
  for (const item of results) {
    const key = linkedinPersonKey(item.url);
    if (!key || typeof item.url !== "string") continue;
    const stated = statedFacts(item.summary, item.url);
    if (stated.evidence.length || stated.education.length) facts.set(key, stated);
  }
  return { facts, costUsd };
}

function statedFacts(summary: unknown, url: string): Stated {
  let parsed: unknown;
  try {
    parsed = typeof summary === "string" ? JSON.parse(summary) : summary;
  } catch {
    return { evidence: [], education: [] };
  }
  const { facts, education } = (parsed ?? {}) as { facts?: unknown; education?: unknown };
  const line = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : null);
  return {
    evidence: Array.isArray(facts) ? statedEvidence(facts as Row[], url) : [],
    education: (Array.isArray(education) ? education : []).flatMap((school: Row) =>
      line(school?.school)
        ? [{
            school_name: line(school.school),
            degree: line(school.degree),
            field_of_study: line(school.fieldOfStudy),
            school_url: null,
            school_logo_url: null,
            start_date: line(school.start),
            end_date: line(school.end),
          }]
        : [],
    ),
  };
}

function statedEvidence(facts: Row[], url: string): Evidence {
  return facts.flatMap((fact: Row) => {
    const section = RecruitingProfileSection.safeParse(fact?.section);
    const value = typeof fact?.value === "string" ? fact.value.trim().slice(0, 4000) : "";
    return section.success && value ? [{ section: section.data, value, sourceUrls: [url] }] : [];
  });
}

/** A contents read's cost, once per read, in the usage ledger the account limit reads. */
async function recordReadCost(
  prisma: Pick<PrismaClient, "usageRecord">,
  actor: Attribution,
  callId: string,
  costUsd: number,
) {
  if (!(costUsd > 0)) return;
  await prisma.usageRecord
    .createMany({
      data: [
        {
          spaceId: actor.spaceId,
          userId: actor.userId,
          runId: actor.runId ?? null,
          parentRunId: actor.runId ?? null,
          provider: "people-search",
          model: "contents",
          unit: "credits",
          quantity: costUsd,
          costUsd,
          costSource: "provider-reported",
          usageSource: "provider_receipt",
          callId,
          operationKind: "retrieval",
        },
      ],
      skipDuplicates: true,
    })
    .catch((error: unknown) =>
      getLogger().warn("profile contents cost not recorded", { error: String(error) }),
    );
}

/**
 * Before a search page is saved: people without their own profile text get it, with their work
 * history, education and photo, from one contents read. A failed read leaves the rows as the
 * search returned them and is logged.
 */
export async function withPublicProfiles(
  prisma: Pick<PrismaClient, "usageRecord">,
  actor: Attribution,
  sourceId: string,
  entries: Array<{ row: Row }>,
  read: typeof readPublicProfiles = readPublicProfiles,
): Promise<void> {
  const wanted = entries.flatMap(({ row }) =>
    !row._profile_text &&
    typeof row.linkedin_url === "string" &&
    linkedinPersonKey(row.linkedin_url)
      ? [row.linkedin_url]
      : [],
  );
  if (!wanted.length) return;
  let result: Awaited<ReturnType<typeof readPublicProfiles>>;
  try {
    result = await read([...new Set(wanted)]);
  } catch (error) {
    getLogger().warn("recruiting.profile_contents.failed", { sourceId, error: String(error) });
    return;
  }
  for (const { row } of entries) {
    const key = linkedinPersonKey(row.linkedin_url);
    const profile = key ? result.profiles.get(key) : undefined;
    if (!key || !profile || row._profile_text) continue;
    if (profile.text) row._profile_text = profile.text;
    if (!profile.facts) continue;
    const own = row._profile as Facts | undefined;
    row._profile = own
      ? mergeRecruitingProfileFacts(
          {
            ...own,
            personKey: key,
            provider: "people_search",
            fetchedAt: new Date(0).toISOString(),
          },
          profile.facts,
        )
      : profile.facts;
  }
  await recordReadCost(prisma, actor, `credits:people-search:contents:${sourceId}`, result.costUsd);
}

type SavedEntry = {
  personKey: string;
  sourceEffectId: string;
  fetchedAt: Date;
  profile: Facts;
  provider: string;
};

/**
 * After a search page's profiles are saved: the facts each profile states are added to people
 * whose saved profile was not yet read for every section. A failed read is logged and the profiles stay as saved.
 */
export async function addStatedProfileFacts(
  prisma: PrismaClient,
  actor: Actor,
  runId: string,
  pageEffectId: string,
  entries: readonly SavedEntry[],
  read: typeof readStatedFacts = readStatedFacts,
): Promise<void> {
  const linked = entries.filter((entry) => entry.personKey.startsWith("linkedin:"));
  if (!linked.length) return;
  const saved = await listRecruitingSavedProfiles(
    prisma,
    actor,
    linked.map((entry) => entry.personKey),
  );
  const missing = linked.filter((entry) => {
    const read = new Set(saved.get(entry.personKey)?.statedSections ?? []);
    return SECTIONS.some((section) => !read.has(section));
  });
  if (!missing.length) return;
  const urls = missing.map(
    (entry) => `https://www.linkedin.com${entry.personKey.slice("linkedin:".length)}`,
  );
  let result: Awaited<ReturnType<typeof readStatedFacts>>;
  try {
    result = await read(urls);
  } catch (error) {
    getLogger().warn("recruiting.profile_facts.failed", { pageEffectId, error: String(error) });
    return;
  }
  // Every person read is marked read, with or without facts, so the read is not repeated. The
  // schools the profile text lists fill an education history the structured profile left empty.
  const updates = missing.map((entry) => {
    const stated = result.facts.get(entry.personKey);
    const schools = saved.get(entry.personKey)?.education.length ? [] : (stated?.education ?? []);
    return {
      ...entry,
      profile: {
        ...entry.profile,
        statedSections: [...SECTIONS],
        ...(stated?.evidence.length ? { profileEvidence: stated.evidence } : {}),
        ...(schools.length
          ? { education: schools, educationSourceUrls: [`https://www.linkedin.com${entry.personKey.slice("linkedin:".length)}`] }
          : {}),
      },
    };
  });
  if (updates.length)
    await prisma.$transaction((tx) => saveRecruitingSavedProfiles(tx, actor, runId, updates));
  await recordReadCost(
    prisma,
    { ...actor, runId },
    `credits:people-search:facts:${pageEffectId}`,
    result.costUsd,
  );
}

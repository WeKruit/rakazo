import type { AdapterContext } from "@rakazo/adapter-kit";
import type { RecruitingSavedProfile } from "@rakazo/contracts";
import { RecruitingProfileSection } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { mergeRecruitingProfileFacts } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { linkedinPersonKey, peopleFromResults } from "./recruiting-profiles.js";

// The search grades people; each person's own public profile (work history, education, the full
// profile text and the skills, projects, certifications and languages it states) comes from the
// same provider's contents index, read by the person's profile link when the search is saved.
// Asking the search agent to write those histories doubled its run time (direct runs 12-06: 61–93 s
// with them, 29–38 s without, the same grades), while one contents read returns all ten profiles
// in under a second (https://exa.ai/docs/reference/get-contents). The extracted facts cite that
// profile, the only source the read used.

const CONTENTS = "https://api.exa.ai/contents";
const TIMEOUT_MS = 15_000;
const PROFILE_TEXT_MAX = 20_000;
const BATCH = 25;
const FACTS_QUERY =
  "Skills, projects, certifications and language proficiency this person states on this profile, each in the profile's own words.";
const FACTS_SCHEMA = {
  type: "object",
  required: ["facts"],
  properties: {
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
type Row = Record<string, unknown>;
export type PublicProfile = { facts: Facts | null; text: string | null; url: string };

/** One contents read for these profile links: each person's profile, and what the read cost. */
export async function readPublicProfiles(
  urls: readonly string[],
  options: { fetch?: typeof globalThis.fetch; apiKey?: string } = {},
): Promise<{ profiles: Map<string, PublicProfile>; costUsd: number }> {
  const apiKey = options.apiKey ?? process.env.EXA_API_KEY?.trim();
  const profiles = new Map<string, PublicProfile>();
  if (!apiKey || !urls.length) return { profiles, costUsd: 0 };
  const fetch = options.fetch ?? globalThis.fetch;
  let costUsd = 0;
  for (let start = 0; start < urls.length; start += BATCH) {
    const response = await fetch(CONTENTS, {
      method: "POST",
      redirect: "error",
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        urls: urls.slice(start, start + BATCH),
        text: { maxCharacters: PROFILE_TEXT_MAX },
        summary: { query: FACTS_QUERY, schema: FACTS_SCHEMA },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`profile contents read failed: HTTP ${response.status}`);
    const body = JSON.parse(raw) as { results?: unknown; costDollars?: { total?: unknown } };
    const total = Number(body.costDollars?.total);
    if (Number.isFinite(total) && total > 0) costUsd += total;
    const results = Array.isArray(body.results) ? (body.results as Row[]) : [];
    for (const person of peopleFromResults(JSON.stringify({ results }))) {
      const key = linkedinPersonKey(person.linkedin_url);
      const item = results.find((result) => linkedinPersonKey(result.url) === key);
      if (!key || !item || typeof item.url !== "string") continue;
      const facts = (person._profile as Facts | undefined) ?? null;
      const evidence = statedFacts(item.summary, item.url);
      profiles.set(key, {
        url: item.url,
        text: typeof person._profile_text === "string" ? person._profile_text : null,
        facts: evidence.length
          ? {
              ...(facts ?? {
                headline: null,
                profileImageUrl: null,
                experience: [],
                education: [],
              }),
              profileEvidence: evidence,
            }
          : facts,
      });
    }
  }
  return { profiles, costUsd };
}

/** The facts the read extracted from one profile, each citing that profile. */
function statedFacts(summary: unknown, url: string): NonNullable<Facts["profileEvidence"]> {
  let parsed: unknown;
  try {
    parsed = typeof summary === "string" ? JSON.parse(summary) : summary;
  } catch {
    return [];
  }
  const facts = (parsed as { facts?: unknown } | null)?.facts;
  if (!Array.isArray(facts)) return [];
  return facts.flatMap((fact: Row) => {
    const section = RecruitingProfileSection.safeParse(fact?.section);
    const value = typeof fact?.value === "string" ? fact.value.trim().slice(0, 4000) : "";
    return section.success && value ? [{ section: section.data, value, sourceUrls: [url] }] : [];
  });
}

/**
 * Before a search page is saved: people without their own profile text get it, with their work
 * history, education and stated facts, from one contents read. A failed read leaves the rows as
 * the search returned them and is logged; the read's cost goes in the usage ledger once per page.
 */
export async function withPublicProfiles(
  prisma: Pick<PrismaClient, "usageRecord">,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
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
    if (!profile || row._profile_text) continue;
    if (profile.text) row._profile_text = profile.text;
    if (!profile.facts) continue;
    const own = row._profile as Facts | undefined;
    row._profile = own
      ? mergeRecruitingProfileFacts(
          {
            ...own,
            personKey: key!,
            provider: "people_search",
            fetchedAt: new Date(0).toISOString(),
          },
          profile.facts,
        )
      : profile.facts;
  }
  if (result.costUsd > 0)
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
            quantity: result.costUsd,
            costUsd: result.costUsd,
            costSource: "provider-reported",
            usageSource: "provider_receipt",
            callId: `credits:people-search:contents:${sourceId}`,
            operationKind: "retrieval",
          },
        ],
        skipDuplicates: true,
      })
      .catch((error: unknown) =>
        getLogger().warn("profile contents cost not recorded", { error: String(error) }),
      );
}

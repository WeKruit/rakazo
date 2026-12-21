import type { PrismaClient } from "@rakazo/db";
import { poolOrganizationFacts, poolPersonKeys } from "@rakazo/domain/search";
import { readProfileRows } from "../candidates/profile-contents.js";
import { linkedinPersonKey } from "../candidates/profiles.js";
import type { CriterionVerdict, TextJudge } from "../judge/judge.js";

type Row = Record<string, unknown>;
export type PoolPerson = {
  item: Row;
  key: string;
  url: string;
  answer: ReadonlyMap<string, CriterionVerdict> | undefined;
};

/**
 * Re-read matching pool profiles and start one full-profile judgment per person for this role.
 * Return the contents cost immediately so the caller can record it with the search receipt
 * and save fresh profiles while those judgments run.
 */
export async function startPoolPeople(
  deps: { prisma: PrismaClient; fetch?: typeof fetch; apiKey?: string },
  input: {
    query: string;
    excluded: ReadonlySet<string>;
    limit: number;
    judge: { criteria: NonNullable<TextJudge["criteria"]> };
    questions: { id: string; statement: string }[];
  },
): Promise<{ people: Promise<PoolPerson>[]; costUsd: number }> {
  const keys = await poolPersonKeys(
    deps.prisma,
    input.query,
    [...input.excluded],
    input.limit,
  );
  if (!keys.length) return { people: [], costUsd: 0 };
  // What the person's companies and schools are, from the shared organization table: the judge
  // reads it beside the profile, so a nice-to-have like an industry is judged on facts the profile
  // itself may not state.
  const organizations = await poolOrganizationFacts(deps.prisma, keys);
  const urls = keys.map((key) => `https://www.linkedin.com${key.slice("linkedin:".length)}`);
  const { results, costUsd } = await readProfileRows(urls, deps);
  const byKey = new Map<string, Row>();
  for (const item of results) {
    const key = linkedinPersonKey(item.url);
    if (key && typeof item.text === "string" && item.text.trim()) byKey.set(key, item);
  }
  const people = keys.flatMap((key) => {
    const item = byKey.get(key);
    if (!item || input.excluded.has(key)) return [];
    return [
      input.judge
        .criteria({ profile: withOrganizations(item.text as string, organizations.get(key)) }, input.questions)
        .catch(() => undefined)
        .then((answer) => ({ item, key, url: String(item.url), answer })),
    ];
  });
  return { people, costUsd };
}

/** The profile text, then what each company the person worked at and school they attended is. */
function withOrganizations(
  profile: string,
  facts: { companies: readonly string[]; schools: readonly string[] } | undefined,
): string {
  const section = (title: string, lines: readonly string[] | undefined) =>
    lines?.length ? `\n\n## ${title}\n${lines.map((line) => `- ${line}`).join("\n")}` : "";
  return `${profile}${section("Companies", facts?.companies)}${section("Schools", facts?.schools)}`;
}

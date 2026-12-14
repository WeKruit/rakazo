import type { PrismaClient } from "@rakazo/db";
import { accountPoolCompanyFacts, accountPoolPersonKeys } from "@rakazo/db";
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
 * People this account already found for its other roles, offered to a new search before it pays
 * for new ones (recruiter 2026-12-13: people already searched must be reused). The account's saved
 * profiles are matched by the search's own words, each match's full profile is read again (a
 * contents read, a fraction of a search) and the judge grades it against this role's hard
 * requirements: a first grade for this role (P2, P3). The caller saves them through the same path
 * as quick-search people and pays for a search only for what is still missing.
 */
export async function accountPoolPeople(
  deps: { prisma: PrismaClient; fetch?: typeof fetch; apiKey?: string },
  owner: { spaceId: string; userId: string },
  input: {
    query: string;
    excluded: ReadonlySet<string>;
    limit: number;
    judge: { criteria: NonNullable<TextJudge["criteria"]> };
    questions: { id: string; statement: string }[];
  },
): Promise<{ people: PoolPerson[]; costUsd: number }> {
  const keys = await accountPoolPersonKeys(
    deps.prisma,
    owner,
    input.query,
    [...input.excluded],
    input.limit,
  );
  if (!keys.length) return { people: [], costUsd: 0 };
  // What the person's companies do, from the shared company table: the judge reads it beside the
  // profile, so a nice-to-have like an industry is judged on facts the profile itself may not state.
  const companies = await accountPoolCompanyFacts(deps.prisma, owner, keys);
  const urls = keys.map((key) => `https://www.linkedin.com${key.slice("linkedin:".length)}`);
  const { results, costUsd } = await readProfileRows(urls, deps);
  const byKey = new Map<string, Row>();
  for (const item of results) {
    const key = linkedinPersonKey(item.url);
    if (key && typeof item.text === "string" && item.text.trim()) byKey.set(key, item);
  }
  const people = await Promise.all(
    keys.flatMap((key) => {
      const item = byKey.get(key);
      if (!item || input.excluded.has(key)) return [];
      return [
        input.judge
          .criteria({ profile: withCompanies(item.text as string, companies.get(key)) }, input.questions)
          .catch(() => undefined)
          .then((answer) => ({ item, key, url: String(item.url), answer })),
      ];
    }),
  );
  return { people, costUsd };
}

/** The profile text, then what each company the person worked at does. */
function withCompanies(profile: string, companies: readonly string[] | undefined): string {
  return companies?.length
    ? `${profile}\n\n## Companies\n${companies.map((line) => `- ${line}`).join("\n")}`
    : profile;
}

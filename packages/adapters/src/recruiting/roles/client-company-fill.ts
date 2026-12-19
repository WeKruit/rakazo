import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { findCompanyPages } from "../candidates/profile-contents.js";

/** Client companies looked up per pass. */
const BATCH = 20;
const TEXT_MAX = 1_500;

/** The company page's structured summary: the provider returns it as a JSON string. */
function summary(page: Record<string, unknown> | undefined) {
  if (typeof page?.summary !== "string") return {};
  try {
    const parsed = JSON.parse(page.summary) as Record<string, unknown>;
    const field = (key: string) =>
      typeof parsed[key] === "string" && parsed[key].trim()
        ? parsed[key].trim().slice(0, TEXT_MAX)
        : null;
    return {
      name: field("name"),
      website: field("website"),
      industry: field("industry"),
      description: field("what_it_does"),
    };
  } catch {
    return {};
  }
}

/** A company name as an identity: case, punctuation and a legal suffix (Inc, LLC…) aside. */
function identity(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s(inc|llc|ltd|limited|corp|corporation|co|gmbh)$/, "")
    .trim();
}

/** The page is the named company's own, by the name it gives itself or its title's first part. */
function samePage(
  name: string,
  page: Record<string, unknown> | undefined,
  own: string | null | undefined,
) {
  const title = typeof page?.title === "string" ? page.title.split(/\s[|\-–—:]\s/)[0]! : "";
  const wanted = identity(name);
  return Boolean(wanted) && [own ?? "", title].some((candidate) => identity(candidate) === wanted);
}

/**
 * Fills a client company's context once, when roles are filed under it and nobody has written
 * any of it yet (user 12-19: a company page showed "Not known yet" everywhere): the same company
 * search by name the shared company table uses (findCompanyPages), its website, industry, what it
 * does and LinkedIn page written into the client record, where the page and the role agent read
 * them and the recruiter can change them. A company the search does not know gets an empty record,
 * so it is not paid for again; the role agent still looks it up when an email needs it.
 */
export async function fillClientCompanies(
  deps: {
    prisma: Pick<PrismaClient, "botSection" | "recruitingClientCompany">;
    fetch?: typeof fetch;
    apiKey?: string;
  },
  batch = BATCH,
): Promise<{ filled: number; looked: number; costUsd: number }> {
  if (!(deps.apiKey ?? process.env.EXA_API_KEY?.trim()))
    return { filled: 0, looked: 0, costUsd: 0 };
  const sections = await deps.prisma.botSection.findMany({
    where: { recruitingClientCompany: null, groups: { some: {} } },
    select: { id: true, name: true, spaceId: true, userId: true },
    orderBy: { createdAt: "asc" },
    take: batch,
  });
  if (!sections.length) return { filled: 0, looked: 0, costUsd: 0 };
  const found = await findCompanyPages(
    sections.map((section) => section.name),
    deps,
  );
  let filled = 0;
  for (const section of sections) {
    const result = found.results.get(section.name);
    // A page of another company with a similar name is not this one (stage 12-19: "Brindlewick
    // Labs" came back as Brindle Labs): it fills nothing.
    const page = samePage(section.name, result, summary(result).name) ? result : undefined;
    const facts = summary(page);
    const url = typeof page?.url === "string" ? page.url : null;
    const linkedinUrl = url && /^https:\/\/(www\.)?linkedin\.com\/company\//.test(url) ? url : null;
    const data = {
      website: facts.website ?? null,
      industry: facts.industry ?? null,
      description: facts.description ?? null,
      linkedinUrl,
    };
    if (data.website || data.industry || data.description) filled += 1;
    // A record written meanwhile (the page or the role agent) is the recruiter's and stays.
    await deps.prisma.recruitingClientCompany
      .create({
        data: { sectionId: section.id, spaceId: section.spaceId, userId: section.userId, ...data },
      })
      .catch(() => undefined);
  }
  getLogger().info("recruiting.client_companies.filled", {
    looked: sections.length,
    filled,
    costUsd: found.costUsd,
  });
  return { filled, looked: sections.length, costUsd: found.costUsd };
}

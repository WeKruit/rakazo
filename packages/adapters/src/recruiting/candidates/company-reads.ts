import type { JobPublisher } from "@rakazo/adapter-kit";
import { recruitingCompaniesReadJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { findCompanyPages, readCompanyPages } from "./profile-contents.js";

/** Companies read per job; a full batch asks for the next one. */
const BATCH = 100;
const TEXT_MAX = 1_500;
type Page = Record<string, unknown>;

/**
 * Read companies and schools people were at that no one has read yet: each once, ever, from the
 * people search's own page for the id it gave on a job or school (recruiter 2026-12-14: a company
 * table, and a company we already have is never fetched again). The provider's structured summary
 * of the page (industry, website, what it does) and its LinkedIn page are stored on the shared row
 * (recruiter 2026-12-15: every company shows what it does, the big names above all). An id the
 * provider has no page for is looked up once by the organization's name instead; whatever comes
 * back, the row is marked read so it is not paid for again.
 */
export async function readNewCompanies(
  deps: {
    prisma: Pick<PrismaClient, "recruitingCompany">;
    jobs?: Pick<JobPublisher, "enqueue">;
    fetch?: typeof fetch;
    apiKey?: string;
  },
  batch = BATCH,
): Promise<{ read: number; costUsd: number }> {
  const companies = await deps.prisma.recruitingCompany.findMany({
    where: { readAt: null },
    select: { id: true, sourceId: true, name: true, industry: true },
    // The organizations most people were at first: they matter to the most searches.
    orderBy: [{ people: { _count: "desc" } }, { createdAt: "asc" }],
    take: batch,
  });
  if (!companies.length) return { read: 0, costUsd: 0 };
  const read = await readCompanyPages(
    companies.map((company) => company.sourceId),
    deps,
  );
  const pages = new Map<string, Page>(read.results.map((page) => [String(page.id), page]));
  const unread = companies.filter((company) => !facts(pages.get(company.sourceId)));
  const found = await findCompanyPages(
    unread.map((company) => company.name),
    deps,
  );
  for (const company of unread) {
    const page = found.results.get(company.name);
    if (page) pages.set(company.sourceId, page);
  }
  const readAt = new Date();
  for (const company of companies) {
    const page = pages.get(company.sourceId);
    const summary = facts(page);
    const url = typeof page?.url === "string" ? page.url : null;
    await deps.prisma.recruitingCompany.update({
      where: { id: company.id },
      data: {
        readAt,
        ...(url && /^https:\/\/(www\.)?linkedin\.com\/company\//.test(url) ? { linkedinUrl: url } : {}),
        ...(summary?.website ? { website: summary.website } : {}),
        // An industry already stored (from the one-time company data fill) stays.
        ...(summary?.industry && !company.industry ? { industry: summary.industry } : {}),
        ...(summary?.what_it_does ? { description: summary.what_it_does } : {}),
      },
    });
  }
  const costUsd = read.costUsd + found.costUsd;
  getLogger().info("recruiting.companies.read", {
    companies: companies.length,
    found: companies.filter((company) => facts(pages.get(company.sourceId))).length,
    byName: found.results.size,
    costUsd,
  });
  if (companies.length === batch) await deps.jobs?.enqueue(recruitingCompaniesReadJob());
  return { read: companies.length, costUsd };
}

/** The page's structured summary: the provider returns it as a JSON string. */
function facts(
  page: Page | undefined,
): { industry?: string; website?: string; what_it_does?: string } | null {
  if (typeof page?.summary !== "string") return null;
  try {
    const parsed = JSON.parse(page.summary) as Record<string, unknown>;
    const field = (key: string) =>
      typeof parsed[key] === "string" && parsed[key].trim() ? parsed[key].trim().slice(0, TEXT_MAX) : undefined;
    const result = { industry: field("industry"), website: field("website"), what_it_does: field("what_it_does") };
    return result.industry || result.what_it_does ? result : null;
  } catch {
    return null;
  }
}

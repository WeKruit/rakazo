import type { JobPublisher } from "@rakazo/adapter-kit";
import { recruitingCompaniesReadJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { readCompanyPages } from "./profile-contents.js";

/** Companies read per job; a full batch asks for the next one. */
const BATCH = 100;
const DESCRIPTION_MAX = 1_500;

/**
 * Read companies and schools people were at that no one has read yet: each company once, ever, from the
 * people search's own page for the id it gave on a job (recruiter 2026-12-14: a company table, and
 * a company we already have is never fetched again). The page's opening summary (what the company
 * does and its industry) and its LinkedIn page are stored on the shared company row; a company the
 * search returned nothing for is marked read too, so it is not paid for again.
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
    select: { id: true, sourceId: true },
    // The organizations most people were at first: they matter to the most searches.
    orderBy: [{ people: { _count: "desc" } }, { createdAt: "asc" }],
    take: batch,
  });
  if (!companies.length) return { read: 0, costUsd: 0 };
  const { results, costUsd } = await readCompanyPages(
    companies.map((company) => company.sourceId),
    deps,
  );
  const pages = new Map(results.map((page) => [String(page.id), page]));
  const readAt = new Date();
  for (const company of companies) {
    const page = pages.get(company.sourceId);
    const url = typeof page?.url === "string" ? page.url : null;
    await deps.prisma.recruitingCompany.update({
      where: { id: company.id },
      data: {
        readAt,
        ...(url && /^https:\/\/(www\.)?linkedin\.com\/company\//.test(url) ? { linkedinUrl: url } : {}),
        ...(typeof page?.text === "string" ? { description: openingSummary(page.text) } : {}),
      },
    });
  }
  getLogger().info("recruiting.companies.read", { companies: companies.length, found: pages.size, costUsd });
  if (companies.length === batch) await deps.jobs?.enqueue(recruitingCompaniesReadJob());
  return { read: companies.length, costUsd };
}

/** The page's text before its first section: the title line dropped, the summary kept. */
function openingSummary(text: string): string | null {
  const opening = text.split(/\n## /)[0]!.replace(/^# .*\n/, "").trim();
  return opening ? opening.slice(0, DESCRIPTION_MAX) : null;
}

import { recruitingLinkedinCompanyUrl } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { clientCompanyLookupDue } from "@rakazo/domain/crm";
import { getLogger } from "@rakazo/logging";
import { findCompanyPages, readCompanyPages } from "../candidates/profile-contents.js";

/** Client companies looked up per pass. */
const BATCH = 20;
const TEXT_MAX = 1_500;

function webAddress(value: unknown) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url : null;
}

/** The provider's structured summary may arrive as JSON text or an object. */
function summary(page: Record<string, unknown> | undefined) {
  try {
    const parsed = typeof page?.summary === "string" ? JSON.parse(page.summary) : page?.summary;
    if (!parsed || typeof parsed !== "object") return {};
    const field = (key: string) =>
      typeof parsed[key] === "string" && parsed[key].trim()
        ? parsed[key].trim().slice(0, TEXT_MAX)
        : null;
    const website = typeof parsed.website === "string" ? parsed.website.trim() : "";
    return {
      name: field("name"),
      website: website.length <= TEXT_MAX && webAddress(website) ? website : null,
      industry: field("industry"),
      description: field("what_it_does"),
    };
  } catch {
    return {};
  }
}

/** Exa /contents can return the company's own description without a generated summary. */
function companyDescription(page: Record<string, unknown> | undefined) {
  if (!Array.isArray(page?.entities)) return null;
  const companies = page.entities.filter((entity) => entity?.type === "company");
  const description = companies.length === 1 && companies[0].properties?.description;
  return typeof description === "string" && description.trim()
    ? description.trim().slice(0, TEXT_MAX)
    : null;
}

/** A company name as an identity: case and punctuation aside. */
function identity(name: string) {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/**
 * The page is the named company's own: the name it gives itself or its title's first part is the
 * client's name, or its website is named for the client (hellyeah.ai for "Hellyeah AI").
 */
function samePage(
  name: string,
  page: Record<string, unknown> | undefined,
  facts: { name?: string | null; website?: string | null },
) {
  const wanted = identity(name);
  if (!page || !wanted || !webAddress(page.url)) return false;
  const title = typeof page.title === "string" ? page.title.split(/\s[|\-–—:]\s/)[0]! : "";
  if ([facts.name ?? "", title].some((candidate) => identity(candidate) === wanted)) return true;
  const site = webAddress(facts.website)?.hostname.replace(/^www\./, "");
  const compact = wanted.replace(/ /g, "");
  return !!site && compact.length >= 3 &&
    [site, site.split(".").slice(0, -1).join(".")].some(part => identity(part).replace(/ /g, "") === compact);
}

/**
 * Fill missing fields from a supplied company page. Only clients without a link, website or
 * industry use name search. Preserve recruiter edits. Every company
 * asked about gets `lookedUpAt`, found or not, so each is paid for once and the page stops showing
 * it as being looked up (clientCompanyLookupDue).
 */
export async function fillClientCompanies(
  deps: {
    prisma: Pick<PrismaClient, "botSection" | "recruitingClientCompany">;
    fetch?: typeof fetch;
    apiKey?: string;
  },
  batch = BATCH,
  now = new Date(),
): Promise<{ filled: number; looked: number; costUsd: number }> {
  if (!(deps.apiKey ?? process.env.EXA_API_KEY?.trim()))
    return { filled: 0, looked: 0, costUsd: 0 };
  const sections = await deps.prisma.botSection.findMany({
    where: clientCompanyLookupDue,
    select: {
      id: true,
      name: true,
      spaceId: true,
      userId: true,
      recruitingClientCompany: {
        select: { website: true, industry: true, description: true, linkedinUrl: true },
      },
    },
    orderBy: { createdAt: "asc" },
    take: batch,
  });
  if (!sections.length) return { filled: 0, looked: 0, costUsd: 0 };
  const targets = sections.map((section) => ({
    section,
    page: recruitingLinkedinCompanyUrl(section.recruitingClientCompany?.linkedinUrl),
  }));
  const read = await readCompanyPages(
    [...new Set(targets.flatMap(({ page }) => (page ? [page] : [])))],
    deps,
  );
  const pages = new Map(
    read.results.map((row) => [recruitingLinkedinCompanyUrl(row.url ?? row.id), row]),
  );
  // A per-page error is an attempt, never a source of facts or a reason to pay again every minute.
  for (const id of read.failedIds) pages.delete(recruitingLinkedinCompanyUrl(id));
  const found = await findCompanyPages(
    sections
      .filter((section) => !section.recruitingClientCompany?.linkedinUrl)
      .map((section) => section.name),
    deps,
  );
  const costUsd = read.costUsd + found.costUsd;
  let filled = 0;
  for (const { section, page } of targets) {
    const saved = section.recruitingClientCompany;
    const result = page
      ? pages.get(page)
      : !saved?.linkedinUrl
        ? found.results.get(section.name)
        : undefined;
    const facts = summary(result);
    const match = page || samePage(section.name, result, facts);
    const linkedinUrl = match ? recruitingLinkedinCompanyUrl(result?.url) : null;
    const data = {
      website: match ? (facts.website ?? null) : null,
      industry: match ? (facts.industry ?? null) : null,
      description: match ? (facts.description ?? (page || linkedinUrl ? companyDescription(result) : null)) : null,
      linkedinUrl,
    };
    // Only the empty fields: what the recruiter or the role wrote stays.
    const empty = Object.fromEntries(
      Object.entries(data).filter(([key, value]) => value && !saved?.[key as keyof typeof data]),
    );
    const companies = deps.prisma.recruitingClientCompany;
    const written = saved
      ? await companies.updateMany({
          where: { sectionId: section.id, ...saved, lookedUpAt: null },
          data: { ...empty, lookedUpAt: now },
        })
      : await companies.createMany({
          data: {
            sectionId: section.id,
            spaceId: section.spaceId,
            userId: section.userId,
            ...data,
            lookedUpAt: now,
          },
          skipDuplicates: true,
        });
    // An edit during the request wins. A different company page is still due its own read.
    if (!written.count) {
      await companies.updateMany({
        where: { sectionId: section.id, linkedinUrl: saved?.linkedinUrl ?? null, lookedUpAt: null },
        data: { lookedUpAt: now },
      });
    } else if (empty.website || empty.industry || empty.description) filled += 1;
  }
  getLogger().info("recruiting.client_companies.filled", {
    looked: sections.length,
    filled,
    failedPages: read.failedIds.length,
    costUsd,
  });
  return { filled, looked: sections.length, costUsd };
}

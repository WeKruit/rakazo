import type { PrismaClient } from "@rakazo/db";
import { clientCompanyLookupDue } from "@rakazo/domain/crm";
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

/** A company name as an identity: case and punctuation aside. */
function identity(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The first label of a site's host, without www: creatify for https://www.creatify.ai/. */
function siteName(website: string | null | undefined) {
  try {
    return website ? new URL(website).hostname.replace(/^www\./, "").split(".")[0]! : "";
  } catch {
    return "";
  }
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
  if (!page || !wanted) return false;
  const title = typeof page.title === "string" ? page.title.split(/\s[|\-–—:]\s/)[0]! : "";
  if ([facts.name ?? "", title].some((candidate) => identity(candidate) === wanted)) return true;
  const site = siteName(facts.website);
  const compact = wanted.replace(/ /g, "");
  return site.length >= 3 && (compact.startsWith(site) || site.startsWith(compact));
}

/**
 * Fills the empty fields of a client company's context, when roles are filed under it and it has
 * no website or industry yet (user 12-19: a company page showed "Not known yet" everywhere; a
 * description the role had saved kept the rest empty): the same company
 * search by name the shared company table uses (findCompanyPages), its website, industry, what it
 * does and LinkedIn page written into the client record, where the page and the role agent read
 * them and the recruiter can change them. A field someone wrote stays as written. Every company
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
  const found = await findCompanyPages(
    sections.map((section) => section.name),
    deps,
  );
  let filled = 0;
  for (const section of sections) {
    const result = found.results.get(section.name);
    // A page of another company with a similar name is not this one (stage 12-19: "Brindlewick
    // Labs" came back as Brindle Labs): it fills nothing.
    const page = samePage(section.name, result, summary(result)) ? result : undefined;
    const facts = summary(page);
    const url = typeof page?.url === "string" ? page.url : null;
    const linkedinUrl = url && /^https:\/\/(www\.)?linkedin\.com\/company\//.test(url) ? url : null;
    const data = {
      website: facts.website ?? null,
      industry: facts.industry ?? null,
      description: facts.description ?? null,
      linkedinUrl,
    };
    const saved = section.recruitingClientCompany;
    // Only the empty fields: what the recruiter or the role wrote stays.
    const empty = Object.fromEntries(
      Object.entries(data).filter(([key, value]) => value && !saved?.[key as keyof typeof data]),
    );
    if (empty.website || empty.industry || empty.description) filled += 1;
    if (saved) {
      await deps.prisma.recruitingClientCompany
        .update({ where: { sectionId: section.id }, data: { ...empty, lookedUpAt: now } })
        .catch(() => undefined);
      continue;
    }
    // A record written meanwhile (the page or the role agent) is the recruiter's and stays.
    await deps.prisma.recruitingClientCompany
      .create({
        data: {
          sectionId: section.id,
          spaceId: section.spaceId,
          userId: section.userId,
          ...data,
          lookedUpAt: now,
        },
      })
      // A record written meanwhile gets only the lookup's time.
      .catch(() =>
        deps.prisma.recruitingClientCompany
          .update({ where: { sectionId: section.id }, data: { lookedUpAt: now } })
          .catch(() => undefined),
      );
  }
  getLogger().info("recruiting.client_companies.filled", {
    looked: sections.length,
    filled,
    costUsd: found.costUsd,
  });
  return { filled, looked: sections.length, costUsd: found.costUsd };
}

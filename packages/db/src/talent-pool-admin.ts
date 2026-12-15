import type {
  AdminOrganizationsInput,
  AdminOrganizationsOutput,
  AdminPoolPeopleInput,
  ListRecruitingContactsOutput,
  RecruitingContact,
} from "@rakazo/contracts";
import { RecruitingSavedProfileSchema } from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * Staff browsing of the internal people pool and its organizations (the admin view). The pool is
 * shared across accounts and never shown to recruiters, so the caller authorizes staff first and
 * passes a client that reads every account. Both lists page like the Contacts list (offset cursor,
 * page size, total) so the web shows them with the Contacts table and its numbered pager.
 */
type Db = Pick<PrismaClient, "$queryRaw">;

const pageOf = (input: { cursor?: string; limit?: number }) => ({
  offset: input.cursor ? Number(input.cursor) : 0,
  limit: input.limit ?? 50,
});
const nextCursor = (offset: number, shown: number, total: number) =>
  offset + shown < total ? String(offset + shown) : null;
/** "contains", with a typed % or _ taken literally. */
const contains = (value: string) => `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/** "linkedin:/in/<handle>" → the public profile address. */
function linkedinUrl(personKey: string) {
  const path = personKey.startsWith("linkedin:/in/") ? personKey.slice("linkedin:".length) : null;
  return path ? `https://www.linkedin.com${path}` : null;
}

type Job = {
  title?: unknown;
  company_name?: unknown;
  company_logo_url?: unknown;
  company_url?: unknown;
  location?: unknown;
  is_current?: unknown;
};
type School = { school_name?: unknown; school_logo_url?: unknown; school_url?: unknown };
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const list = <T>(value: unknown) => (Array.isArray(value) ? value : []) as T[];

/**
 * One pool person as a Contacts row: the saved profile (for the profile drawer), and no account's
 * roles, tags or outreach. The row's own columns read the stored profile directly, so a profile
 * from an older save that no longer parses still lists.
 */
function poolContact(row: {
  personKey: string;
  updatedAt: Date;
  profile: unknown;
}): RecruitingContact {
  const stored = (row.profile && typeof row.profile === "object" ? row.profile : {}) as Record<
    string,
    unknown
  >;
  const parsed = RecruitingSavedProfileSchema.safeParse({
    ...stored,
    personKey: row.personKey,
    provider: "pool",
    fetchedAt: row.updatedAt.toISOString(),
  });
  const jobs = list<Job>(stored.experience);
  const job = jobs.find((entry) => entry?.is_current === true) ?? jobs[0];
  const school = list<School>(stored.education)[0];
  return {
    personKey: row.personKey,
    name: null,
    title: text(job?.title) ?? text(stored.headline),
    company: text(job?.company_name),
    location: text(job?.location),
    school: text(school?.school_name),
    savedProfile: parsed.success ? parsed.data : null,
    profileImageUrl: text(stored.profileImageUrl),
    companyLogoUrl: text(job?.company_logo_url),
    companyWebsiteUrl: text(job?.company_url),
    schoolLogoUrl: text(school?.school_logo_url),
    schoolWebsiteUrl: text(school?.school_url),
    linkedinUrl: linkedinUrl(row.personKey),
    email: text(stored.email),
    status: "",
    noteKey: row.personKey,
    roles: [],
    tags: [],
    addedAt: row.updatedAt.toISOString(),
    lastContactedAt: null,
    lastRepliedAt: null,
  };
}

const entries = (section: "experience" | "education") =>
  Prisma.sql`jsonb_array_elements(CASE WHEN jsonb_typeof(p.profile->${section}) = 'array'
    THEN p.profile->${section} ELSE '[]'::jsonb END)`;

export async function listAdminPoolPeople(
  prisma: Db,
  input: AdminPoolPeopleInput,
): Promise<ListRecruitingContactsOutput> {
  const { offset, limit } = pageOf(input);
  const { query, company, school, title, skills, location } = input.filters ?? {};
  const { organization } = input;
  const personKey = query && recruitingLinkedinPersonKey(query);
  const where = Prisma.sql`WHERE TRUE
    ${
      personKey
        ? Prisma.sql`AND p."personKey" = ${personKey}`
        : query
          ? Prisma.sql`AND p.search_doc @@ websearch_to_tsquery('english', ${query})`
          : Prisma.empty
    }
    ${
      organization
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM recruiting_pool_organizations po
            WHERE po."personId" = p.id AND po."organizationId" = ${organization.id}::uuid
              AND po.kind = ${organization.kind === "school" ? "school" : "job"})`
        : Prisma.empty
    }
    ${
      // Same job as poolContact: first current job, otherwise the first listed job.
      location
        ? Prisma.sql`AND (SELECT e.job->>'location'
            FROM ${entries("experience")} WITH ORDINALITY e(job, pos)
            ORDER BY coalesce(e.job->'is_current' = 'true'::jsonb, false) DESC, e.pos
            LIMIT 1) ILIKE ${contains(location)}`
        : Prisma.empty
    }
    ${
      company
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM ${entries("experience")} e
            WHERE e->>'company_name' ILIKE ${contains(company)})`
        : Prisma.empty
    }
    ${
      title
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM ${entries("experience")} e
            WHERE e->>'title' ILIKE ${contains(title)})`
        : Prisma.empty
    }
    ${
      school
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM ${entries("education")} s
            WHERE s->>'school_name' ILIKE ${contains(school)})`
        : Prisma.empty
    }
    ${skills ? Prisma.sql`AND (p.profile->>'skills') ILIKE ${contains(skills)}` : Prisma.empty}`;
  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<{ personKey: string; updatedAt: Date; profile: unknown }[]>`
      SELECT p."personKey", p."updatedAt", p.profile
      FROM recruiting_pool_people p ${where}
      ORDER BY p."updatedAt" DESC, p.id DESC
      OFFSET ${offset} LIMIT ${limit}`,
    prisma.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM recruiting_pool_people p ${where}`,
  ]);
  const total = counted[0]?.total ?? 0;
  return {
    items: rows.map(poolContact),
    total,
    nextCursor: nextCursor(offset, rows.length, total),
  };
}

export async function listAdminOrganizations(
  prisma: Db,
  input: AdminOrganizationsInput,
): Promise<AdminOrganizationsOutput> {
  const { offset, limit } = pageOf(input);
  const query = input.query?.trim();
  const linkKind = input.kind === "school" ? "school" : "job";
  const listed = Prisma.sql`
    WITH counts AS (
      SELECT po."organizationId" AS id, count(DISTINCT po."personId")::int AS people
      FROM recruiting_pool_organizations po
      WHERE po.kind = ${linkKind}
      GROUP BY 1
    )
    SELECT c.id::text AS id, c.name, c."linkedinUrl", c.industry, c.description, counts.people
    FROM counts JOIN recruiting_companies c ON c.id = counts.id
    ${
      query
        ? Prisma.sql`WHERE c.name ILIKE ${contains(query)} OR c.search_doc @@ websearch_to_tsquery('english', ${query})`
        : Prisma.empty
    }`;
  const [items, counted] = await Promise.all([
    prisma.$queryRaw<AdminOrganizationsOutput["items"]>`
      ${listed} ORDER BY counts.people DESC, c.id DESC OFFSET ${offset} LIMIT ${limit}`,
    prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM (${listed}) listed`,
  ]);
  const total = counted[0]?.total ?? 0;
  return { items, total, nextCursor: nextCursor(offset, items.length, total) };
}

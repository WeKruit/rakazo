import type {
  AdminOrganizationsInput,
  AdminOrganizationsPage,
  AdminPoolPeopleInput,
  AdminPoolPeoplePage,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * Staff browsing of the internal people pool and its organizations (the admin view). The pool is
 * shared across accounts and never shown to recruiters, so the caller authorizes staff first and
 * passes a client that reads every account. Pages are keyset-paged; a token from one listing is
 * ignored by another.
 */
const PAGE_SIZE = 50;

type Db = Pick<PrismaClient, "$queryRaw">;
type PeopleToken = { updatedAt: string; id: string };
type OrganizationToken = { people: number; id: string };

function readToken<T>(token: string | undefined, valid: (value: T) => boolean): T | undefined {
  if (!token) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as T;
    return parsed && typeof parsed === "object" && valid(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const writeToken = (token: PeopleToken | OrganizationToken) =>
  Buffer.from(JSON.stringify(token), "utf8").toString("base64url");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Job = { title?: unknown; company_name?: unknown; is_current?: unknown };
type School = { school_name?: unknown };
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** "linkedin:/in/<handle>" → the public profile address. */
function linkedinUrl(personKey: string) {
  const path = personKey.startsWith("linkedin:/in/") ? personKey.slice("linkedin:".length) : null;
  return path ? `https://www.linkedin.com${path}` : null;
}

export async function listAdminPoolPeople(
  prisma: Db,
  input: AdminPoolPeopleInput,
): Promise<AdminPoolPeoplePage> {
  const after = readToken<PeopleToken>(
    input.pageToken,
    (value) =>
      typeof value.id === "string" &&
      UUID.test(value.id) &&
      typeof value.updatedAt === "string" &&
      !Number.isNaN(Date.parse(value.updatedAt)),
  );
  const query = input.query?.trim();
  const rows = await prisma.$queryRaw<
    {
      id: string;
      personKey: string;
      updatedAt: Date;
      headline: string | null;
      experience: unknown;
      education: unknown;
    }[]
  >`
    SELECT p.id::text AS id, p."personKey", p."updatedAt", p.profile->>'headline' AS headline,
      p.profile->'experience' AS experience, p.profile->'education' AS education
    FROM recruiting_pool_people p
    WHERE TRUE
    ${query ? Prisma.sql`AND p.search_doc @@ websearch_to_tsquery('english', ${query})` : Prisma.empty}
    ${
      input.organizationId
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM recruiting_pool_organizations po
            WHERE po."personId" = p.id AND po."organizationId" = ${input.organizationId}::uuid)`
        : Prisma.empty
    }
    ${
      after
        ? Prisma.sql`AND (p."updatedAt", p.id) < (${new Date(after.updatedAt)}, ${after.id}::uuid)`
        : Prisma.empty
    }
    ORDER BY p."updatedAt" DESC, p.id DESC
    LIMIT ${PAGE_SIZE + 1}`;
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    people: page.map((row) => {
      const jobs = (Array.isArray(row.experience) ? row.experience : []) as Job[];
      const job = jobs.find((entry) => entry?.is_current === true) ?? jobs[0];
      const schools = (Array.isArray(row.education) ? row.education : []) as School[];
      return {
        id: row.id,
        linkedinUrl: linkedinUrl(row.personKey),
        headline: text(row.headline),
        job: job ? { title: text(job.title), company: text(job.company_name) } : null,
        schools: [...new Set(schools.flatMap((entry) => text(entry?.school_name) ?? []))],
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
    ...(rows.length > PAGE_SIZE && last
      ? { nextPageToken: writeToken({ updatedAt: last.updatedAt.toISOString(), id: last.id }) }
      : {}),
  };
}

export async function listAdminOrganizations(
  prisma: Db,
  input: AdminOrganizationsInput,
): Promise<AdminOrganizationsPage> {
  const after = readToken<OrganizationToken>(
    input.pageToken,
    (value) =>
      typeof value.id === "string" && UUID.test(value.id) && Number.isInteger(value.people),
  );
  const query = input.query?.trim();
  const linkKind = input.kind === "school" ? "school" : "job";
  const like = query ? `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
  const rows = await prisma.$queryRaw<
    {
      id: string;
      name: string;
      linkedinUrl: string | null;
      industry: string | null;
      description: string | null;
      people: number;
    }[]
  >`
    WITH counts AS (
      SELECT po."organizationId" AS id, count(DISTINCT po."personId")::int AS people
      FROM recruiting_pool_organizations po
      WHERE po.kind = ${linkKind}
      GROUP BY 1
    )
    SELECT c.id::text AS id, c.name, c."linkedinUrl", c.industry, c.description, counts.people
    FROM counts JOIN recruiting_companies c ON c.id = counts.id
    WHERE TRUE
    ${
      query
        ? Prisma.sql`AND (c.name ILIKE ${like} OR c.search_doc @@ websearch_to_tsquery('english', ${query}))`
        : Prisma.empty
    }
    ${
      after
        ? Prisma.sql`AND (counts.people, c.id) < (${after.people}::int, ${after.id}::uuid)`
        : Prisma.empty
    }
    ORDER BY counts.people DESC, c.id DESC
    LIMIT ${PAGE_SIZE + 1}`;
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    organizations: page,
    ...(rows.length > PAGE_SIZE && last
      ? { nextPageToken: writeToken({ people: last.people, id: last.id }) }
      : {}),
  };
}

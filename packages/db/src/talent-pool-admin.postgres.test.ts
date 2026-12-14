import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "./client.js";
import { listAdminOrganizations, listAdminPoolPeople } from "./talent-pool-admin.js";

// Temporary synthetic tables shadow the pool tables; never read real pool rows.
const enabled = process.env.VERIFY_DATABASE && process.env.DATABASE_URL;
const postgres = enabled ? describe.sequential : describe.skip;

const ACME = "00000000-0000-4000-8000-00000000000a";
const GLOBEX = "00000000-0000-4000-8000-00000000000b";
const STATE_U = "00000000-0000-4000-8000-00000000000c";

postgres("talent pool admin listings (PostgreSQL)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema: "pg_temp" }) });
    await pool.query(`
      CREATE TEMP TABLE recruiting_companies (LIKE public.recruiting_companies INCLUDING ALL);
      CREATE TEMP TABLE recruiting_pool_people (LIKE public.recruiting_pool_people INCLUDING ALL);
      CREATE TEMP TABLE recruiting_pool_organizations (LIKE public.recruiting_pool_organizations INCLUDING ALL);
      INSERT INTO recruiting_companies (id, "sourceId", name, industry) VALUES
        ('${ACME}', 'org:acme', 'Acme 100% AI', 'Robotics'),
        ('${GLOBEX}', 'org:globex', 'Globex', 'Semiconductors'),
        ('${STATE_U}', 'org:state', 'State University', NULL);
      -- 51 filler people, older than the two named ones, all at Globex.
      INSERT INTO recruiting_pool_people (id, "personKey", profile, "updatedAt")
      SELECT ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid, 'linkedin:/in/filler-' || n,
        '{"headline":"Analyst","experience":[{"title":"Analyst","company_name":"Globex"}],"education":[]}',
        timestamp '2026-12-01' + n * interval '1 minute'
      FROM generate_series(1, 51) n;
      INSERT INTO recruiting_pool_people (id, "personKey", profile, "updatedAt") VALUES
        ('00000000-0000-4000-9100-000000000001', 'linkedin:/in/ada', '{"headline":"Inference engineer",
          "experience":[{"title":"Intern","company_name":"Globex","is_current":false},
                        {"title":"Staff engineer","company_name":"Acme 100% AI","is_current":true}],
          "education":[{"school_name":"State University"},{"school_name":"State University"}]}',
          timestamp '2026-12-10'),
        ('00000000-0000-4000-9100-000000000002', 'crm:42', '{"headline":"Robotics lead",
          "experience":[{"title":"Lead","company_name":"Acme 100% AI"}],"education":[]}',
          timestamp '2026-12-09');
      INSERT INTO recruiting_pool_organizations ("personId", kind, position, "organizationId")
      SELECT id, 'job', 0, '${GLOBEX}'::uuid FROM recruiting_pool_people WHERE "personKey" LIKE 'linkedin:/in/filler-%';
      INSERT INTO recruiting_pool_organizations ("personId", kind, position, "organizationId") VALUES
        ('00000000-0000-4000-9100-000000000001', 'job', 0, '${GLOBEX}'),
        ('00000000-0000-4000-9100-000000000001', 'job', 1, '${ACME}'),
        ('00000000-0000-4000-9100-000000000001', 'school', 0, '${STATE_U}'),
        ('00000000-0000-4000-9100-000000000002', 'job', 0, '${ACME}');
    `);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("pages people newest first and shows each person's current job and schools", async () => {
    const first = await listAdminPoolPeople(prisma, {});
    expect(first.people).toHaveLength(50);
    expect(first.people[0]).toMatchObject({
      linkedinUrl: "https://www.linkedin.com/in/ada",
      headline: "Inference engineer",
      job: { title: "Staff engineer", company: "Acme 100% AI" },
      schools: ["State University"],
    });
    expect(first.people[1]).toMatchObject({ linkedinUrl: null, headline: "Robotics lead" });
    const second = await listAdminPoolPeople(prisma, { pageToken: first.nextPageToken });
    expect(second.people).toHaveLength(3);
    expect(second.nextPageToken).toBeUndefined();
    const ids = [...first.people, ...second.people].map((person) => person.id);
    expect(new Set(ids).size).toBe(53);
  });

  it("filters people by words and by organization", async () => {
    const words = await listAdminPoolPeople(prisma, { query: "inference" });
    expect(words.people.map((person) => person.linkedinUrl)).toEqual([
      "https://www.linkedin.com/in/ada",
    ]);
    const atAcme = await listAdminPoolPeople(prisma, { organizationId: ACME });
    expect(atAcme.people.map((person) => person.headline)).toEqual([
      "Inference engineer",
      "Robotics lead",
    ]);
  });

  it("lists companies and schools by how many pool people they have", async () => {
    const companies = await listAdminOrganizations(prisma, { kind: "company" });
    expect(companies.organizations.map((row) => [row.name, row.people])).toEqual([
      ["Globex", 52],
      ["Acme 100% AI", 2],
    ]);
    const schools = await listAdminOrganizations(prisma, { kind: "school" });
    expect(schools.organizations.map((row) => [row.name, row.people])).toEqual([
      ["State University", 1],
    ]);
    // A typed % is a literal character, and industry words match too.
    const percent = await listAdminOrganizations(prisma, { kind: "company", query: "100%" });
    expect(percent.organizations.map((row) => row.name)).toEqual(["Acme 100% AI"]);
    const industry = await listAdminOrganizations(prisma, {
      kind: "company",
      query: "semiconductors",
    });
    expect(industry.organizations.map((row) => row.name)).toEqual(["Globex"]);
  });
});

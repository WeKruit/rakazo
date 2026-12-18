import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "./client.js";
import { approveSignupWaitlist, listSignupWaitlist } from "./signup-waitlist.js";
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
      CREATE TEMP TABLE signup_waitlist (LIKE public.signup_waitlist INCLUDING ALL);
      INSERT INTO signup_waitlist (email, "requestedAt") VALUES
        ('second@example.test', timestamp '2026-12-02'),
        ('first@example.test', timestamp '2026-12-01');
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
      -- An overlapping employer name in a profile must not leak into the exact Acme list.
      UPDATE recruiting_pool_people
      SET profile = jsonb_set(profile, '{experience,0,company_name}', '"Acme 100% AI Labs"')
      WHERE "personKey" = 'linkedin:/in/filler-1';
      INSERT INTO recruiting_pool_people (id, "personKey", profile, "updatedAt") VALUES
        ('00000000-0000-4000-9100-000000000001', 'linkedin:/in/ada', '{"headline":"Inference engineer",
          "experience":[{"title":"Intern","company_name":"Globex","location":"Boston","is_current":false},
                        {"title":"Staff engineer","company_name":"Acme 100% AI","location":"Austin","is_current":true}],
          "education":[{"school_name":"State University"},{"school_name":"State University"}]}',
          timestamp '2026-12-10'),
        ('00000000-0000-4000-9100-000000000002', 'crm:42', '{"headline":"Robotics lead",
          "experience":[{"title":"Lead","company_name":"Acme 100% AI","location":"Toronto"}],"education":[]}',
          timestamp '2026-12-09');
      INSERT INTO recruiting_pool_organizations ("personId", kind, position, "organizationId")
      SELECT id, 'job', 0, '${GLOBEX}'::uuid FROM recruiting_pool_people WHERE "personKey" LIKE 'linkedin:/in/filler-%';
      INSERT INTO recruiting_pool_organizations ("personId", kind, position, "organizationId") VALUES
        ('00000000-0000-4000-9100-000000000001', 'job', 0, '${GLOBEX}'),
        ('00000000-0000-4000-9100-000000000001', 'job', 1, '${ACME}'),
        ('00000000-0000-4000-9100-000000000001', 'school', 0, '${STATE_U}'),
        ('00000000-0000-4000-9100-000000000001', 'school', 1, '${STATE_U}'),
        ('00000000-0000-4000-9100-000000000002', 'job', 0, '${ACME}');
    `);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("pages people newest first as Contacts rows with their current job and schools", async () => {
    const first = await listAdminPoolPeople(prisma, {});
    expect(first.items).toHaveLength(50);
    expect(first.total).toBe(53);
    expect(first.items[0]).toMatchObject({
      linkedinUrl: "https://www.linkedin.com/in/ada",
      title: "Staff engineer",
      company: "Acme 100% AI",
      school: "State University",
      roles: [],
    });
    expect(first.items[1]).toMatchObject({ linkedinUrl: null, title: "Lead" });
    const second = await listAdminPoolPeople(prisma, { cursor: first.nextCursor! });
    expect(second.items).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    const keys = [...first.items, ...second.items].map((person) => person.personKey);
    expect(new Set(keys).size).toBe(53);
  });

  it("filters people by words, company, school and job title", async () => {
    const words = await listAdminPoolPeople(prisma, { filters: { query: "inference" } });
    expect(words.items.map((person) => person.personKey)).toEqual(["linkedin:/in/ada"]);
    const atAcme = await listAdminPoolPeople(prisma, { filters: { company: "100%" } });
    expect(atAcme.items.map((person) => person.personKey)).toEqual([
      "linkedin:/in/ada",
      "crm:42",
      "linkedin:/in/filler-1",
    ]);
    expect(atAcme.total).toBe(3);
    const school = await listAdminPoolPeople(prisma, { filters: { school: "state" } });
    expect(school.items.map((person) => person.personKey)).toEqual(["linkedin:/in/ada"]);
    const title = await listAdminPoolPeople(prisma, { filters: { title: "staff" } });
    expect(title.items.map((person) => person.personKey)).toEqual(["linkedin:/in/ada"]);
  });

  it("drills into the exact organization and kind with the same distinct people and total", async () => {
    const organization = { kind: "company" as const, id: ACME };
    const first = await listAdminPoolPeople(prisma, { organization, limit: 1 });
    expect(first).toMatchObject({ total: 2, nextCursor: "1" });
    const second = await listAdminPoolPeople(prisma, { organization, cursor: first.nextCursor! });
    expect(second.items.map((row) => row.personKey)).toEqual(["crm:42"]);
    const school = await listAdminPoolPeople(prisma, {
      organization: { kind: "school", id: STATE_U },
    });
    expect(school.total).toBe(1);
    expect(school.items.map((row) => row.personKey)).toEqual(["linkedin:/in/ada"]);
    expect(
      (
        await listAdminPoolPeople(prisma, {
          organization: { kind: "company", id: STATE_U },
        })
      ).total,
    ).toBe(0);
    expect(
      (
        await listAdminPoolPeople(prisma, {
          organization,
          filters: { location: "Toronto" },
        })
      ).items.map((row) => row.personKey),
    ).toEqual(["crm:42"]);
  });

  it("finds the public profile and filters by the location shown in the row", async () => {
    const result = await listAdminPoolPeople(prisma, {
      filters: { query: "https://www.linkedin.com/in/ada/?trk=demo", location: "aust" },
    });
    expect(result.items.map((row) => row.personKey)).toEqual(["linkedin:/in/ada"]);
    expect((await listAdminPoolPeople(prisma, { filters: { location: "Boston" } })).total).toBe(0);
  });

  it("lists companies and schools by how many pool people they have", async () => {
    const companies = await listAdminOrganizations(prisma, { kind: "company" });
    expect(companies.items.map((row) => [row.name, row.people])).toEqual([
      ["Globex", 52],
      ["Acme 100% AI", 2],
    ]);
    expect(companies).toMatchObject({ total: 2, nextCursor: null });
    const firstOnly = await listAdminOrganizations(prisma, { kind: "company", limit: 1 });
    expect(firstOnly).toMatchObject({ total: 2, nextCursor: "1" });
    const schools = await listAdminOrganizations(prisma, { kind: "school" });
    expect(schools.items.map((row) => [row.name, row.people])).toEqual([["State University", 1]]);
    // A typed % is a literal character, and industry words match too.
    const percent = await listAdminOrganizations(prisma, { kind: "company", query: "100%" });
    expect(percent.items.map((row) => row.name)).toEqual(["Acme 100% AI"]);
    const industry = await listAdminOrganizations(prisma, {
      kind: "company",
      query: "semiconductors",
    });
    expect(industry.items.map((row) => row.name)).toEqual(["Globex"]);
  });

  it("lists the waitlist first come first served and approves an address once", async () => {
    expect(await listSignupWaitlist(prisma, { status: "waiting", limit: 1 })).toMatchObject({
      items: [{ email: "first@example.test", approvedAt: null }],
      total: 2,
      nextCursor: "1",
    });
    const approved = await approveSignupWaitlist(prisma, "Second@Example.test", "staff-1");
    expect(approved).toMatchObject({ approved: true, entry: { email: "second@example.test" } });
    expect(await approveSignupWaitlist(prisma, "second@example.test", "staff-2")).toEqual({
      ...approved,
      approved: false,
    });
    // An address that never joined is added already approved.
    expect(await approveSignupWaitlist(prisma, "direct@example.test", "staff-1")).toMatchObject({
      approved: true,
    });
    expect((await listSignupWaitlist(prisma, { status: "waiting" })).total).toBe(1);
    expect(
      (await listSignupWaitlist(prisma, { status: "approved" })).items.map((item) => item.email),
    ).toEqual(expect.arrayContaining(["second@example.test", "direct@example.test"]));
  });
});

import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startPoolPeople } from "../search/account-pool.js";
import { readNewCompanies } from "./company-reads.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("company reads (PostgreSQL)", () => {
  const suffix = crypto.randomUUID();
  const known = `https://exa.ai/library/organization/known-${suffix}`;
  const fresh = `https://exa.ai/library/organization/fresh-${suffix}`;
  const missing = `https://exa.ai/library/organization/missing-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    // Other tests' unread companies would join the batch; this test owns the unread set.
    await prisma.recruitingCompany.updateMany({ where: { readAt: null }, data: { readAt: new Date() } });
    await prisma.recruitingCompany.createMany({
      data: [
        { sourceId: known, name: "Known", description: "Already read.", readAt: new Date() },
        { sourceId: fresh, name: "Fresh" },
        { sourceId: missing, name: "Missing" },
      ],
    });
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.recruitingCompany.deleteMany({ where: { sourceId: { in: [known, fresh, missing] } } });
    await close();
  });

  it("reads each company once with its industry, website and what it does, never one already read", async () => {
    const asked: string[][] = [];
    const searched: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { urls?: string[]; query?: string };
      if (url.endsWith("/search")) {
        searched.push(body.query!);
        // The id had no page; the company found by its name has one.
        return Response.json({
          results: [{ id: "other-id", url: "https://missing.example/", summary: JSON.stringify({ industry: "Banking", website: "https://missing.example/", what_it_does: "Runs a bank." }) }],
          costDollars: { total: 0.008 },
        });
      }
      asked.push(body.urls!);
      return Response.json({
        results: body.urls!
          .filter((id) => id === fresh)
          .map((id) => ({
            id,
            url: "https://linkedin.com/company/fresh-pay",
            summary: JSON.stringify({ industry: "Financial Services", website: "https://fresh.example", what_it_does: "Fresh runs card payments." }),
          })),
        costDollars: { total: 0.002 },
      });
    });
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const deps = { prisma, jobs, fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test" };

    await expect(readNewCompanies(deps)).resolves.toMatchObject({ read: 2 });
    expect(asked.map((ids) => [...ids].sort())).toEqual([[fresh, missing].sort()]);
    expect(searched).toEqual(["Missing"]);
    const rows = await prisma.recruitingCompany.findMany({
      where: { sourceId: { in: [known, fresh, missing] } },
      orderBy: { name: "asc" },
      select: { name: true, linkedinUrl: true, website: true, industry: true, description: true, readAt: true },
    });
    expect(rows).toEqual([
      { name: "Fresh", linkedinUrl: "https://linkedin.com/company/fresh-pay", website: "https://fresh.example", industry: "Financial Services", description: "Fresh runs card payments.", readAt: expect.any(Date) },
      { name: "Known", linkedinUrl: null, website: null, industry: null, description: "Already read.", readAt: expect.any(Date) },
      { name: "Missing", linkedinUrl: null, website: "https://missing.example/", industry: "Banking", description: "Runs a bank.", readAt: expect.any(Date) },
    ]);
    // A partial batch does not ask for another, and a second run reads nothing.
    expect(jobs.enqueue).not.toHaveBeenCalled();
    await expect(readNewCompanies(deps)).resolves.toEqual({ read: 0, costUsd: 0 });
    expect(asked).toHaveLength(1);
  });

  it("finds a person by what their company does and gives the judge the company's facts", async () => {
    const userId = `company-owner-${suffix}`;
    const spaceId = `company-space-${suffix}`;
    const organizationId = `company-org-${suffix}`;
    await prisma.user.create({ data: { id: userId, name: "Owner", email: `${userId}@example.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
    try {
      // The profile never says "payments"; the company it worked at does.
      await prisma.recruitingSavedProfile.create({
        data: {
          spaceId, ownerUserId: userId, personKey: "linkedin:/in/rae", provider: "people_search",
          sourceEffectId: `found-rae-${suffix}`, fetchedAt: new Date(),
          profile: {
            headline: "Backend engineer",
            experience: [{ title: "Backend engineer", company_name: "Fresh", company_id: fresh }],
            education: [{ school_name: "Known", school_id: known, degree: "BS" }],
          },
        },
      });
      const fetch = vi.fn(async (_url: string, init: RequestInit) =>
        Response.json({
          results: (JSON.parse(String(init.body)) as { urls: string[] }).urls.map((url) => ({
            url, title: "Rae", text: "Backend engineer at Fresh.",
          })),
          costDollars: { total: 0.001 },
        }),
      );
      const criteria = vi.fn(async () => new Map());
      const found = await startPoolPeople(
        { prisma, fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test" },
        {
          query: "card payments",
          excluded: new Set(),
          limit: 5,
          judge: { criteria },
          questions: [{ id: "pay", statement: "Worked in payments" }],
        },
      );
      expect((await Promise.all(found.people)).map((person) => person.key)).toEqual(["linkedin:/in/rae"]);
      expect(criteria).toHaveBeenCalledWith(
        {
          profile:
            "Backend engineer at Fresh.\n\n## Companies\n- Fresh: Financial Services Fresh runs card payments.\n\n## Schools\n- Known: Already read.",
        },
        [{ id: "pay", statement: "Worked in payments" }],
      );
      // Every saved profile write keeps one pool copy per person, linked to its companies and schools.
      const pooled = await prisma.recruitingPoolPerson.findUnique({
        where: { personKey: "linkedin:/in/rae" },
        select: { organizations: { select: { kind: true, label: true }, orderBy: { kind: "asc" } } },
      });
      expect(pooled?.organizations).toEqual([
        { kind: "job", label: "Backend engineer" },
        { kind: "school", label: "BS" },
      ]);
    } finally {
      await prisma.recruitingPoolPerson.deleteMany({ where: { personKey: "linkedin:/in/rae" } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });
});

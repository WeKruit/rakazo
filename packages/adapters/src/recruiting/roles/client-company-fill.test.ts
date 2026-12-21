import { editRecruitingClientCompany, readRecruitingClientCompany } from "@rakazo/domain/crm";
import { describe, expect, it, vi } from "vitest";
import { fillClientCompanies } from "./client-company-fill.js";

describe("client companies with no website or industry yet", () => {
  it("get their empty fields from the company's own page, and the lookup's time either way", async () => {
    const createMany = vi.fn(async () => ({ count: 1 }));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      botSection: {
        findMany: vi.fn(async () => [
          {
            id: "a",
            name: "Hellyeah AI",
            spaceId: "s",
            userId: "u",
            // The role saved a description; the rest is empty.
            recruitingClientCompany: {
              website: null,
              industry: null,
              description: "Series A AI startup.",
              linkedinUrl: null,
            },
          },
          {
            id: "b",
            name: "Quillfern Robotics",
            spaceId: "s",
            userId: "u",
            recruitingClientCompany: null,
          },
        ]),
      },
      recruitingClientCompany: { createMany, updateMany },
    };
    const fetch = vi.fn(async (_url: string, init: { body: string }) => {
      const { query } = JSON.parse(init.body) as { query: string };
      const results =
        query === "Hellyeah AI"
          ? [
              {
                url: "https://www.linkedin.com/company/hellyeah-ai",
                summary: JSON.stringify({
                  name: "HellYeah",
                  industry: "AI software",
                  website: "https://hellyeah.ai",
                  what_it_does: "Builds AI agents for operations teams.",
                }),
              },
            ]
          : [
              {
                title: "Brindle Labs",
                url: "https://www.linkedin.com/company/brindle-labs",
                summary: JSON.stringify({
                  name: "Brindle Labs",
                  industry: "Market Research",
                  website: "https://brindlelabs.com/",
                }),
              },
            ];
      return new Response(JSON.stringify({ results, costDollars: { total: 0.008 } }));
    });
    const now = new Date("2026-12-20T00:00:00Z");
    const result = await fillClientCompanies(
      { prisma: prisma as never, fetch: fetch as never, apiKey: "k" },
      20,
      now,
    );
    expect(result).toEqual({ filled: 1, looked: 2, costUsd: 0.016 });
    // Only the empty fields; the saved description stays.
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        sectionId: "a",
        website: null,
        industry: null,
        linkedinUrl: null,
        description: "Series A AI startup.",
        lookedUpAt: null,
      },
      data: {
        website: "https://hellyeah.ai",
        industry: "AI software",
        linkedinUrl: "https://www.linkedin.com/company/hellyeah-ai",
        lookedUpAt: now,
      },
    });
    expect(createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: {
        sectionId: "b",
        spaceId: "s",
        userId: "u",
        website: null,
        industry: null,
        description: null,
        linkedinUrl: null,
        lookedUpAt: now,
      },
    });
  });
});

it("reads only supplied company pages, without matching another company by name or position", async () => {
  const page = "https://www.linkedin.com/company/fiction-labs";
  const missing = "https://www.linkedin.com/company/fiction-east";
  const failed = "https://www.linkedin.com/company/fiction-west";
  const sections = [`${page}/home/?trk=1`, missing, page, failed].map((linkedinUrl, i) => ({
    id: String(i),
    name: "Fiction",
    spaceId: "s",
    userId: "u",
    recruitingClientCompany: {
      website: "https://recruiter.example.org",
      industry: null,
      description: "From recruiter",
      linkedinUrl,
    },
  }));
  const updateMany = vi.fn(async (_input: { data: unknown }) => ({ count: 1 }));
  const prisma = {
    botSection: { findMany: async () => sections },
    recruitingClientCompany: { updateMany },
  };
  const fetch = vi.fn(async (_url: string, _init: { body: string }) =>
    Response.json({
      results: [
        {
          id: missing,
          url: "https://linkedin.com/company/fiction-north",
          summary: JSON.stringify({ name: "Fiction", industry: "Wrong" }),
        },
        {
          id: failed,
          url: "https://linkedin.com/company/fiction-west",
          summary: { industry: "Unavailable" },
        },
        {
          url: "https://linkedin.com/company/Fiction-Labs/",
          summary: {
            name: "Independent Studio",
            website: "https://provider.example.org",
            industry: "Design",
            what_it_does: "From provider",
          },
        },
      ],
      statuses: [
        { id: page, status: "success" },
        { id: failed, status: "error", error: { tag: "CRAWL_TIMEOUT" } },
      ],
      costDollars: { total: 0.006 },
    }),
  );
  const now = new Date();
  const result = await fillClientCompanies(
    { prisma: prisma as never, fetch: fetch as never, apiKey: "k" },
    20,
    now,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![0]).toMatch(/\/contents$/);
  expect(JSON.parse(fetch.mock.calls[0]![1].body).urls).toEqual([page, missing, failed]);
  expect(result).toEqual({ filled: 2, looked: 4, costUsd: 0.006 });
  expect(updateMany.mock.calls.map(([call]) => call.data)).toEqual([
    { industry: "Design", lookedUpAt: now },
    { lookedUpAt: now },
    { industry: "Design", lookedUpAt: now },
    { lookedUpAt: now },
  ]);
});

it("keeps an exact company page's structured description when its summary is absent or malformed", async () => {
  const pages = ["first", "second", "third", "fourth", "fifth"].map(
    (slug) => `https://www.linkedin.com/company/${slug}`,
  );
  const sections = pages.map((url, index) => ({
    id: String(index),
    name: "Similar name",
    recruitingClientCompany: { linkedinUrl: `${url}/home/`, description: null, website: null, industry: null },
  }));
  const updateMany = vi.fn(async (_input: { data: unknown }) => ({ count: 1 }));
  const prisma = {
    botSection: { findMany: async () => sections },
    recruitingClientCompany: { updateMany },
  };
  const company = (description: string) => ({ type: "company", version: 2, properties: { description } });
  const fetch = vi.fn(async () => Response.json({
    results: [
      { url: pages[1], entities: [company("Second company.")], summary: "Not JSON" },
      { url: pages[0], entities: [company("First company.")] },
      { url: pages[2], entities: [company("One"), company("Two")] },
      { url: pages[3], entities: [company("Failed page.")] },
      { url: pages[4], entities: [company("Other copy.")], summary: { what_it_does: "Summary." } },
    ],
    statuses: [{ id: pages[3], status: "error" }],
  }));
  const now = new Date();
  const result = await fillClientCompanies({ prisma: prisma as never, fetch, apiKey: "k" }, 20, now);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(updateMany.mock.calls.map(([call]) => call.data)).toEqual([
    { description: "First company.", lookedUpAt: now },
    { description: "Second company.", lookedUpAt: now },
    { lookedUpAt: now },
    { lookedUpAt: now },
    { description: "Summary.", lookedUpAt: now },
  ]);
  expect(result.filled).toBe(3);
});

const actor = { userId: "u", spaceId: "s", email: "user@example.com", isDeploymentOwner: false };

it("reads a known client by its company page without changing another site's /home path", async () => {
  const findMany = vi.fn(
    async (_query: { where: { OR: [{ linkedinUrl: { in: string[] } }] } }) => [],
  );
  const read = (linkedinUrl: string | null, website: string) =>
    readRecruitingClientCompany(
      {
        botSection: { findFirst: async () => ({ id: "a", name: "Example" }), count: async () => 0 },
        recruitingClientCompany: {
          findFirst: async () => ({ linkedinUrl, website, updatedAt: new Date() }),
        },
        recruitingCompany: { findMany },
      } as never,
      actor,
      "a",
    );
  const supplied = "https://linkedin.com/company/Example-Co/home/?ref=abc";
  expect((await read(supplied, "https://other.example/home")).linkedinUrl).toBe(supplied);
  await read(null, "https://other.example/home");
  const [linked, other] = findMany.mock.calls.map(([query]) => query.where.OR[0].linkedinUrl.in);
  expect(linked).toContain("https://www.linkedin.com/company/example-co");
  expect(linked).not.toContain("https://other.example/home");
  expect(other).toContain("https://other.example/home");
  expect(other).not.toContain("https://other.example");
});

it("only reopens a missed lookup after the recruiter supplies a different company page", async () => {
  const previous = {
    linkedinUrl: "https://linkedin.com/company/example-co",
    lookedUpAt: new Date(),
    updatedAt: new Date(),
  };
  const upsert = vi.fn(async (_query: { update: unknown }) => ({}));
  const prisma = {
    botSection: {
      findFirst: async () => ({ id: "a", name: "Example" }),
      count: async () => 0,
    },
    recruitingClientCompany: { findFirst: async () => previous, upsert },
    recruitingCompany: { findMany: async () => [] },
  };
  const edit = (linkedinUrl: string) =>
    editRecruitingClientCompany(prisma as never, actor, {
      sectionId: "a",
      change: { linkedinUrl },
    });
  const same = "https://www.linkedin.com/company/EXAMPLE-co/home/?trk=ref";
  const different = "https://www.linkedin.com/company/example-studio/home/";
  await edit(same);
  await edit(different);
  expect(upsert.mock.calls.map(([query]) => query.update)).toEqual([
    { linkedinUrl: same },
    { linkedinUrl: different, lookedUpAt: null },
  ]);
});

it("cannot mark the corrected page as read when the prior lookup completes", async () => {
  const original = "https://www.linkedin.com/company/example-one";
  const corrected = "https://www.linkedin.com/company/example-two";
  const section = {
    id: "a",
    name: "Example",
    recruitingClientCompany: {
      linkedinUrl: original,
      website: null,
      description: null,
      industry: null,
    },
  };
  const current = { ...section.recruitingClientCompany, lookedUpAt: null };
  const prisma = {
    botSection: { findMany: async () => [section] },
    recruitingClientCompany: {
      updateMany: async ({ where, data }: { where: { linkedinUrl?: string }; data: object }) => {
        if (where.linkedinUrl !== undefined && where.linkedinUrl !== current.linkedinUrl)
          return { count: 0 };
        Object.assign(current, data);
        return { count: 1 };
      },
    },
  };
  const fetch = async () => {
    current.linkedinUrl = corrected;
    return Response.json({ results: [{ url: original, summary: { industry: "Automotive" } }] });
  };
  const result = await fillClientCompanies({ prisma: prisma as never, fetch, apiKey: "k" });
  expect(result.filled).toBe(0);
  expect(current).toMatchObject({ linkedinUrl: corrected, industry: null, lookedUpAt: null });
});

it("uses verified company descriptions without accepting domain prefixes or non-web links", async () => {
  const rows = [
    { title: "Acorn Labs", summary: { name: "Acorn Labs", website: "https://acornlabs.test", industry: "Wrong" } },
    { title: "Maple | LinkedIn", entities: [{ type: "company", properties: { description: "Makes sensors." } }] },
    { title: "Oak", summary: { website: "javascript:alert(1)", industry: "Design" } },
    { title: "银河 AI", summary: { industry: "Wrong" } },
  ];
  const sections = ["Acorn", "Maple", "Oak", "星河 AI"].map(name => ({
    id: name, name, spaceId: "s", userId: "u", recruitingClientCompany: null,
  }));
  const createMany = vi.fn(async (_input: { data: unknown }) => ({ count: 1 }));
  const prisma = { botSection: { findMany: async () => sections }, recruitingClientCompany: { createMany } };
  const fetch = vi.fn(async () => {
    const row = rows.shift()!;
    return Response.json({ results: [{ ...row, url: "https://www.linkedin.com/company/" + row.title.split(" ")[0] }] });
  });
  await fillClientCompanies({ prisma: prisma as never, fetch, apiKey: "k" });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect.soft(createMany.mock.calls[0]![0].data).toMatchObject({ website: null, industry: null, linkedinUrl: null });
  expect.soft(createMany.mock.calls[1]![0].data).toMatchObject({ description: "Makes sensors." });
  expect.soft(createMany.mock.calls[2]![0].data).toMatchObject({ website: null, industry: "Design" });
  expect(createMany.mock.calls[3]![0].data).toMatchObject({ industry: null });
});

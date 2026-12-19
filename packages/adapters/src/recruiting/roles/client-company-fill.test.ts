import { describe, expect, it, vi } from "vitest";
import { fillClientCompanies } from "./client-company-fill.js";

describe("client companies with no website or industry yet", () => {
  it("get their empty fields from the company's own page, once per worker start", async () => {
    const create = vi.fn(async () => ({}));
    const update = vi.fn(async () => ({}));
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
      recruitingClientCompany: { create, update },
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
    const tried = new Set<string>();
    const result = await fillClientCompanies(
      { prisma: prisma as never, fetch: fetch as never, apiKey: "k" },
      20,
      tried,
    );
    expect(result).toEqual({ filled: 1, looked: 2, costUsd: 0.016 });
    // Only the empty fields; the saved description stays.
    expect(update).toHaveBeenCalledWith({
      where: { sectionId: "a" },
      data: {
        website: "https://hellyeah.ai",
        industry: "AI software",
        linkedinUrl: "https://www.linkedin.com/company/hellyeah-ai",
      },
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        sectionId: "b",
        spaceId: "s",
        userId: "u",
        website: null,
        industry: null,
        description: null,
        linkedinUrl: null,
      },
    });
    expect([...tried]).toEqual(["a", "b"]);
    await fillClientCompanies(
      { prisma: prisma as never, fetch: fetch as never, apiKey: "k" },
      20,
      tried,
    );
    expect(prisma.botSection.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { notIn: ["a", "b"] } }) }),
    );
  });
});

import { describe, expect, it, vi } from "vitest";
import { fillClientCompanies } from "./client-company-fill.js";

describe("client companies filed with nothing known", () => {
  it("are looked up once by name; one the search does not know gets an empty record", async () => {
    const create = vi.fn(async () => ({}));
    const prisma = {
      botSection: {
        findMany: vi.fn(async () => [
          { id: "a", name: "Hellyeah AI", spaceId: "s", userId: "u" },
          { id: "b", name: "Quillfern Robotics", spaceId: "s", userId: "u" },
        ]),
      },
      recruitingClientCompany: { create },
    };
    const fetch = vi.fn(async (_url: string, init: { body: string }) => {
      const { query } = JSON.parse(init.body) as { query: string };
      const results =
        query === "Hellyeah AI"
          ? [
              {
                url: "https://www.linkedin.com/company/hellyeah-ai",
                summary: JSON.stringify({
                  name: "Hellyeah AI",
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
    const result = await fillClientCompanies({
      prisma: prisma as never,
      fetch: fetch as never,
      apiKey: "k",
    });
    expect(result).toEqual({ filled: 1, looked: 2, costUsd: 0.016 });
    expect(create).toHaveBeenCalledWith({
      data: {
        sectionId: "a",
        spaceId: "s",
        userId: "u",
        website: "https://hellyeah.ai",
        industry: "AI software",
        description: "Builds AI agents for operations teams.",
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
    expect(prisma.botSection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { recruitingClientCompany: null, groups: { some: {} } } }),
    );
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecruitingWorkspace: vi.fn(),
  recruitingRoleClientSection: vi.fn(),
  readRecruitingClientCompany: vi.fn(),
}));
vi.mock("@rakazo/db", () => db);

const { factSourceRefusal, requireFactSources } = await import("./email-fact-sources.js");

const context = { runId: "run", spaceId: "space", userId: "user" };
function prismaWith(recruiterSaid: string) {
  return {
    run: { findFirst: vi.fn(async () => ({ threadId: "thread" })) },
    message: {
      findMany: vi.fn(async ({ where }: { where: { botId?: null } }) =>
        where.botId === null
          ? []
          : [
              {
                blocks: [{ kind: "text", text: recruiterSaid }],
                threadId: "thread",
                thread: { spaceId: "space", userId: "user" },
              },
            ],
      ),
    },
  } as never;
}

describe("facts in a candidate email", () => {
  beforeEach(() => {
    db.getRecruitingWorkspace.mockResolvedValue({
      role: { id: "role", title: "Front Desk Supervisor" },
      revision: { brief: { location: "Atlanta, onsite", salary_range: "$55k–$65k" } },
    });
    db.recruitingRoleClientSection.mockResolvedValue("section");
    db.readRecruitingClientCompany.mockResolvedValue({
      name: "Northwind",
      description: "A boutique hotel group",
    });
  });

  it("go out only when each quote is in the record it names", async () => {
    const prisma = prismaWith("Pay is negotiable and the team is five people");
    const sourced = [
      { claim: "Based in Atlanta", source: "role" as const, quote: "Atlanta,   ONSITE" },
      {
        claim: "A boutique hotel group",
        source: "company" as const,
        quote: "boutique hotel group",
      },
      { claim: "A team of five", source: "recruiter" as const, quote: "the team is five people" },
    ];
    expect(await factSourceRefusal(prisma, context, sourced)).toBeNull();
    // Stage 12-19: a role-wide email said "Your background in recruiting operations stood out".
    const invented = [
      {
        claim: "Your background stood out",
        source: "recruiter" as const,
        quote: "background in recruiting operations",
      },
      { claim: "Remote friendly", source: "role" as const, quote: "remote" },
    ];
    const refusal = await factSourceRefusal(prisma, context, invented);
    expect(refusal).toContain("background in recruiting operations");
    expect(refusal).toContain("not in the role's brief");
  });

  it("are required from an agent and not from the recruiter's own page", async () => {
    const prisma = prismaWith("");
    await expect(requireFactSources(prisma, context, undefined)).rejects.toThrow("facts");
    await expect(
      requireFactSources(prisma, { ...context, recruiterWrittenEmails: true }, undefined),
    ).resolves.toBeUndefined();
  });
});

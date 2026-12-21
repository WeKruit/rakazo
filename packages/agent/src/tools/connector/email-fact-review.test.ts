import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecruitingWorkspace: vi.fn(),
  recruitingRoleClientSection: vi.fn(),
  readRecruitingClientCompany: vi.fn(),
}));
vi.mock("@rakazo/domain/roles", () => ({ getRecruitingWorkspace: db.getRecruitingWorkspace }));
vi.mock("@rakazo/domain/crm", () => ({
  readRecruitingClientCompany: db.readRecruitingClientCompany,
  recruitingRoleClientSection: db.recruitingRoleClientSection,
}));

const { emailFactFindings } = await import("./email-fact-review.js");

const call = {
  operationId: "run",
  scope: { spaceId: "space", userId: "user", threadId: "thread", botId: "bot", roleId: "role" },
} as never;
const prisma = {
  message: {
    findMany: vi.fn(async ({ where }: { where: { botId?: null } }) =>
      where.botId === null
        ? []
        : [
            {
              blocks: [{ kind: "text", text: "Pay is negotiable" }],
              threadId: "thread",
              thread: { spaceId: "space", userId: "user" },
            },
          ],
    ),
  },
} as never;
// Stage 12-19: a role-wide email told every recipient their background stood out.
const steps = [
  { subject: "Front Desk Supervisor | Atlanta", body: "Hi Ada,\n\nYour background stood out." },
  { subject: "", body: "Hi Ada,\n\nCircling back." },
];

describe("a candidate email's facts before its card", () => {
  beforeEach(() => {
    db.getRecruitingWorkspace.mockResolvedValue({
      role: { id: "role", title: "Front Desk Supervisor" },
      revision: { brief: { location: "Atlanta" } },
    });
    db.recruitingRoleClientSection.mockResolvedValue(null);
  });

  it("names the sentences no record states, as a fact for the role", async () => {
    // Email 1 is doubted; of its sentences only the invented one is unsupported.
    const yesAll = vi.fn(
      async (questions: Record<string, string>, state: Record<string, unknown>) =>
        "emails" in state
          ? new Map([
              ["0", 0.92],
              ["1", 0.04],
            ])
          : new Map(
              Object.keys(questions).map((id) => [
                id,
                (state.sentences as { text: string }[])[Number(id)]!.text ===
                "Your background stood out."
                  ? 0.9
                  : 0.1,
              ]),
            ),
    );
    const judge = { resolve: async () => ({ yes: vi.fn(), yesAll }) };
    expect(await emailFactFindings({ prisma, judge }, call, steps)).toEqual({
      noRecordFor: ["Your background stood out."],
    });
    const [, state] = yesAll.mock.calls[0] as unknown as [
      unknown,
      { records: Record<string, string> },
    ];
    expect(state.records.role).toContain("Atlanta");
    expect(state.records.recruiterWords).toContain("Pay is negotiable");
    // Nothing doubted: no sentence is asked about, nothing reported.
    yesAll.mockClear();
    yesAll.mockResolvedValueOnce(
      new Map([
        ["0", 0.1],
        ["1", 0.1],
      ]),
    );
    expect(await emailFactFindings({ prisma, judge }, call, steps)).toBeUndefined();
    expect(yesAll).toHaveBeenCalledTimes(1);
  });

  it("says so when the judge cannot answer", async () => {
    const silent = { resolve: async () => undefined };
    expect(await emailFactFindings({ prisma, judge: silent }, call, steps)).toEqual({
      factCheck: "not run",
    });
  });
});

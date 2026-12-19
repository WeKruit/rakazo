import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecruitingWorkspace: vi.fn(),
  recruitingRoleClientSection: vi.fn(),
  readRecruitingClientCompany: vi.fn(),
}));
vi.mock("@rakazo/db", () => db);

const { reviewEmailFacts } = await import("./email-fact-review.js");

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
const display = {
  instantlyTest: {
    from: "Maya Chen",
    to: ["me@x.test"],
    emails: [
      { step: 1, subject: "[Test] Front Desk Supervisor | Atlanta", body: "Hi Ada,\n\nYour background stood out." },
      { step: 2, subject: "[Test] Re: Front Desk Supervisor | Atlanta", body: "Hi Ada,\n\nCircling back." },
    ],
  },
};

describe("a candidate email's facts before its card", () => {
  beforeEach(() => {
    db.getRecruitingWorkspace.mockResolvedValue({
      role: { id: "role", title: "Front Desk Supervisor" },
      revision: { brief: { location: "Atlanta" } },
    });
    db.recruitingRoleClientSection.mockResolvedValue(null);
  });

  it("are read by the judge beside the role's records, and an unsupported email has no card", async () => {
    const yesAll = vi.fn(async () => new Map([["0", 0.92], ["1", 0.04]]));
    const judge = { resolve: async () => ({ yes: vi.fn(), yesAll }) };
    const refusal = await reviewEmailFacts(
      { prisma, judge },
      call,
      "native_instantly_send_test_email",
      display,
    );
    expect(refusal).toContain("[Test] Front Desk Supervisor | Atlanta");
    expect(refusal).not.toContain("Re: Front Desk");
    const [, state] = yesAll.mock.calls[0] as unknown as [unknown, { records: Record<string, string> }];
    expect(state.records.role).toContain("Atlanta");
    expect(state.records.recruiterWords).toContain("Pay is negotiable");
    yesAll.mockResolvedValueOnce(new Map([["0", 0.1], ["1", 0.1]]));
    expect(
      await reviewEmailFacts({ prisma, judge }, call, "native_instantly_send_test_email", display),
    ).toBeUndefined();
  });

  it("stop the card when the check cannot answer, and leave other sends alone", async () => {
    const silent = { resolve: async () => undefined };
    expect(
      await reviewEmailFacts({ prisma, judge: silent }, call, "native_instantly_send_test_email", display),
    ).toContain("could not run");
    expect(
      await reviewEmailFacts({ prisma, judge: silent }, call, "native_instantly_reply_to_email", display),
    ).toBeUndefined();
  });
});

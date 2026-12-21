import { RecruitingFeedbackInputSchema } from "@rakazo/contracts";
import { recruitingToolText } from "@rakazo/agent/tools/recruiting/definition";
import { parseConnectorToolArgs } from "./lazy-tool-catalog.js";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  feedbackSaveRefused,
  filledRecruitingFeedbackArgs as fillFeedback,
  recruitingFeedbackRole,
} from "@rakazo/agent/tools/recruiting/feedback";
import { recruitingFeedbackInputError } from "./recruiting-feedback.js";

const people = [
  { candidateKey: "linkedin:/in/jane-doe-1a2b", name: "Jane Doe" },
  { candidateKey: "linkedin:/in/sam-lee-77", name: "Sam Lee" },
];

const filledRecruitingFeedbackArgs = (
  db: Parameters<typeof fillFeedback>[0],
  roleId: string,
  args: Record<string, unknown>,
) =>
  fillFeedback(
    db,
    { userId: "user", spaceId: "space", email: "test@example.test", isDeploymentOwner: false },
    roleId,
    args,
  );

function prisma() {
  const saved = new Set(people.map((person) => person.candidateKey));
  return {
    recruitingRole: { findUnique: vi.fn(async () => ({ revision: 4 })) },
    recruitingCalibrationRound: {
      findFirst: vi.fn(async () => ({ candidateKeys: people.map((p) => p.candidateKey) })),
    },
    recruitingCandidate: {
      findMany: vi.fn(async (args: { where: { candidateKey?: { in?: string[] } } }) =>
        (args.where.candidateKey?.in ?? [])
          .filter((key) => saved.has(key))
          .map((candidateKey) => ({ candidateKey })),
      ),
    },
    recruitingCandidateOccurrence: { findMany: vi.fn(async () => people) },
    message: {
      findMany: vi.fn(async () => [{ id: "role-copy", clientNonce: "start-role:sdk-source:m-1" }]),
    },
  } as unknown as Parameters<typeof filledRecruitingFeedbackArgs>[0];
}

const intent = { basis: "direct", quote: "Jane 和 Sam 不太合适，多找带过 50 人团队的。" };

describe("recruiting_feedback arguments", () => {
  it("admits a scoped decision through the tool and validates the enriched write without replacing explicit revisions", async () => {
    const schema = JSON.parse(JSON.stringify(recruitingToolText("recruiting_feedback").parameters));
    const candidateKey = people[0]!.candidateKey;
    const input = parseConnectorToolArgs(schema, { operation: "pass", candidateKeys: [candidateKey], intent });
    expect(input.target).toBe("candidate");
    expect(RecruitingFeedbackInputSchema.safeParse(input).success).toBe(false);
    const { args } = await filledRecruitingFeedbackArgs(prisma(), "role-1", input);
    expect(RecruitingFeedbackInputSchema.parse(args)).toMatchObject({
      roleId: "role-1", expectedRoleRevision: 4, summary: intent.quote, sourceRefs: [],
      candidateRevisions: [{ candidateKey, expectedRevision: 0 }],
    });
    const stale = { ...input, expectedRoleRevision: 2, candidateRevisions: [{ candidateKey, expectedRevision: 9 }] };
    expect((await filledRecruitingFeedbackArgs(prisma(), "role-1", stale)).args).toMatchObject(stale);
    expect((await filledRecruitingFeedbackArgs(prisma(), "role-1", { ...input, roleId: "role-2" })).error).toMatch(/role/);
  });

  it("fills feedback from Kruit's conversation for the recruiter's own role it names", async () => {
    // Branch fd5e4705 (st4): six main-chat calls were refused for a missing role revision.
    const findFirst = vi.fn(async (query: { where: { id: string; userId: string } }) =>
      query.where.id === "role-1" && query.where.userId === "user-1" ? { id: "role-1" } : null,
    );
    const roles = { recruitingRole: { findFirst } } as never;
    const input = { activeRoleId: null, spaceId: "space-1", userId: "user-1" };
    expect(await recruitingFeedbackRole(roles, { ...input, args: { roleId: "role-1" } })).toBe(
      "role-1",
    );
    expect(
      await recruitingFeedbackRole(roles, {
        ...input,
        userId: "other",
        args: { roleId: "role-1" },
      }),
    ).toBeUndefined();
    expect(await recruitingFeedbackRole(roles, { ...input, args: {} })).toBeUndefined();
    expect(
      await recruitingFeedbackRole(roles, {
        ...input,
        activeRoleId: "role-2",
        args: { roleId: "x" },
      }),
    ).toBe("role-2");
  });

  it("stamps each read source with the server's read time (big-ask round F 12-09)", async () => {
    // Every feedback save was refused for a missing sourceRefs[].readAt, so nothing was recorded.
    const message = {
      id: "msg",
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: "m-1", locator: "message" },
      readState: "read",
    };
    const { args } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
      target: "round",
      operation: "scope",
      intent,
      sourceRefs: [message, { ...message, id: "gap", readState: "unread", readAt: null }],
    });
    const [read, unread] = args.sourceRefs as { readAt: string | null; anchor: { messageId: string } }[];
    expect(Number.isNaN(Date.parse(read?.readAt ?? ""))).toBe(false);
    // Kruit's forwarded message id is cited as the role's own copy (round H 12-09).
    expect(read?.anchor.messageId).toBe("role-copy");
    expect(unread?.readAt).toBeNull();
  });

  it("fills the role, revision and sources while preserving the agent's chosen round operation", async () => {
    const { args, error } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
      target: "round",
      operation: "review",
      intent,
    });
    expect(error).toBeUndefined();
    expect(args).toEqual({
      target: "round",
      operation: "review",
      intent,
      roleId: "role-1",
      expectedRoleRevision: 4,
      sourceRefs: [],
      summary: intent.quote,
    });
    expect(RecruitingFeedbackInputSchema.safeParse(args).success).toBe(false);
    expect(RecruitingFeedbackInputSchema.safeParse({ ...args, operation: "scope" }).success).toBe(
      true,
    );
  });

  it("reads expectedRevision on role feedback as the role's revision, and keeps it on a preference", async () => {
    // Branch 1ae3a9c3 (fosp3): three identical candidate calls refused for expectedRevision.
    const { args } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
      target: "candidate",
      operation: "review",
      fit: "not_fit",
      expectedRevision: 3,
      candidateKeys: [people[0]!.candidateKey],
      intent,
    });
    expect(args).toMatchObject({
      expectedRoleRevision: 3,
      candidateKeys: [people[0]?.candidateKey],
    });
    expect(args).not.toHaveProperty("expectedRevision");
    expect(RecruitingFeedbackInputSchema.safeParse(args).success).toBe(true);
    const preference = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
      target: "preference",
      expectedRevision: 2,
    });
    expect(preference.args).toMatchObject({ expectedRevision: 2 });
  });

  it("accepts a saved key and the exact profile URL belonging to the other selected candidate", async () => {
    const { args, error } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
      target: "candidate",
      operation: "review",
      candidateKeys: [people[0]!.candidateKey, "https://www.linkedin.com/in/sam-lee-77/"],
      intent,
      summary: "Not a fit",
    });
    expect(error).toBeUndefined();
    expect(args.candidateKeys).toEqual(people.map((person) => person.candidateKey));
  });

  it("leaves unsupported candidate verdicts for the agent to correct", async () => {
    for (const given of [
      { operation: "review", fit: "Not a fit" },
      { operation: "rejected" },
      { operation: "review", fit: "good" },
    ] as const) {
      const { args, error } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
        target: "candidate",
        candidateKeys: [people[0]!.candidateKey],
        intent,
        ...given,
      });
      expect(error).toBeUndefined();
      expect(args).toMatchObject(given);
      expect(RecruitingFeedbackInputSchema.safeParse(args).success).toBe(false);
    }
    expect(
      RecruitingFeedbackInputSchema.safeParse({
        target: "candidate",
        operation: "pass",
        fit: "not_fit",
        roleId: "role-1",
        expectedRoleRevision: 4,
        candidateKeys: [people[0]!.candidateKey],
        candidateRevisions: [{ candidateKey: people[0]!.candidateKey, expectedRevision: 0 }],
        summary: "x",
        intent,
        sourceRefs: [],
      }).success,
    ).toBe(false);
  });

  it("returns saved names and keys for the agent to choose when a key is missing or inexact", async () => {
    for (const candidateKeys of [
      ["Pat Kim"],
      ["Jane Doe"],
      ["linkedin:/in/jane-doe-placeholder"],
      ["linkedin:/in/same-lee-77"],
      undefined,
    ]) {
      const { error } = await filledRecruitingFeedbackArgs(prisma(), "role-1", {
        target: "candidate",
        operation: "review",
        intent,
        ...(candidateKeys ? { candidateKeys } : {}),
      });
      expect(error).toMatch(/^Not recorded: nothing was saved\. /);
      expect(error).toContain("Jane Doe = linkedin:/in/jane-doe-1a2b");
      expect(error).toContain('target "round" with operation "scope"');
      if (candidateKeys) expect(error).toContain(JSON.stringify(candidateKeys[0]));
    }
  });

  it("explains a rejected call in plain words", () => {
    const parsed = RecruitingFeedbackInputSchema.safeParse({
      target: "round",
      operation: "approve-ish",
      roleId: "role-1",
      expectedRoleRevision: 1,
      summary: "x",
      intent,
      sourceRefs: [],
    });
    expect(parsed.success).toBe(false);
    const text = recruitingFeedbackInputError(parsed.error!);
    expect(text).toMatch(/^Not recorded: nothing was saved/);
    expect(text).toContain("operation:");
    expect(text).toContain('"round" with operation "scope"');
    expect(text).not.toContain('"code"');
  });
});

describe("feedbackSaveRefused", () => {
  it("names every field to check when the refusal gives no reason", () => {
    const text = feedbackSaveRefused(new IsolationError());
    expect(text).toContain("sourceRefs");
    expect(text).toContain("roleId");
    expect(text).toContain("resolve");
    expect(text).not.toContain("Resource not found");
    expect(feedbackSaveRefused(new IsolationError("Reload the saved person."))).toContain("Reload the saved person.");
  });
});

import type { AdapterContext } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeRecruitingFeedback } from "./recruiting-feedback.js";

const db = vi.hoisted(() => ({ readContext: vi.fn(), decision: vi.fn() }));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  readRecruitingFeedbackContext: db.readContext,
  executeNativeRecruitingCandidateDecision: db.decision,
}));
const actor: Actor = {
  spaceId: "space",
  userId: "user",
  email: "user@example.test",
  isDeploymentOwner: false,
};
const trusted = { actor, runId: "run", sourceMessageId: "human" };
const context: AdapterContext = {
  spaceId: actor.spaceId,
  userId: actor.userId,
  botId: "bot",
  runId: "run",
  operationId: "run",
  traceId: "run",
  signal: new AbortController().signal,
};
const intent = { basis: "direct", quote: "Always show the complete prompt" } as const;
const source = {
  id: "human-message:human",
  kind: "original_material",
  anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
  readState: "read",
  readAt: "2026-10-15T00:00:00.000Z",
  quote: intent.quote,
};
const workspace = {
  role: { id: "role", sourceThreadId: "earlier-role-thread" },
  revision: { id: "role-revision", revision: 1 },
};
const roundScope = {
  target: "round",
  operation: "scope",
  roleId: "role",
  expectedRoleRevision: 1,
  summary: intent.quote,
  intent,
  sourceRefs: [],
} as const;

function fixture(roleTitle?: string) {
  return {
    deps: {
      prisma: {
        thread: {
          findUnique: vi.fn(async () => ({
            activeRecruitingRole: roleTitle ? { title: roleTitle } : null,
          })),
        },
        recruitingCandidateOccurrence: { findMany: vi.fn(async () => []) },
        recruitingAssessment: { findMany: vi.fn(async () => []) },
      } as unknown as PrismaClient,
    },
  };
}

describe("recruiting feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.readContext.mockResolvedValue({
      source,
      workspace,
      threadId: "actual-run-thread",
      botId: "bot",
    });
  });

  it("uses the shared atomic candidate decision with trusted runtime and lease", async () => {
    const f = fixture();
    const feedback = {
      target: "candidate",
      operation: "hold",
      roleId: "role",
      expectedRoleRevision: 1,
      candidateKeys: ["avery"],
      candidateRevisions: [{ candidateKey: "avery", expectedRevision: 2 }],
      summary: "Pause consideration",
      intent,
      sourceRefs: [],
    };
    const mutation = {
      effectId: "effect",
      effectRequest: feedback,
      threadId: "thread",
    };
    db.decision.mockResolvedValue({ feedback, source, workspace, status: "recorded" });
    await expect(
      executeRecruitingFeedback(f.deps, trusted, feedback, context, { mutation }),
    ).resolves.toMatchObject({ status: "recorded" });
    expect(db.decision).toHaveBeenCalledExactlyOnceWith(
      f.deps.prisma,
      actor,
      { ...mutation, runId: trusted.runId, sourceMessageId: trusted.sourceMessageId, botId: "bot" },
      feedback,
    );
    expect(db.readContext).not.toHaveBeenCalled();
    await expect(executeRecruitingFeedback(f.deps, trusted, feedback, context)).rejects.toThrow(
      "native effect and live lease",
    );
  });

  it("returns inferred intent for clarification without recording it", async () => {
    const f = fixture();
    const result = await executeRecruitingFeedback(
      f.deps,
      trusted,
      { ...roundScope, intent: { ...intent, basis: "inferred" } },
      context,
    );
    expect(result).toMatchObject({ status: "needs_clarification", source });
  });

  it("keeps role feedback as a scoped proposal", async () => {
    const f = fixture();
    const input = {
      target: "role",
      operation: "revise",
      roleId: "role",
      expectedRoleRevision: 1,
      summary: "Scoped feedback",
      intent,
      sourceRefs: [],
    };
    expect(await executeRecruitingFeedback(f.deps, trusted, input, context)).toMatchObject({
      status: "proposed",
      nextTool: "recruiting_role",
      feedback: input,
      source,
    });
    expect(db.readContext).toHaveBeenCalledWith(
      f.deps.prisma,
      actor,
      expect.objectContaining({ roleId: "role", expectedRoleRevision: 1 }),
    );
  });

  it("records round feedback for the native receipt without forcing a research action", async () => {
    const f = fixture();
    const roundIntent = {
      basis: "direct",
      quote: "Prioritize infrastructure evidence in this search.",
    } as const;
    const humanSource = { ...source, quote: roundIntent.quote };
    db.readContext.mockResolvedValueOnce({
      source: humanSource,
      workspace,
      threadId: "actual-run-thread",
      botId: "bot",
    });
    const input = {
      target: "round",
      operation: "scope",
      roleId: "role",
      expectedRoleRevision: 1,
      summary: roundIntent.quote,
      intent: roundIntent,
      sourceRefs: [],
    };
    expect(await executeRecruitingFeedback(f.deps, trusted, input, context)).toEqual({
      status: "recorded",
      feedback: input,
      source: humanSource,
      workspace,
    });
    expect(db.readContext).toHaveBeenCalledWith(f.deps.prisma, actor, {
      runId: trusted.runId,
      sourceMessageId: trusted.sourceMessageId,
      intent: roundIntent,
      sourceRefs: [],
      roleId: "role",
      expectedRoleRevision: 1,
    });
  });

  it("names the shown round's people by number after round direction, since it marks no one", async () => {
    const f = fixture();
    const findFirst = vi.fn(async () => ({ candidateKeys: ["key-a", "key-b"] }));
    Object.assign(f.deps.prisma, {
      recruitingCalibrationRound: { findFirst },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [{ candidateKey: "key-b", name: "Person B" }]),
      },
    });
    const roundIntent = { basis: "direct", quote: "4 and 7 are out, more streaming next" } as const;
    db.readContext.mockResolvedValueOnce({
      source: { ...source, quote: roundIntent.quote },
      workspace,
      threadId: "thread",
      botId: "bot",
    });
    const result = await executeRecruitingFeedback(
      f.deps,
      trusted,
      {
        target: "round",
        operation: "scope",
        roleId: "role",
        expectedRoleRevision: 1,
        summary: roundIntent.quote,
        intent: roundIntent,
        sourceRefs: [],
      },
      context,
    );
    expect(result).toMatchObject({ status: "recorded" });
    const next = (result as { next?: string }).next ?? "";
    expect(next).toContain("1. ? = key-a; 2. Person B = key-b");
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { roleId: "role" } }));
  });

  it.each([["candidate"], ["candidate", "second", "third"]])(
    "records exactly the selected candidate subset %j without local assessment or memory",
    async (...candidateKeys) => {
      const f = fixture();
      const input = {
        target: "candidate",
        operation: "review",
        roleId: "role",
        expectedRoleRevision: 1,
        candidateKeys,
        summary: "Prefer this experience in the next search",
        intent,
        sourceRefs: [],
      };
      expect(await executeRecruitingFeedback(f.deps, trusted, input, context)).toEqual({
        feedback: input,
        source,
        workspace,
        status: "recorded",
        // A decision on people leaves the role's requirements as they were, and says so.
        requirements: {
          changed: false,
          note: expect.stringContaining("requirements are unchanged"),
        },
      });
      expect(db.readContext).toHaveBeenCalledWith(
        f.deps.prisma,
        actor,
        expect.objectContaining({ candidateKeys }),
      );
    },
  );

  it("rejects forged identity, unverified sources and mismatched adapter context before writing", async () => {
    const f = fixture();
    await expect(
      executeRecruitingFeedback(
        f.deps,
        trusted,
        { ...roundScope, sourceMessageId: "forged" },
        context,
      ),
    ).rejects.toThrow();
    expect(db.readContext).not.toHaveBeenCalled();
    await expect(
      executeRecruitingFeedback(f.deps, trusted, roundScope, { ...context, userId: "other" }),
    ).rejects.toThrow();
    expect(db.readContext).not.toHaveBeenCalled();
    db.readContext.mockRejectedValue(new Error("Source is unavailable"));
    await expect(executeRecruitingFeedback(f.deps, trusted, roundScope, context)).rejects.toThrow(
      "Source is unavailable",
    );
  });

  it("rejects a sibling bot context before recording", async () => {
    const f = fixture();
    db.readContext.mockResolvedValue({
      source,
      workspace,
      threadId: "actual-run-thread",
      botId: "other-bot",
    });
    await expect(executeRecruitingFeedback(f.deps, trusted, roundScope, context)).rejects.toThrow(
      "does not belong",
    );
  });
});

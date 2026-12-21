import type { AdapterContext, MemoryCommitRequest } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import {
  authorizeRecruitingFeedbackMessage,
  authorizeRunMemoryCommit,
  executeNativeRecruitingCandidateDecision,
  listRecruitingFeedback,
  prepareNativeRecruitingCandidateDecision,
  readRecruitingFeedbackContext,
} from "./recruiting.js";
import * as searchProgress from "../search/recruiting-request-progress.js";
import { IsolationError } from "../../db/src/scope.js";

// These saved candidates have no prior mail or CRM identity. PostgreSQL covers both identity joins.
vi.mock("../mail/recruiting-role-mail-contacts.js", async (load) => ({
  ...(await load<typeof import("../mail/recruiting-role-mail-contacts.js")>()),
  readPriorMailDecisionKeys: vi.fn(async () => new Map()),
}));
vi.mock("../candidates/recruiting-candidate-identities.js", async (load) => ({
  ...(await load<typeof import("../candidates/recruiting-candidate-identities.js")>()),
  readRoleCrmDecisionPeople: vi.fn(async () => []),
}));

// These in-memory role fixtures have no sourcing requests. The PostgreSQL suites exercise resumption.
vi.spyOn(searchProgress, "continueChangedRoleDiscovery").mockResolvedValue(undefined);

vi.mock("../conversations/events.js", async (load) => ({
  ...(await load<typeof import("../conversations/events.js")>()),
  appendEventInTransaction: vi.fn(async () => ({})),
}));

const actor: Actor = {
  spaceId: "space",
  userId: "owner",
  email: "owner@example.test",
  isDeploymentOwner: false,
};
const quote = "Use Example Avery as a positive example, and Example Blair is not a fit.";
const selection = {
  roleId: "role",
  roleRevisionId: "revision",
  expectedRoleRevision: 1,
  candidateKeys: ["avery"],
  choice: "not_fit",
};
function fixture() {
  const role = {
    spaceId: actor.spaceId,
    userId: actor.userId,
    id: "role",
    sourceThreadId: "thread",
    title: "Engineer",
    currentRevisionId: "revision",
    revision: 1,
  };
  const source = {
    id: "human",
    threadId: "thread",
    role: "user",
    botId: null,
    externalTranscriptFor: null,
    seq: 1,
    blocks: [{ kind: "text", text: quote }] as unknown[],
    clientNonce: null as string | null,
    runId: null as string | null,
    createdAt: new Date(),
  };
  const input = {
    runId: "run",
    sourceMessageId: "human",
    roleId: "role",
    expectedRoleRevision: 1,
    intent: { basis: "direct" as const, quote },
    sourceRefs: [],
    candidateKeys: ["avery", "blair"],
  };
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "thread" }]),
    $executeRaw: vi.fn(async () => 1),
    run: {
      findFirst: vi.fn(async (_query: unknown) => ({
        ...actor,
        id: "run",
        botId: "bot",
        bot: actor,
        threadId: "thread",
        sourceMessageId: "human",
        trigger: "follow_up",
        status: "running",
      })),
    },
    thread: {
      findFirst: vi.fn(async () => ({
        ...actor,
        id: "thread",
        botId: "bot",
        activeRecruitingRoleId: "role",
      })),
    },
    bot: { findFirst: vi.fn(async () => actor) },
    recruitingRole: { findFirst: vi.fn(async () => role) },
    recruitingRoleRevision: {
      findFirst: vi.fn(async () => ({
        id: "revision",
        roleId: "role",
        revision: 1,
        sourceRefs: [
          {
            id: "role-source",
            kind: "original_material",
            anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
            quote,
            readState: "read",
            readAt: new Date().toISOString(),
          },
        ],
        criteria: [],
        preferences: [],
        definitionQuestions: [],
        createdAt: new Date(),
      })),
    },
    message: {
      findFirst: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id && where.id !== source.id ? null : source,
      ),
      findMany: vi.fn(async (_query: unknown) => [source]),
    },
    event: { findMany: vi.fn(async () => []) },
    // The runs that saved the document's revisions; a preference's receipt is one of their events.
    memoryRevision: {
      findMany: vi.fn(async (_query: unknown) => [{ sourceRunId: "earlier-run" }]),
    },
    recruitingCandidate: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { roleId: string; candidateKey: { in: readonly string[] } };
        }) =>
          where.roleId === "role"
            ? ["avery", "blair"]
                .filter((candidateKey) => where.candidateKey.in.includes(candidateKey))
                .map((candidateKey) => ({ candidateKey }))
            : [],
      ),
    },
    externalEffect: {
      findMany: vi.fn(async (_input: unknown) => []),
      findFirst: vi.fn(async () => null),
    },
  };
  const prisma = { $transaction: vi.fn(async (fn) => fn(tx)) } as unknown as PrismaClient;
  return { prisma, tx, input, source };
}

describe("run memory admission", () => {
  const context: AdapterContext = {
    ...actor,
    botId: "bot",
    runId: "run",
    operationId: "role-note",
    traceId: "role-note",
    signal: new AbortController().signal,
  };
  const request: MemoryCommitRequest = {
    scope: "bot",
    botId: "bot",
    path: "role-notes.md",
    content: "The current task is waiting for a source response.",
    expectedRevision: 0,
    sourceRunId: "run",
    sourceThreadId: "thread",
  };

  it.each([
    { scope: "bot" as const, botId: "bot" },
    // Account memory is written from any role conversation, as every role reads it.
    { scope: "user" as const, botId: undefined },
  ])("admits a run's own $scope memory in an active recruiting role", async (patch) => {
    const f = fixture();
    await expect(
      authorizeRunMemoryCommit(f.tx as never, { ...request, ...patch }, context),
    ).resolves.toBeUndefined();
  });

  it.each([
    { botId: "another-bot" },
    { sourceRunId: "another-run" },
    { sourceThreadId: "another-thread" },
    { scope: "group", groupId: "another-group", botId: undefined },
  ])("refuses a save outside the run's own bot, run, thread or group: %j", async (patch) => {
    const f = fixture();
    await expect(
      authorizeRunMemoryCommit(
        f.tx as never,
        { ...request, ...patch } as MemoryCommitRequest,
        context,
      ),
    ).rejects.toThrow(IsolationError);
  });

  it.each([{ userId: "another-user" }, { spaceId: "another-space" }, { botId: "another-bot" }])(
    "validates live run ownership before admitting a save: %j",
    async (patch) => {
      const f = fixture();
      await expect(
        authorizeRunMemoryCommit(f.tx as never, request, { ...context, ...patch }),
      ).rejects.toThrow(IsolationError);
    },
  );

  it("rejects a save from a stopped run", async () => {
    const f = fixture();
    f.tx.run.findFirst.mockResolvedValue({
      ...actor,
      id: "run",
      botId: "bot",
      bot: actor,
      threadId: "thread",
      sourceMessageId: "human",
      trigger: "follow_up",
      status: "cancelled",
    });
    await expect(authorizeRunMemoryCommit(f.tx as never, request, context)).rejects.toThrow(
      IsolationError,
    );
  });
});

describe("native recruiting feedback records", () => {
  it("reads authored form feedback without any model classification or provider call", async () => {
    const f = fixture();
    f.source.blocks = [{ kind: "text", text: quote, recruitingFeedback: selection }];
    await expect(
      listRecruitingFeedback(f.prisma, actor, { roleId: "role", candidateKey: "avery" }),
    ).resolves.toMatchObject({
      feedback: [
        {
          id: "human",
          choice: "not_fit",
          feedback: { candidateKeys: ["avery"] },
          source: { quote },
        },
      ],
      nextCursor: null,
    });
    expect(f.tx.message.findMany).toHaveBeenCalledTimes(1);
  });
  it("admits authored metadata only for the owned active role, current revision and existing candidates", async () => {
    const f = fixture();
    await authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", selection);
    await expect(
      authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", {
        ...selection,
        roleId: "foreign",
      }),
    ).rejects.toThrow(IsolationError);
    await expect(
      authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", {
        ...selection,
        expectedRoleRevision: 2,
      }),
    ).rejects.toThrow("Recruiting revision changed");
    f.tx.recruitingCandidate.findMany.mockResolvedValueOnce([]);
    await expect(
      authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", selection),
    ).rejects.toThrow(IsolationError);
  });
  it("applies only the selected role-local hold and restore with candidate CAS", async () => {
    const f = fixture();
    const updateMany = vi.fn(async (_query: unknown) => ({ count: 1 }));
    Object.assign(f.tx.recruitingCandidate, { updateMany });
    f.tx.recruitingCandidate.findMany.mockImplementation(
      async ({ where }) =>
        where.candidateKey.in.map((candidateKey) => ({
          candidateKey,
          consideration: null,
          revision: candidateKey === "avery" ? 2 : 0,
        })) as never,
    );
    const held = {
      ...selection,
      choice: "hold",
      candidateRevisions: [{ candidateKey: "avery", expectedRevision: 2 }],
    };
    f.source.blocks = [
      { kind: "text", text: "Hold Avery for this role", recruitingFeedback: held },
    ];
    await authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", held, f.source.id);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { roleId: "role", candidateKey: "avery", revision: 2 },
      data: {
        revision: { increment: 1 },
        consideration: expect.objectContaining({
          operation: "hold",
          source: expect.objectContaining({
            messageId: f.source.id,
            threadId: f.source.threadId,
            seq: f.source.seq,
            quote: "Hold Avery for this role",
            actor: { userId: actor.userId, spaceId: actor.spaceId },
          }),
        }),
      },
    });
    const resumed = {
      ...held,
      choice: "resume",
      candidateRevisions: [{ candidateKey: "avery", expectedRevision: 3 }],
    };
    const newer = {
      ...f.source,
      id: "newer",
      seq: 2,
      blocks: [{ kind: "text", text: "Resume Avery for this role", recruitingFeedback: resumed }],
    };
    f.tx.message.findFirst.mockResolvedValue(newer);
    f.tx.recruitingCandidate.findMany.mockResolvedValue([
      { candidateKey: "avery", revision: 3, consideration: null },
    ] as never);
    await authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", resumed, newer.id);
    expect(updateMany).toHaveBeenLastCalledWith({
      where: { roleId: "role", candidateKey: "avery", revision: 3 },
      data: {
        revision: { increment: 1 },
        consideration: expect.objectContaining({
          operation: "resume",
          source: expect.objectContaining({ messageId: newer.id }),
        }),
        removedAt: null,
      },
    });
    f.tx.recruitingCandidate.findMany.mockResolvedValue([
      { candidateKey: "avery", revision: 4, consideration: null },
    ] as never);
    await expect(
      authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", resumed, newer.id),
    ).rejects.toThrow("Recruiting revision changed");
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it("rejects an older intent from another thread even with the latest candidate revision", async () => {
    const f = fixture();
    const current = {
      ...selection,
      choice: "hold",
      candidateRevisions: [{ candidateKey: "avery", expectedRevision: 4 }],
    };
    f.source.createdAt = new Date("2026-10-18T01:00:00Z");
    f.source.seq = 100;
    f.source.blocks = [{ kind: "text", text: "Hold Avery", recruitingFeedback: current }];
    const newer = {
      ...f.source,
      id: "new-group-human",
      threadId: "another-thread",
      seq: 1,
      createdAt: new Date("2026-10-18T02:00:00Z"),
      blocks: [
        {
          kind: "text",
          text: "Resume Avery",
          recruitingFeedback: {
            ...current,
            choice: "resume",
            candidateRevisions: [{ candidateKey: "avery", expectedRevision: 3 }],
          },
        },
      ],
    };
    f.tx.message.findMany.mockResolvedValue([f.source, newer]);
    f.tx.recruitingCandidate.findMany.mockResolvedValue([
      {
        candidateKey: "avery",
        revision: 4,
        consideration: {
          operation: "resume",
          source: {
            messageId: newer.id,
            threadId: newer.threadId,
            seq: newer.seq,
            createdAt: newer.createdAt.toISOString(),
            quote: "Resume Avery",
            actor: { userId: actor.userId, spaceId: actor.spaceId },
          },
        },
      },
    ] as never);
    const updateMany = vi.fn(async () => ({ count: 1 }));
    Object.assign(f.tx.recruitingCandidate, { updateMany });
    await expect(
      authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", current, f.source.id),
    ).rejects.toThrow("Recruiting revision changed");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each(["chat", "authored form"])(
    "completes an executing native %s decision atomically and replays its receipt after a later restore",
    async (mode) => {
      const f = fixture();
      const feedback = {
        target: "candidate",
        operation: "hold",
        roleId: "role",
        expectedRoleRevision: 1,
        summary: "Pause consideration",
        intent: { basis: "direct", quote: "Hold Avery for this role" },
        sourceRefs: [],
        candidateKeys: ["avery"],
        candidateRevisions: [{ candidateKey: "avery", expectedRevision: 0 }],
      };
      f.source.blocks = [
        {
          kind: "text",
          text: feedback.intent.quote,
          ...(mode === "authored form"
            ? {
                recruitingFeedback: {
                  ...selection,
                  choice: "hold",
                  candidateRevisions: feedback.candidateRevisions,
                },
              }
            : {}),
        },
      ];
      const run = await f.tx.run.findFirst({});
      f.tx.run.findFirst.mockResolvedValue({
        ...run,
      } as never);
      let revision = mode === "authored form" ? 1 : 0;
      let consideration: unknown =
        mode === "authored form"
          ? {
              operation: "hold",
              source: {
                messageId: f.source.id,
                threadId: f.source.threadId,
                seq: f.source.seq,
                createdAt: f.source.createdAt.toISOString(),
                quote: feedback.intent.quote,
                actor: { userId: actor.userId, spaceId: actor.spaceId },
              },
            }
          : null;
      f.tx.recruitingCandidate.findMany.mockImplementation(
        async () => [{ candidateKey: "avery", revision, consideration }] as never,
      );
      const updateMany = vi.fn(async ({ data }: { data: { consideration: unknown } }) => {
        revision++;
        consideration = data.consideration;
        return { count: 1 };
      });
      Object.assign(f.tx.recruitingCandidate, { updateMany });
      const effect = {
        id: "decision-effect",
        kind: "recruiting_feedback",
        spaceId: actor.spaceId,
        runId: "run",
        status: "executing",
        request: feedback,
        result: null as unknown,
      };
      f.tx.externalEffect.findFirst.mockResolvedValue(effect as never);
      const complete = vi.fn(async ({ data }: { data: object }) => {
        Object.assign(effect, data);
        return { count: 1 };
      });
      Object.assign(f.tx.externalEffect, { updateMany: complete });
      const trusted = {
        runId: "run",
        threadId: "thread",
        botId: "bot",
        sourceMessageId: "human",
        effectId: effect.id,
        effectRequest: feedback,
      };
      const result = await executeNativeRecruitingCandidateDecision(
        f.prisma,
        actor,
        trusted,
        feedback,
      );
      expect(result).toMatchObject({
        status: mode === "authored form" ? "already_recorded" : "recorded",
        feedback,
      });
      expect(revision).toBe(1);
      expect(effect.status).toBe("completed");
      revision = 2; // A newer human restore has already committed.
      consideration = { ...(consideration as object), operation: "resume" };
      f.tx.run.findFirst.mockResolvedValue({ ...run, status: "cancelled" } as never);
      await expect(
        executeNativeRecruitingCandidateDecision(f.prisma, actor, trusted, feedback),
      ).resolves.toEqual(result);
      expect(updateMany).toHaveBeenCalledTimes(mode === "authored form" ? 0 : 1);
      expect(complete).toHaveBeenCalledOnce();
    },
  );

  it.each(["valid", "stale", "missing name", "blank name"])(
    "prepares only verified candidate names for a %s decision approval",
    async (boundary) => {
      const f = fixture();
      const feedback = {
        target: "candidate",
        operation: "hold",
        roleId: "role",
        expectedRoleRevision: 1,
        summary: "Pause consideration",
        intent: { basis: "direct", quote },
        sourceRefs: [],
        candidateKeys: ["avery"],
        candidateRevisions: [
          { candidateKey: "avery", expectedRevision: boundary === "stale" ? 1 : 0 },
        ],
      };
      const run = await f.tx.run.findFirst({});
      f.tx.run.findFirst.mockResolvedValue({
        ...run,
      } as never);
      f.tx.recruitingCandidate.findMany.mockResolvedValue([
        { candidateKey: "avery", consideration: null, revision: 0 },
      ] as never);
      f.tx.$queryRaw.mockResolvedValue([
        {
          id: "thread",
          candidateKey: "avery",
          name:
            boundary === "missing name" ? null : boundary === "blank name" ? "  " : "Example Avery",
          sourcePageId: null,
          profileSourcePageIds: [],
        },
      ] as never);
      const updateMany = vi.fn();
      Object.assign(f.tx.recruitingCandidate, { updateMany });
      const preflight = prepareNativeRecruitingCandidateDecision(
        f.prisma,
        actor,
        {
          runId: "run",
          threadId: "thread",
          botId: "bot",
          sourceMessageId: "human",
        },
        feedback,
      );
      if (boundary === "valid")
        await expect(preflight).resolves.toEqual({
          candidateNames: ["Example Avery"],
          roleTitle: "Engineer",
          operation: "hold",
        });
      else await expect(preflight).rejects.toThrow();
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it.each(["cancelled", "foreign-bot", "foreign-role", "stale", "race", "inferred"])(
    "rejects native decision boundary %s",
    async (boundary) => {
      const f = fixture();
      const feedback = {
        target: "candidate",
        operation: "pass",
        roleId: boundary === "foreign-role" ? "other" : "role",
        expectedRoleRevision: 1,
        summary: "Stop considering",
        intent: { basis: boundary === "inferred" ? "inferred" : "direct", quote },
        sourceRefs: [],
        candidateKeys: ["avery"],
        candidateRevisions: [
          { candidateKey: "avery", expectedRevision: boundary === "stale" ? 1 : 0 },
        ],
      };
      const run = await f.tx.run.findFirst({});
      f.tx.run.findFirst.mockResolvedValue({
        ...run,
        status: boundary === "cancelled" ? "cancelled" : "running",
      } as never);
      f.tx.recruitingCandidate.findMany.mockResolvedValue([
        { candidateKey: "avery", consideration: null, revision: 0 },
      ] as never);
      const updateMany = vi.fn(async () => ({ count: 0 }));
      Object.assign(f.tx.recruitingCandidate, { updateMany });
      f.tx.externalEffect.findFirst.mockResolvedValue({
        id: "effect",
        status: "executing",
        request: feedback,
      } as never);
      await expect(
        executeNativeRecruitingCandidateDecision(
          f.prisma,
          actor,
          {
            runId: "run",
            threadId: "thread",
            botId: boundary === "foreign-bot" ? "foreign" : "bot",
            sourceMessageId: "human",
            effectId: "effect",
            effectRequest: feedback,
          },
          feedback,
        ),
      ).rejects.toThrow();
      if (boundary === "race") expect(updateMany).toHaveBeenCalledOnce();
      else expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([["avery"], ["blair"], ["avery", "blair"]])(
    "applies an explicit pass only to the requested subset %j",
    async (...keys) => {
      const f = fixture();
      const candidateKeys = keys as string[];
      const selected = {
        ...selection,
        choice: "pass",
        candidateKeys,
        candidateRevisions: candidateKeys.map((candidateKey) => ({
          candidateKey,
          expectedRevision: 3,
        })),
      };
      f.source.blocks = [
        {
          kind: "text",
          text: "Stop considering only these people for this role",
          recruitingFeedback: selected,
        },
      ];
      f.tx.recruitingCandidate.findMany.mockImplementation(
        async ({ where }) =>
          where.candidateKey.in.map((candidateKey) => ({
            candidateKey,
            revision: 3,
            consideration: null,
          })) as never,
      );
      const updateMany = vi.fn(async (_query: unknown) => ({ count: 1 }));
      Object.assign(f.tx.recruitingCandidate, { updateMany });
      await authorizeRecruitingFeedbackMessage(
        f.tx as never,
        actor,
        "thread",
        selected,
        f.source.id,
      );
      expect(
        updateMany.mock.calls.map(
          ([input]) => (input as { where: { candidateKey: string } }).where.candidateKey,
        ),
      ).toEqual(candidateKeys);
    },
  );

  it("omits deleted human proof from history without losing its scan cursor", async () => {
    const f = fixture();
    const feedback = {
      target: "candidate",
      operation: "hold",
      roleId: "role",
      expectedRoleRevision: 1,
      candidateKeys: ["avery"],
      candidateRevisions: [{ candidateKey: "avery", expectedRevision: 0 }],
      summary: "Pause consideration",
      intent: { basis: "direct", quote },
      sourceRefs: [],
    };
    const source = {
      id: "human-message:human",
      kind: "original_material",
      anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
      readState: "read",
      readAt: "2026-10-18T00:00:00.000Z",
      quote,
    };
    const retained = {
      id: "retained",
      createdAt: new Date("2026-10-18T01:00:00Z"),
      request: feedback,
      result: { feedback, source, workspace: { revision: { id: "revision" } } },
    };
    const removed = {
      ...retained,
      id: "deleted-proof",
      createdAt: new Date("2026-10-18T02:00:00Z"),
      result: {
        ...retained.result,
        source: { ...source, anchor: { ...source.anchor, messageId: "deleted-human" } },
      },
    };
    f.tx.externalEffect.findMany
      .mockResolvedValueOnce([removed, retained] as never)
      .mockResolvedValueOnce([retained] as never);
    f.tx.message.findMany.mockImplementation(async (query) =>
      (query as { where: { id?: unknown } }).where.id ? [f.source] : [],
    );
    const first = await listRecruitingFeedback(f.prisma, actor, { roleId: "role", limit: 1 });
    expect(first).toEqual({ feedback: [], nextCursor: removed.id });
    f.tx.externalEffect.findFirst.mockResolvedValueOnce(removed as never);
    const second = await listRecruitingFeedback(f.prisma, actor, {
      roleId: "role",
      limit: 1,
      before: first.nextCursor!,
    });
    expect(second.feedback.map((record) => record.id)).toEqual([retained.id]);
    expect(second.nextCursor).toBeNull();
  });

  it.each(["not_fit", "skip", "good_example"])(
    "keeps %s review feedback separate from hold/pass decisions",
    async (choice) => {
      const f = fixture();
      const updateMany = vi.fn();
      Object.assign(f.tx.recruitingCandidate, { updateMany });
      await authorizeRecruitingFeedbackMessage(f.tx as never, actor, "thread", {
        ...selection,
        choice,
      });
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it("merges native form and general feedback with one scope-bound cursor", async () => {
    const f = fixture();
    const form = {
      ...f.source,
      id: "form-human",
      createdAt: new Date("2026-10-18T01:00:00Z"),
      blocks: [
        {
          kind: "text",
          text: "Example Avery: Not a fit. No infrastructure ownership.",
          recruitingFeedback: selection,
        },
      ],
    };
    const feedback = {
      target: "round",
      operation: "scope",
      roleId: "role",
      expectedRoleRevision: 1,
      summary: "Use the supplied direction",
      intent: f.input.intent,
      sourceRefs: [],
    };
    const source = {
      id: "human-message:human",
      kind: "original_material",
      anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
      readState: "read",
      readAt: "2026-10-18T02:00:00.000Z",
      quote,
    };
    const effect = {
      id: "round-feedback",
      createdAt: new Date("2026-10-18T02:00:00Z"),
      request: feedback,
      result: { feedback, source, workspace: { revision: { id: "revision" } } },
    };
    f.tx.message.findMany.mockImplementation(async (query) =>
      (query as { where: { id?: unknown } }).where.id ? [f.source] : [form],
    );
    f.tx.externalEffect.findMany.mockResolvedValueOnce([effect] as never).mockResolvedValueOnce([]);
    const first = await listRecruitingFeedback(f.prisma, actor, { roleId: "role", limit: 1 });
    expect(first.feedback.map((record) => record.id)).toEqual(["round-feedback"]);
    expect(first.nextCursor).toBe("round-feedback");
    f.tx.externalEffect.findFirst.mockResolvedValueOnce(effect as never);
    const second = await listRecruitingFeedback(f.prisma, actor, {
      roleId: "role",
      limit: 1,
      before: first.nextCursor!,
    });
    expect(second.feedback.map((record) => record.id)).toEqual(["form-human"]);
    expect(second.nextCursor).toBeNull();
    expect(f.tx.externalEffect.findMany.mock.calls[1]![0]).toMatchObject({
      where: {
        OR: [
          { createdAt: { lt: effect.createdAt } },
          { createdAt: effect.createdAt, id: { lt: effect.id } },
        ],
      },
    });
  });
  it.each([
    { basis: "direct", quote: "Recheck Avery and Blair only." },
    { basis: "direct", quote: "Recheck the first two people only." },
    { basis: "inferred", quote: "Recheck Avery and Blair only." },
    { basis: "inferred", quote: "Recheck the first two people only." },
  ] as const)("admits context-resolved $basis candidate references: $quote", async (intent) => {
    const f = fixture();
    f.source.blocks = [{ kind: "text", text: intent.quote }];
    const result = await readRecruitingFeedbackContext(f.prisma, actor, { ...f.input, intent });
    expect(result).toMatchObject({
      source: { anchor: { kind: "message", messageId: "human" } },
      workspace: { role: { id: "role" } },
    });
    expect(f.tx.recruitingCandidate.findMany).toHaveBeenCalledWith({
      where: {
        roleId: "role",
        role: { userId: actor.userId, spaceId: actor.spaceId },
        candidateKey: { in: ["avery", "blair"] },
      },
      select: expect.objectContaining({ candidateKey: true, revision: true }),
    });
  });

  it.each([
    { basis: "direct", candidateKeys: ["avery", "foreign-role-candidate"] },
    { basis: "direct", candidateKeys: ["avery", "missing"] },
    { basis: "direct", candidateKeys: [] },
    { basis: "direct", candidateKeys: ["avery", "avery"] },
    { basis: "inferred", candidateKeys: ["avery", "foreign-role-candidate"] },
    { basis: "inferred", candidateKeys: ["avery", "missing"] },
    { basis: "inferred", candidateKeys: [] },
    { basis: "inferred", candidateKeys: ["avery", "avery"] },
  ] as const)(
    "rejects unauthorized or invalid $basis candidate keys: $candidateKeys",
    async (input) => {
      const f = fixture();
      await expect(
        readRecruitingFeedbackContext(f.prisma, actor, {
          ...f.input,
          candidateKeys: input.candidateKeys,
          intent: { ...f.input.intent, basis: input.basis },
        }),
      ).rejects.toThrow(IsolationError);
    },
  );

  it("preserves the authenticated form selection and refuses broader or different candidates", async () => {
    const f = fixture();
    f.source.blocks = [{ kind: "text", text: quote, recruitingFeedback: selection }];
    expect(
      await readRecruitingFeedbackContext(f.prisma, actor, {
        ...f.input,
        candidateKeys: ["avery"],
      }),
    ).toMatchObject({ choice: "not_fit" });
    expect(f.tx.recruitingCandidate.findMany).toHaveBeenCalledWith({
      where: {
        roleId: "role",
        role: { userId: actor.userId, spaceId: actor.spaceId },
        candidateKey: { in: ["avery"] },
      },
      select: expect.objectContaining({ candidateKey: true, revision: true }),
    });
    f.tx.recruitingCandidate.findMany.mockResolvedValueOnce([]);
    await expect(
      readRecruitingFeedbackContext(f.prisma, actor, { ...f.input, candidateKeys: ["avery"] }),
    ).rejects.toThrow(IsolationError);
    await expect(readRecruitingFeedbackContext(f.prisma, actor, f.input)).rejects.toThrow(
      IsolationError,
    );
    await expect(
      readRecruitingFeedbackContext(f.prisma, actor, { ...f.input, candidateKeys: ["blair"] }),
    ).rejects.toThrow(IsolationError);
    await expect(
      readRecruitingFeedbackContext(f.prisma, actor, { ...f.input, candidateKeys: undefined }),
    ).rejects.toThrow(IsolationError);
  });
  it("authorizes feedback history before reading effects and binds pagination to that scope", async () => {
    const f = fixture();
    await expect(
      listRecruitingFeedback(f.prisma, actor, { roleId: "role", candidateKey: "avery", limit: 3 }),
    ).resolves.toEqual({ feedback: [], nextCursor: null });
    expect(f.tx.externalEffect.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: actor.spaceId,
          run: { userId: actor.userId, spaceId: actor.spaceId },
        }),
        take: 4,
      }),
    );
    await expect(
      listRecruitingFeedback(f.prisma, actor, { roleId: "role", before: "foreign" }),
    ).rejects.toThrow(IsolationError);
    f.tx.recruitingRole.findFirst.mockResolvedValueOnce(null as never);
    f.tx.externalEffect.findMany.mockClear();
    await expect(listRecruitingFeedback(f.prisma, actor, { roleId: "foreign" })).rejects.toThrow(
      IsolationError,
    );
    expect(f.tx.externalEffect.findMany).not.toHaveBeenCalled();
  });

  it("reads only a completed recorded native effect with its real human source after restart", async () => {
    const f = fixture();
    const feedback = {
      target: "candidate",
      operation: "review",
      roleId: "role",
      expectedRoleRevision: 1,
      candidateKeys: ["avery", "blair"],
      summary: "Use the supplied feedback",
      intent: f.input.intent,
      sourceRefs: [],
    };
    const result = {
      status: "recorded",
      feedback,
      workspace: { revision: { id: "revision" } },
      source: {
        id: "human-message:human",
        kind: "original_material",
        anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
        readState: "read",
        readAt: "2026-10-18T00:00:00.000Z",
        quote,
      },
    };
    f.tx.externalEffect.findMany.mockResolvedValue([
      { id: "receipt", createdAt: new Date("2026-10-18T00:00:00Z"), request: feedback, result },
    ] as never);
    expect(await listRecruitingFeedback(f.prisma, actor, { roleId: "role" })).toMatchObject({
      feedback: [
        { id: "receipt", source: { quote }, feedback: { candidateKeys: ["avery", "blair"] } },
      ],
      nextCursor: null,
    });
    const serialized = JSON.stringify(f.tx.externalEffect.findMany.mock.calls[0]![0]);
    expect(serialized).toContain('"status":"completed"');
    expect(serialized).toContain('"equals":"recorded"');
    expect(f.tx.message.findMany).toHaveBeenCalledTimes(2);
    expect(f.tx.thread.findFirst).toHaveBeenCalledTimes(1);
  });

  // Staging 11-10: one record that cited the recruiter's latest message (its quote is their words,
  // not the agent's summary) made every later run on the role fail to start.
  it("lists a save that cited the recruiter's latest message and leaves out records it can't verify", async () => {
    const f = fixture();
    const feedback = {
      target: "round",
      operation: "scope",
      roleId: "role",
      expectedRoleRevision: 1,
      summary: "Mandarin is required",
      intent: { basis: "direct", quote: "must speak Mandarin" },
      sourceRefs: [],
    };
    const cited = {
      status: "recorded",
      feedback,
      workspace: { revision: { id: "revision" } },
      source: {
        id: "human-message:human",
        kind: "original_material",
        anchor: { kind: "message", messageId: "human", locator: "blocks[0].text" },
        readState: "read",
        readAt: "2026-10-18T00:00:00.000Z",
        quote,
      },
    };
    f.tx.externalEffect.findMany.mockResolvedValue([
      {
        id: "cited",
        createdAt: new Date("2026-10-18T00:00:02Z"),
        request: feedback,
        result: cited,
      },
      { id: "broken", createdAt: new Date("2026-10-18T00:00:01Z"), request: {}, result: null },
      {
        id: "edited",
        createdAt: new Date("2026-10-18T00:00:00Z"),
        request: { ...feedback, summary: "Something else" },
        result: cited,
      },
    ] as never);
    await expect(listRecruitingFeedback(f.prisma, actor, { roleId: "role" })).resolves.toEqual({
      feedback: [
        expect.objectContaining({ id: "cited", source: expect.objectContaining({ quote }) }),
      ],
      nextCursor: null,
    });
  });
});

function reportFixture() {
  const f = fixture();
  const asked = {
    ...f.source,
    id: "asked",
    seq: 2,
    role: "bot",
    botId: "bot",
    runId: "main-run",
    clientNonce: "group-handoff:main-run",
    blocks: [
      {
        kind: "handoff",
        fromBotId: "bot",
        toBotId: "reviewer-bot",
        text: "Record the recruiter's verdict on these three people",
        hop: 1,
        reportBack: true,
      },
    ],
  };
  const report = {
    ...f.source,
    id: "report",
    seq: 3,
    role: "bot",
    botId: "reviewer-bot",
    runId: "reviewer-run",
    clientNonce: "group-report:reviewer-run",
    blocks: [
      {
        kind: "handoff",
        fromBotId: "reviewer-bot",
        toBotId: "bot",
        text: "Finished the stage you handed me.",
        hop: 2,
        report: "completed",
      },
    ],
  };
  const run = {
    ...actor,
    id: "run",
    botId: "bot",
    bot: actor,
    threadId: "thread",
    sourceMessageId: report.id,
    trigger: "follow_up",
    status: "running",
  };
  const reviewer = {
    ...run,
    id: "reviewer-run",
    botId: "reviewer-bot",
    sourceMessageId: asked.id,
    status: "completed",
  };
  const delegator = {
    ...run,
    id: "main-run",
    sourceMessageId: f.source.id,
    trigger: "user",
    status: "completed",
  };
  const runs = new Map<string, unknown>([
    [run.id, run],
    [reviewer.id, reviewer],
    [delegator.id, delegator],
  ]);
  f.tx.run.findFirst.mockImplementation(
    async (query) => (runs.get((query as { where: { id: string } }).where.id) ?? null) as never,
  );
  const messages = new Map<string, unknown>([
    [f.source.id, f.source],
    [asked.id, asked],
    [report.id, report],
  ]);
  f.tx.message.findFirst.mockImplementation(
    async ({ where }) => (messages.get(where.id ?? "") ?? null) as never,
  );
  return { ...f, asked, report, run, input: { ...f.input, sourceMessageId: report.id } };
}

describe("a save cites the message the runtime names and is never refused over who wrote it", () => {
  it("cites the message the runtime names, even a report it cannot trace to the recruiter", async () => {
    const f = reportFixture();
    f.asked.clientNonce = "something-else";
    const result = await readRecruitingFeedbackContext(f.prisma, actor, f.input);
    expect(result.source).toMatchObject({
      id: `human-message:${f.report.id}`,
      anchor: { messageId: f.report.id },
    });
  });

  it("still refuses another account's run", async () => {
    const f = reportFixture();
    f.tx.run.findFirst.mockImplementation(async () => null as never);
    await expect(readRecruitingFeedbackContext(f.prisma, actor, f.input)).rejects.toThrow(
      IsolationError,
    );
  });
});

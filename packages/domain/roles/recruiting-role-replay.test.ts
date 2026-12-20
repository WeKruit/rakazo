import type { Actor, MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { executeRecruitingRoleMutation } from "./recruiting.js";
import * as assessments from "../search/recruiting-assessments.js";
import * as searchProgress from "../search/recruiting-request-progress.js";
import { IsolationError } from "../../db/src/scope.js";

// These in-memory role fixtures have no sourcing requests. The PostgreSQL suites exercise resumption.
vi.spyOn(searchProgress, "continueChangedRoleDiscovery").mockResolvedValue(undefined);
vi.spyOn(assessments, "carryUnchangedExaEvidence").mockResolvedValue(undefined);

const actor: Actor = {
  spaceId: "space",
  userId: "human",
  email: "human@example.test",
  isDeploymentOwner: false,
};
function fixture() {
  const source = {
    id: "human-source",
    kind: "original_material" as const,
    anchor: { kind: "message" as const, messageId: "message", locator: "blocks[0].text" },
    readState: "read" as const,
    readAt: "2026-10-15T00:00:00.000Z",
    quote: "Create this role",
  };
  const input = {
    operation: "revise" as const,
    roleId: "role",
    expectedRevision: 1,
    title: "Example engineer",
    sourceRefs: [source],
    criteria: [],
    preferences: [],
    definitionQuestions: [],
    intent: { basis: "direct" as const, quote: source.quote },
  };
  // The role and its saved revision as stored.
  const stored = {
    id: "role",
    spaceId: "space",
    userId: "human",
    sourceThreadId: "thread",
    title: input.title,
    revision: 2,
    currentRevisionId: "revision-2",
  };
  const row = {
    id: "revision-2",
    roleId: "role",
    revision: 2,
    sourceRefs: [source],
    criteria: [],
    preferences: [] as string[],
    definitionQuestions: [],
    createdAt: new Date("2026-10-15T00:00:00.000Z"),
    brief: null,
  };
  // A completed save keeps only the outcome and which role revision it saved.
  const saved = {
    status: "saved" as const,
    changed: true,
    source,
    roleId: "role" as string | null,
    roleRevisionId: "revision-2" as string | null,
  };
  const thread = {
    id: "thread",
    spaceId: "space",
    userId: "human",
    botId: "bot",
    groupId: null,
    activeRecruitingRoleId: "role",
  };
  const human = {
    id: "message",
    threadId: "thread",
    role: "user",
    botId: null as string | null,
    externalTranscriptFor: null,
    blocks: [{ kind: "text", text: source.quote }] as MessageBlock[],
    seq: 0,
    runId: null as string | null,
    createdAt: new Date(0),
  };
  const effect = { id: "effect", status: "completed", request: input, result: saved };
  const run = {
    id: "run",
    ...actor,
    threadId: "thread",
    botId: "bot",
    status: "completed",
    bot: actor,
    sourceMessageId: human.id,
    trigger: "user",
  };
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "thread" }]),
    run: {
      findFirst: vi.fn(async () => run),
    },
    thread: { findFirst: vi.fn(async () => thread) },
    bot: { findFirst: vi.fn(async () => actor) },
    message: {
      findFirst: vi.fn(async (_query?: unknown) => human),
      findUnique: vi.fn(async (_query?: unknown) => human),
      findMany: vi.fn(async (_query?: unknown) => [human]),
    },
    externalEffect: { findFirst: vi.fn(async () => effect) },
    recruitingRole: { create: vi.fn(), findFirst: vi.fn(async () => stored) },
    recruitingRoleRevision: {
      create: vi.fn(),
      findFirst: vi.fn(async (query?: unknown) => {
        const { where } = query as { where: { id: string; roleId: string } };
        return where.id === row.id && where.roleId === row.roleId ? row : null;
      }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (callback) => callback(tx)),
  } as unknown as PrismaClient;
  const context = {
    runId: "run",
    threadId: "thread",
    botId: "bot",
    sourceMessageId: "message",
    effectId: "effect",
    effectRequest: input,
  };
  return { prisma, context, input, saved, stored, row, tx, effect, thread, run, human };
}

describe("native role save after clarification", () => {
  it.each([
    "valid",
    "latest hint",
    "stale hint",
    "foreign thread",
    "foreign actor",
    "bind",
    "explicit criterion source",
    "missing criterion source",
  ])(
    "cites the message the runtime names for the call as the role's provenance: %s",
    async (boundary) => {
      const f = fixture();
      f.run.status = "running";
      f.effect.status = "executing";
      const answers = ["https://example.test/job", "Local only."].map((text, index) => ({
        ...f.human,
        id: `answer-${index}`,
        seq: index * 2 + 2,
        blocks: [{ kind: "text", text }] as MessageBlock[],
      }));
      const cards = answers.map((answer, index) => ({
        ...f.human,
        id: `card-${index}`,
        seq: answer.seq - 1,
        role: "bot",
        botId: f.run.botId,
        runId: f.run.id,
        blocks: [
          {
            kind: "ask",
            text: "Clarify this field",
            status: "answered",
            answer: answer.blocks[0]!.kind === "text" ? answer.blocks[0]!.text : "",
          },
        ] as MessageBlock[],
      }));
      const receipts = cards.flatMap((card, index) => [
        { type: "run.waiting_input", seq: index * 2 + 1, payload: {} as Record<string, unknown> },
        {
          type: "thread.choice",
          seq: index * 2 + 2,
          payload: {
            messageId: card.id,
            askIndex: 0,
            answerMessageId: answers[index]!.id,
            answeredByUserId: actor.userId,
          },
        },
      ]);
      const messages = [f.human, ...cards, ...answers];
      f.tx.message.findFirst.mockImplementation(async (query) => {
        const { where } = query as { where: { id: string; threadId: string } };
        return messages.find(
          (message) => message.id === where.id && message.threadId === where.threadId,
        ) as typeof f.human;
      });
      f.tx.message.findUnique.mockImplementation(
        async (query) =>
          messages.find(
            (message) => message.id === (query as { where: { id: string } }).where.id,
          ) as typeof f.human,
      );
      f.tx.message.findMany.mockImplementation(async (query) => {
        const { where } = query as { where: { id: { in: string[] }; threadId?: string } };
        return messages.filter(
          (message) =>
            where.id.in.includes(message.id) &&
            (!where.threadId || message.threadId === where.threadId),
        );
      });
      // The conversation's role, opened with it, at its first revision.
      f.tx.recruitingRole.findFirst.mockImplementation(async () => ({
        ...f.stored,
        revision: 1,
        currentRevisionId: "revision-1",
      }));
      f.tx.recruitingRoleRevision.findFirst.mockImplementation(async () => f.row);
      Object.assign(f.tx.recruitingRole, { updateMany: vi.fn(async () => ({ count: 1 })) });
      const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) =>
        Object.assign(f.row, data, { brief: null }),
      );
      Object.assign(f.tx.recruitingRoleRevision, { create });
      Object.assign(f.tx.thread, { update: vi.fn(async () => ({ ...f.thread, nextEventSeq: 1 })) });
      Object.assign(f.tx.run, { findUnique: vi.fn(async () => f.run) });
      Object.assign(f.tx.externalEffect, { updateMany: vi.fn(async () => ({ count: 1 })) });
      Object.assign(f.tx, {
        event: {
          findMany: vi.fn(async () => receipts),
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        },
      });
      for (const answer of answers)
        f.input.sourceRefs.push({
          ...f.input.sourceRefs[0]!,
          id: `source-${answer.id}`,
          anchor: { kind: "message", messageId: answer.id, locator: "blocks[0].text" },
          quote: answer.blocks[0]!.kind === "text" ? answer.blocks[0]!.text : "",
        });
      if (boundary === "latest hint") f.context.sourceMessageId = answers.at(-1)!.id;
      if (boundary === "stale hint") f.context.sourceMessageId = "unrelated";
      if (boundary === "foreign thread") f.human.threadId = "foreign";
      const criterion = {
        id: "systems",
        priority: "hard" as const,
        expression: {
          kind: "atom" as const,
          id: "systems-atom",
          statement: "Build reliable systems",
        },
        sourceRefs:
          boundary === "explicit criterion source"
            ? [{ ...f.input.sourceRefs[0]!, id: "requirement", quote: "Build reliable systems" }]
            : [],
        definitionQuestions: [],
      };
      if (boundary.includes("criterion source"))
        f.human.blocks = [
          { kind: "text", text: `${f.input.intent.quote}. Build reliable systems` },
        ];
      const input =
        boundary === "bind"
          ? { operation: "bind" as const, roleId: null, intent: f.input.intent }
          : boundary.includes("criterion source")
            ? { ...f.input, criteria: [criterion] }
            : f.input;
      Object.assign(f.effect, { request: input });
      const result = executeRecruitingRoleMutation(
        f.prisma,
        boundary === "foreign actor" ? { ...actor, spaceId: "foreign" } : actor,
        { ...f.context, effectRequest: input },
        input,
      );
      if (boundary === "missing criterion source") {
        await expect(result).rejects.toMatchObject({
          name: "ZodError",
          issues: [
            expect.objectContaining({ path: ["criteria", 0, "sourceRefs"], code: "too_small" }),
          ],
        });
        expect(create).not.toHaveBeenCalled();
        return;
      }
      if (!["valid", "latest hint", "bind", "explicit criterion source"].includes(boundary)) {
        await expect(result).rejects.toThrow(IsolationError);
        expect(create).not.toHaveBeenCalled();
        return;
      }
      const saved = await result;
      expect(saved.status).toBe("saved");
      // Who wrote the message is not checked: it is recorded, never a reason to refuse.
      const cited = boundary === "latest hint" ? answers.at(-1)!.id : f.human.id;
      expect(saved.source).toMatchObject({
        id: `human-message:${cited}`,
        anchor: { kind: "message", messageId: cited, locator: "blocks[0].text" },
      });
      expect(saved.source).not.toHaveProperty("quote");
      if (boundary === "bind") return;
      expect(searchProgress.continueChangedRoleDiscovery).toHaveBeenCalledWith(
        f.tx,
        expect.objectContaining({
          userId: actor.userId,
          spaceId: actor.spaceId,
          roleId: f.stored.id,
        }),
        `revision:${f.row.id}`,
      );
      expect(
        saved.workspace?.revision.sourceRefs.map(
          (source) => source.anchor.kind === "message" && source.anchor.messageId,
        ),
      ).toEqual(expect.arrayContaining([f.human.id, ...answers.map((answer) => answer.id)]));
      expect(create).toHaveBeenCalledOnce();
      if (boundary === "explicit criterion source") {
        expect(saved.workspace?.revision.criteria).toEqual([criterion]);
        expect(saved.workspace?.revision.sourceRefs).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: `human-message:${cited}` })]),
        );
      }
    },
  );
});

describe("role save receipt replay", () => {
  const workspace = (f: ReturnType<typeof fixture>) => ({
    role: f.stored,
    revision: { ...f.row, createdAt: f.row.createdAt.toISOString() },
  });
  it("answers a repeated save from the role's own record without saving again", async () => {
    const f = fixture();
    const before = JSON.stringify(f.effect.result);
    expect(await executeRecruitingRoleMutation(f.prisma, actor, f.context, f.input)).toEqual({
      status: "saved",
      changed: true,
      source: f.saved.source,
      workspace: workspace(f),
    });
    expect(JSON.stringify(f.effect.result)).toBe(before);
    expect(f.tx.recruitingRole.create).not.toHaveBeenCalled();
    expect(f.tx.recruitingRoleRevision.create).not.toHaveBeenCalled();
  });
  it("returns the role as it is now when the recruiter changed it after the save", async () => {
    const f = fixture();
    const later = { ...f.row, id: "revision-3", revision: 3, preferences: ["Later choice"] };
    Object.assign(f.stored, { revision: 3, currentRevisionId: "revision-3" });
    f.tx.recruitingRoleRevision.findFirst.mockImplementation(async (query?: unknown) => {
      const { where } = query as { where: { id: string } };
      return [f.row, later].find((row) => row.id === where.id) ?? null;
    });
    const replayed = await executeRecruitingRoleMutation(f.prisma, actor, f.context, f.input);
    expect(replayed.workspace?.revision).toMatchObject({ id: "revision-3", revision: 3 });
  });
  it.each(["userId", "spaceId"] as const)(
    "rejects a foreign actor %s before replay",
    async (key) => {
      const f = fixture();
      await expect(
        executeRecruitingRoleMutation(f.prisma, { ...actor, [key]: "foreign" }, f.context, f.input),
      ).rejects.toThrow(IsolationError);
    },
  );
  it.each(["another role's revision", "wrong revision number", "no role", "full copy"])(
    "rejects a receipt with %s",
    async (boundary) => {
      const f = fixture();
      if (boundary === "another role's revision") f.row.roleId = "other-role";
      if (boundary === "wrong revision number") f.row.revision = 3;
      if (boundary === "no role") Object.assign(f.saved, { roleId: null, roleRevisionId: null });
      if (boundary === "full copy")
        Object.assign(f.effect, { result: { ...f.saved, workspace: workspace(f) } });
      await expect(
        executeRecruitingRoleMutation(f.prisma, actor, f.context, f.input),
      ).rejects.toThrow(IsolationError);
    },
  );
});

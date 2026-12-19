import type { Actor, RecruitingSourceRef } from "@rakazo/contracts";
import { boundDirectApprovalRequest } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import * as recruiting from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSendConfirmation } from "../../agent-session/tools/confirmation.js";
import { createEffectLedger } from "../../agent-session/tools/effects.js";
import { candidatesTool } from "../../agent-session/tools/recruiting/candidates.js";
import { researchTool, searchRequestSteps } from "../../agent-session/tools/recruiting/research.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "../search/people-search-runs.js";
import { readRoleState } from "./candidate-page.js";
import { postPeopleBeyondTarget } from "./post-beyond-target.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

// 12-16 prod (target 10, 17 counted while the first ten awaited review): the role's state read
// mixed two moments, a retried list call lost the request facts, the result said sourcing was
// authorized while lists were refused for the review, and how many people reached the chat
// depended on how many were shown before (0/8/9 → 17, 10 or 8+2 → 10). Reproduced first by the
// recruiter's tool-output investigation; these cases assert the fixed behaviour.
describePostgres("people found beyond the first ten (PostgreSQL)", () => {
  const suffix = crypto.randomUUID();
  const userId = `beyond-owner-${suffix}`;
  const spaceId = `beyond-space-${suffix}`;
  const organizationId = `beyond-org-${suffix}`;
  const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;

  beforeAll(async () => {
    const db = recruiting.createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({ data: { id: userId, name: "Owner", email: `${userId}@example.test` } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
    botId = (await prisma.bot.create({ data: { spaceId, userId, name: "Sourcer", color: "blue" } })).id;
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  const personKeys = (people: number) => Array.from({ length: people }, (_, i) => `linkedin:/in/beyond-${i}`);
  const keys = personKeys(17);

  /** A role asked for `target`, with `people` confirmed people in Results and `shown` listed in chat. */
  async function role(target: number, shown: number[], people = 17) {
    const keys = personKeys(people);
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Role search", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await recruiting.createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text: "At least seven years" }],
    });
    const ref: RecruitingSourceRef = {
      id: `source-${message.id}`,
      kind: "original_material",
      anchor: { kind: "message", messageId: message.id, locator: "text:0" },
      readState: "read",
      readAt: "2026-10-15T00:00:00.000Z",
    };
    const created = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id,
      expectedRevision: 0,
      title: "Software engineer",
      sourceRefs: [ref],
      preferences: [],
      definitionQuestions: [],
      criteria: [
        {
          id: "experience",
          verificationMethod: "profile",
          priority: "hard",
          expression: { kind: "atom", id: "experience", statement: "At least seven years" },
          sourceRefs: [ref],
          definitionQuestions: [],
        },
      ],
    });
    const roleId = created.role.id;
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: thread.id,
        status: "running",
        trigger: "user",
        sourceMessageId: message.id,
      },
    });
    await prisma.recruitingSearchRequest.create({
      data: { roleId, sourceMessageId: message.id, sourceSeq: message.seq, target, afterRound: 0 },
    });
    await prisma.recruitingCandidate.createMany({
      data: keys.map((candidateKey) => ({ roleId, candidateKey, creditedRequestId: message.id })),
    });
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Exa",
        slug: `beyond-${crypto.randomUUID()}`,
        transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    let firstEffect: string | undefined;
    for (const [index, candidateKey] of keys.entries()) {
      const profileUrl = `https://www.linkedin.com${candidateKey.slice("linkedin:".length)}`;
      const finding = { id: "experience", status: "confirmed", evidence: "Eight years in the role" };
      const binding = {
        roleId,
        requirementsRevision: 1,
        creationKey: `beyond-${suffix}-${roleId}-${index}`,
        runId: `agent_run_beyond_${index}`,
        createdAt: new Date().toISOString(),
        requestId: message.id,
        hardCriteria: [{ id: finding.id, statement: "At least seven years" }],
        candidateKeys: [],
      };
      const proof = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: run.id,
          kind: "mcp",
          status: "completed",
          idempotencyKey: binding.creationKey,
          request: boundDirectApprovalRequest(
            {
              connectorId: "mcp",
              resourceId: server.id,
              resourceRevision: server.revision,
              toolName: "agent_run",
            },
            { query: "Qualified engineers" },
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
          result: {
            recruitingSearchBinding: binding,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  id: binding.runId,
                  status: "completed",
                  output: {
                    structured: {
                      people: [{ name: "Example", linkedin_url: profileUrl, hard_criteria: [finding] }],
                    },
                    grounding: [{ field: "structured.people[0]", citations: [{ url: profileUrl }] }],
                  },
                }),
              },
            ],
          },
        },
      });
      firstEffect ??= proof.id;
      await recruiting.saveExaAssessment(prisma, roleId, candidateKey, 1, {
        creationKey: binding.creationKey,
        runId: binding.runId,
        sourceEffectId: proof.id,
        createdAt: new Date().toISOString(),
        requestId: message.id,
        sourceUrls: ["https://example.test/profile"],
        hardCriteria: [
          {
            id: "experience",
            statement: "At least seven years",
            status: "confirmed",
            evidence: "Eight years in the role",
            sourceUrls: ["https://example.test/profile"],
          },
        ],
      });
    }
    const artifact = await prisma.artifact.create({
      data: {
        userId,
        spaceId,
        groupId: thread.groupId,
        name: "history.json",
        mimeType: "application/json",
        hash: "a".repeat(64),
        size: 2,
        storageKey: `history/${roleId}`,
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: firstEffect!,
        roleId,
        roleRevisionId: created.revision.id,
        artifactId: artifact.id,
        artifactHash: artifact.hash,
        observedAt: new Date(),
        rowCount: keys.length,
      },
    });
    await prisma.recruitingCandidateOccurrence.createMany({
      data: keys.map((candidateKey, rowIndex) => ({
        pageId: firstEffect!,
        roleId,
        rowIndex,
        candidateKey,
        name: `Person ${rowIndex}`,
        issues: [],
      })),
    });
    let cursor = 0;
    for (const [i, n] of shown.entries()) {
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId,
          round: i + 1,
          candidateKeys: keys.slice(cursor, cursor + n),
          effectId: crypto.randomUUID(),
          ownerBotId: botId,
        },
      });
      cursor += n;
    }
    const scope = { ...actor, threadId: thread.id, botId, roleId, sessionId: thread.id, hideVendors: true };
    return { roleId, run, message, scope };
  }

  const shownInChat = async (roleId: string) =>
    (await prisma.recruitingCalibrationRound.findMany({ where: { roleId } })).flatMap((r) => r.candidateKeys);

  it.each([[[0]], [[8]], [[9]], [[10]], [[8, 2]]])(
    "lists only the first ten before the review whatever was shown before (%j), and the rest once after it",
    async (shown) => {
      const f = await role(10, shown.filter((n) => n > 0));
      for (let i = 0; i < 2; i++) await postPeopleBeyondTarget({ prisma }, f.scope, 0);
      const before = (await readRoleState(prisma, actor, f.roleId))!;
      expect(new Set(await shownInChat(f.roleId)).size).toBe(10);
      expect(before.people.shownInChat).toBe(10);
      expect(before.counted).toBe(17);
      expect(before.qualifyingNotShownInChat).toHaveLength(7);
      expect(before.people.qualifyingNotShownInChat).toBe(7);

      await prisma.recruitingCalibrationRound.updateMany({
        where: { roleId: f.roleId },
        data: { approvedAt: new Date(), approvedByUserId: userId },
      });
      await prisma.run.update({ where: { id: f.run.id }, data: { status: "completed", completedAt: new Date() } });
      for (let i = 0; i < 2; i++) await postPeopleBeyondTarget({ prisma }, f.scope, 0);
      const listed = await shownInChat(f.roleId);
      expect(listed).toHaveLength(17);
      expect(new Set(listed).size).toBe(17);
      expect(await prisma.externalEffect.count({ where: { kind: "recruiting_research", status: "executing", run: { threadId: f.scope.threadId } } })).toBe(0);
    },
    30_000,
  );

  // Prod Creatify 12-18: target 300 met, one list of 50 per save left 117 counted people out of
  // the chat, and the role reading while later lists landed said 83 were posted when 183 were.
  it("posts every counted person beyond the target in one call, list after list", async () => {
    const f = await role(10, [10], 130);
    await prisma.recruitingCalibrationRound.updateMany({
      where: { roleId: f.roleId },
      data: { approvedAt: new Date(), approvedByUserId: userId },
    });
    expect(await postPeopleBeyondTarget({ prisma }, f.scope, 0)).toBe(120);
    const lists = await prisma.recruitingCalibrationRound.findMany({ where: { roleId: f.roleId } });
    expect(lists.map((list) => list.candidateKeys.length).sort((a, b) => a - b)).toEqual([10, 20, 50, 50]);
    expect(new Set(lists.flatMap((list) => list.candidateKeys)).size).toBe(130);
    expect((await readRoleState(prisma, actor, f.roleId))!.qualifyingNotShownInChat).toHaveLength(0);
  }, 60_000);

  // Prod Creatify 12-18: asked for the 326 counted people, the only export wrote all 631 saved.
  it("exports exactly the people the one count credits to the request", async () => {
    const f = await role(10, [10], 25);
    await prisma.recruitingCandidate.create({ data: { roleId: f.roleId, candidateKey: "linkedin:/in/saved-not-verified" } });
    const counted = (await readRoleState(prisma, actor, f.roleId))!.counted;
    expect(counted).toBe(25);
    const file = await recruiting.recruitingClientHandoff(prisma, actor, { roleId: f.roleId, counted: true });
    expect(file.items).toHaveLength(counted);
    expect(file.items.map((row) => row.candidateKey)).not.toContain("linkedin:/in/saved-not-verified");
    expect(file.items.every((row) => "grade" in row)).toBe(true);
  }, 60_000);

  it("marks a refused post failed and posts on the retry under the same record", async () => {
    const f = await role(10, []);
    let refused = false;
    const flaky = prisma.$extends({
      query: {
        recruitingCalibrationRound: {
          async create({ args, query }) {
            if (!refused) {
              refused = true;
              throw new Error("connection reset");
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    const posts = () =>
      prisma.externalEffect.findMany({
        where: { runId: f.run.id, idempotencyKey: { startsWith: "recruiting-beyond-target:" } },
        select: { status: true },
      });
    await postPeopleBeyondTarget({ prisma: flaky }, f.scope, 0);
    expect(refused).toBe(true);
    expect(await shownInChat(f.roleId)).toHaveLength(0);
    expect(await posts()).toEqual([{ status: "failed" }]);
    // The next save or turn end tries again under the same record.
    await postPeopleBeyondTarget({ prisma: flaky }, f.scope, 0);
    expect(await shownInChat(f.roleId)).toHaveLength(10);
    expect(await posts()).toEqual([{ status: "completed" }]);
  }, 30_000);

  it("reads one moment while a list is saved, and gives a retried list call the same request facts", async () => {
    const f = await role(25, []);
    const ledger = createEffectLedger(prisma);
    const call = {
      scope: f.scope,
      operationId: f.run.id,
      invocationId: crypto.randomUUID(),
      signal: new AbortController().signal,
      memo: { getMemo: async () => undefined, setMemo: async () => {} },
      progress: () => {},
      services: { effects: ledger, confirmation: createSendConfirmation({ prisma, effects: ledger }) },
    };
    const input = {
      operation: "calibration_round",
      replyLanguage: "en",
      requestId: f.message.id,
      candidateKeys: keys.slice(0, 10),
    };
    // Hold the state read between its two halves while the list is saved.
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    let seen!: () => void;
    const started = new Promise<void>((resolve) => (seen = resolve));
    const held = prisma.$extends({
      query: {
        recruitingRole: {
          async findFirst({ args, query }) {
            if ((args as { select?: { id?: boolean } }).select?.id) await gate;
            return query(args);
          },
        },
        recruitingCandidateOccurrence: {
          async findMany({ args, query }) {
            const rows = await query(args);
            seen();
            return rows;
          },
        },
      },
    }) as unknown as PrismaClient;
    const mixed = candidatesTool({ prisma: held, artifacts: {}, events: {} } as never).run(
      { operation: "request_state" },
      { ...call, invocationId: crypto.randomUUID() } as never,
    ) as Promise<{ qualifyingNotShownInChat: unknown[]; people: { qualifyingNotShownInChat: number } }>;
    await Promise.race([started, new Promise((resolve) => setTimeout(resolve, 4_000))]);
    const tool = researchTool({
      prisma,
      artifacts: { put: async () => ({ id: crypto.randomUUID() }) },
      events: { notify: async () => {}, publishTransient: async () => {} },
    } as never);
    const fresh = (await tool.run(input, call as never)) as Record<string, unknown>;
    const replay = (await tool.run(input, call as never)) as Record<string, unknown>;
    resume();
    const read = await mixed;
    expect(read.qualifyingNotShownInChat).toHaveLength(read.people.qualifyingNotShownInChat);
    expect(fresh.status).toBe("published");
    expect(fresh.requestAuthorized).toBeUndefined();
    expect(replay.requestAfterList).toEqual(fresh.requestAfterList);
    expect(replay.requestAfterList).toMatchObject({ awaitingFirstTenReview: true, listRoomBeforeReview: 0 });
    // Stage 12-16 (gap board S20): the list of 2 that took the chat to 10 left no chat count in its
    // receipt, and the role told the recruiter "shown you 8" from its run-start read.
    // Stage 5989036d: the role said "eight more are in Results" from its run-start read after its own
    // list had shown five of them; the receipt states how many counted people the chat lacks.
    expect(fresh.requestAfterList).toMatchObject({
      shownInChat: 10,
      countedUnconfirmed: expect.any(Number),
      qualifyingNotShownInChat: expect.any(Number),
    });
  }, 30_000);
  it("starts the search when a bookkeeping step it carries is refused, and says what was not saved", async () => {
    // Stage 12-16 (S22): "Start the search" on a new role sent roundAccepted with the first search;
    // approving a round that does not exist refused the whole dispatch. Development standard 11:
    // bookkeeping never stops the recruiter's ask; the refusal is reported beside the search.
    const f = await role(10, []);
    const ledger = createEffectLedger(prisma);
    const call = {
      scope: f.scope,
      operationId: f.run.id,
      invocationId: crypto.randomUUID(),
      signal: new AbortController().signal,
      memo: { getMemo: async () => undefined, setMemo: async () => {} },
      progress: () => {},
      services: { effects: ledger, confirmation: createSendConfirmation({ prisma, effects: ledger }) },
    };
    const notes = new Map<string, string[]>();
    const steps = searchRequestSteps(
      {
        prisma,
        artifacts: {},
        events: { notify: async () => {}, publishTransient: async () => {} },
      } as never,
      notes,
    );
    const args = await steps(call as never, { route: { toolName: "agent_run" } } as never, {
      query: "Engineers",
      roundAccepted: { summary: "Start the search", intent: { basis: "direct", quote: "Start the search" } },
    });
    expect(args).toEqual({ query: "Engineers" });
    expect(await prisma.recruitingCalibrationRound.count({ where: { roleId: f.roleId } })).toBe(0);
    expect(notes.get(call.invocationId)).toEqual([expect.stringMatching(/^roundAccepted was not saved: ./)]);
  }, 30_000);
});

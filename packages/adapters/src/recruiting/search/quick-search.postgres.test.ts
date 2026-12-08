import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import * as recruiting from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalArtifactStore } from "../../artifacts.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "./people-search-runs.js";
import { runQuickPeopleSearch } from "./quick-search.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("quick people search beside a deep search (PostgreSQL)", () => {
  const suffix = crypto.randomUUID();
  const userId = `quick-owner-${suffix}`;
  const spaceId = `quick-space-${suffix}`;
  const organizationId = `quick-org-${suffix}`;
  const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  let dir: string;

  beforeAll(async () => {
    const db = recruiting.createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    dir = await mkdtemp(join(tmpdir(), "quick-search-"));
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
    await rm(dir, { recursive: true, force: true });
  });

  it("saves the quick search's people graded by the judge, counts the confirmed ones and tells the role once", async () => {
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Role", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await recruiting.createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text: "Find 20 SREs with Kubernetes" }],
    });
    const ref = {
      id: `source-${message.id}`,
      kind: "original_material" as const,
      anchor: { kind: "message" as const, messageId: message.id, locator: "text:0" },
      readState: "read" as const,
      readAt: "2026-12-08T00:00:00.000Z",
    };
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id,
      expectedRevision: 0,
      title: "SRE",
      sourceRefs: [ref],
      preferences: [],
      definitionQuestions: [],
      criteria: [
        {
          id: "k8s",
          verificationMethod: "profile",
          priority: "hard",
          expression: { kind: "atom", id: "k8s", statement: "Kubernetes in production" },
          sourceRefs: [ref],
          definitionQuestions: [],
        },
      ],
    });
    const roleId = role.role.id;
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: thread.id, status: "running", trigger: "user", sourceMessageId: message.id },
    });
    const scope = { ...actor, roleId, threadId: thread.id, botId };
    await prisma.$transaction((tx) => recruiting.setRoleSearchTarget(tx, scope, message, { asked: 20 }));
    const { hardCriteria, revision } = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    const server = await prisma.mcpServer.create({
      data: {
        spaceId, userId, name: "Exa", slug: `exa-${suffix}`, transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const creationKey = `deep-${suffix}`;
    const creation = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: "people-search__agent_run", idempotencyKey: creationKey,
        status: "completed", recruitingExaSource: true,
        request: ["__rakazoCatalogTool", "direct", {
          route: { connectorId: "mcp", resourceId: server.id, resourceRevision: server.revision, toolName: "agent_run" },
          args: { query: "Site reliability engineers in Austin with Kubernetes" },
        }],
        result: {
          content: [{ type: "text", text: JSON.stringify({ id: "agent_run_deep", status: "running" }) }],
          recruitingSearchBinding: {
            roleId, requestId: message.id, maxPeople: 10, requirementsRevision: revision,
            creationKey, createdAt: new Date().toISOString(), runId: "agent_run_deep",
            hardCriteria, candidateKeys: [],
          },
        },
      },
    });
    const person = (slug: string, text: string) => ({
      url: `https://www.linkedin.com/in/${slug}`,
      title: slug,
      text,
      entities: [{ properties: { name: slug, location: "Austin, TX", workHistory: [{ title: "SRE", company: { name: "Acme" } }] } }],
    });
    const fetch = vi.fn(async () =>
      Response.json({
        results: [
          person("ada", "Ran Kubernetes clusters in production for five years."),
          person("bo", "Linux admin."),
          { url: "https://example.com/not-a-person", text: "x" },
        ],
        costDollars: { total: 0.006 },
      }),
    );
    const criteria = vi.fn(async (state: Record<string, unknown>) =>
      new Map([[
        "k8s",
        String(state.profile).includes("Kubernetes")
          ? { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes clusters in production for five years." }
          : { level: "silent" as const, confidence: 0.8, against: 0 },
      ]]),
    );
    const wakeSessions = vi.fn(async () => undefined);
    const deps = {
      prisma,
      artifacts: new LocalArtifactStore(dir),
      events: { wakeSessions },
      judge: { resolve: async () => ({ criteria }) },
      fetch: fetch as unknown as typeof globalThis.fetch,
      apiKey: "offline-test",
    };
    const payload = { threadId: thread.id, botId, creationEffectId: creation.id };
    await runQuickPeopleSearch(deps, payload);

    const saved = await prisma.recruitingCandidate.findMany({ where: { roleId }, select: { candidateKey: true } });
    expect(saved.map((row) => row.candidateKey).sort()).toEqual(["linkedin:/in/ada", "linkedin:/in/bo"]);
    const grades = await recruiting.readOriginalExaGrades(prisma, roleId);
    expect(grades.get("linkedin:/in/ada")).toMatchObject({ grade: "Strong", score: 100 });
    expect(grades.get("linkedin:/in/bo")).toMatchObject({ grade: "Uncertain", score: 0 });
    const facts = (await recruiting.roleRequestFacts(prisma, scope, [roleId])).get(roleId)!;
    expect(facts.candidates.get("linkedin:/in/ada")?.state).toBe("verified");
    // Someone the judge could not confirm is saved but does not count toward the target.
    expect(facts.candidates.get("linkedin:/in/bo")?.state).not.toBe("verified");
    const assessment = await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey: "linkedin:/in/ada" },
    });
    expect(assessment.exaEvidence).toMatchObject({
      creationKey: `${creationKey}:quick`,
      hardCriteria: [{ id: "k8s", status: "confirmed", judgeLevel: "strong" }],
    });
    // The deep search still owns its discovery slot.
    expect(
      await prisma.recruitingSearchRequest.findFirst({ where: { roleId }, select: { activeSearchKey: true } }),
    ).toMatchObject({ activeSearchKey: null });
    const wakes = await prisma.sessionInput.findMany({
      where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], equals: `recruiting-quick-search:${creation.id}` } },
    });
    expect(wakes).toHaveLength(1);
    expect(wakeSessions).toHaveBeenCalledTimes(1);

    // A replayed job neither searches nor saves nor wakes again.
    await runQuickPeopleSearch(deps, payload);
    expect(await prisma.recruitingCandidate.count({ where: { roleId } })).toBe(2);
    expect(wakeSessions).toHaveBeenCalledTimes(1);
  });
});

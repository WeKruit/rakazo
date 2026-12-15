import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import * as recruiting from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalArtifactStore } from "../../artifacts.js";
import type { CriterionVerdict } from "../judge/judge.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "./people-search-runs.js";
import { runQuickPeopleSearch } from "./quick-search.js";
import { postPeopleBeyondTarget } from "../candidates/post-beyond-target.js";
import { gradeSuppliedPeople } from "../candidates/supplied-people.js";
import { rejudgeSavedPeople, savedProfileTexts } from "../candidates/rejudge-saved.js";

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
    const rowsBeforeGrade: number[] = [];
    const criteria = vi.fn(async (state: Record<string, unknown>) => {
      rowsBeforeGrade.push(await prisma.recruitingCandidate.count({ where: { roleId } }));
      return new Map([[
        "k8s",
        String(state.profile).includes("Kubernetes")
          ? { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes clusters in production for five years." }
          : { level: "silent" as const, confidence: 0.8, against: 0 },
      ]]);
    });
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
    // The people are in Results with their profile before the judge answers for any of them.
    expect(rowsBeforeGrade).toEqual([2, 2]);
    // The search follows the role's saved brief, as the deep search does (stage 12-15: it sent only
    // the agent's query, so the recruiter's preferences and ideals never reached it).
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).objective).toContain("## Requirements");

    const saved = await prisma.recruitingCandidate.findMany({ where: { roleId }, select: { candidateKey: true } });
    expect(saved.map((row) => row.candidateKey).sort()).toEqual(["linkedin:/in/ada", "linkedin:/in/bo"]);
    const grades = await recruiting.readOriginalExaGrades(prisma, roleId);
    expect(grades.get("linkedin:/in/ada")).toMatchObject({ grade: "Strong", score: 100 });
    expect(grades.get("linkedin:/in/bo")).toMatchObject({ grade: "Uncertain", score: 0 });
    // The grade's reason is the judge's reading of each requirement, where Results reads it.
    expect(grades.get("linkedin:/in/ada")?.reason).toBe(
      "Kubernetes in production: “Ran Kubernetes clusters in production for five years.”",
    );
    expect(grades.get("linkedin:/in/bo")?.reason).toBe("Kubernetes in production: not shown on the profile");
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

    // Round X 12-10 (pause): a pause that lands while the search call runs saves nobody new.
    const paused = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: creation.kind, idempotencyKey: `${creationKey}-paused`, status: "completed",
        recruitingExaSource: true, request: creation.request as never, result: creation.result as never,
      },
    });
    fetch.mockImplementationOnce(async () => {
      await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { stoppedAt: new Date() } });
      return Response.json({ results: [person("cy", "Ran Kubernetes clusters in production.")], costDollars: { total: 0.003 } });
    });
    await runQuickPeopleSearch(deps, { ...payload, creationEffectId: paused.id });
    expect(await prisma.recruitingCandidate.count({ where: { roleId } })).toBe(2);
    await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { stoppedAt: null } });

    // Round X 12-10 (change-mid): after a hard requirement was added, the re-check said
    // "not stated" for it, the person still counted on their Strong grade, and the role's facts
    // listed no unconfirmed requirement, so the role told the recruiter everyone met the new one.
    const current = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId }, select: { revision: true } });
    const hard = (id: string, statement: string) => ({
      id, verificationMethod: "profile" as const, priority: "hard" as const,
      expression: { kind: "atom" as const, id, statement }, sourceRefs: [ref], definitionQuestions: [],
    });
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: current.revision, title: "SRE", sourceRefs: [ref], preferences: [],
      definitionQuestions: [], criteria: [hard("k8s", "Kubernetes in production"), hard("fintech", "Worked at a payments company")],
    });
    const after = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    const urls = ["https://www.linkedin.com/in/ada"];
    await recruiting.saveExaAssessment(prisma, roleId, "linkedin:/in/ada", after.revision, {
      creationKey: `recheck-${suffix}`, runId: "agent_run_recheck", sourceEffectId: creation.id,
      createdAt: new Date().toISOString(), requestId: message.id, sourceUrls: urls,
      hardCriteria: [
        { id: "k8s", statement: "Kubernetes in production", status: "confirmed", evidence: "Ran Kubernetes clusters in production for five years.", sourceUrls: urls, sources: [{ url: urls[0]!, scope: "finding" as const }] },
        { id: "fintech", statement: "Worked at a payments company", status: "insufficient", evidence: "No payments employer is named.", sourceUrls: urls, sources: [{ url: urls[0]!, scope: "finding" as const }] },
      ],
    });
    const rechecked = (await recruiting.roleRequestFacts(prisma, scope, [roleId])).get(roleId)!;
    expect(rechecked.candidates.get("linkedin:/in/ada")?.state).toBe("verified");
    expect(rechecked.openRequirements.get("linkedin:/in/ada")).toEqual(["Worked at a payments company"]);

    // PM review 12-14 (T15): after the requirement change, people already shown are re-read by the
    // judge (the recruiter's card), and that re-check's grade replaces the first one (P2). Prod
    // 12-15: everyone the request names is read whole once more, even someone already re-checked
    // at these requirements, so a re-check after the judge improved is not skipped.
    const texts = await savedProfileTexts(prisma, actor, roleId, ["linkedin:/in/ada", "linkedin:/in/bo", "linkedin:/in/nobody"]);
    expect([...texts.keys()].sort()).toEqual(["linkedin:/in/ada", "linkedin:/in/bo"]);
    expect(texts.get("linkedin:/in/bo")).toBe("Linux admin.");
    wakeSessions.mockClear();
    const rejudge = vi.fn(async (_state: Record<string, unknown>, questions: readonly { id: string }[]) =>
      new Map(questions.map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Linux admin." }])),
    );
    const request = { threadId: thread.id, botId, runId: run.id, roleId, requirementsRevision: after.revision, candidateKeys: ["linkedin:/in/ada", "linkedin:/in/bo"] };
    fetch.mockClear();
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } }, request);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(rejudge).toHaveBeenCalledTimes(2);
    expect(rejudge.mock.calls.map((call) => String(call[0].profile)).sort()).toEqual([
      "Linux admin.",
      "Ran Kubernetes clusters in production for five years.",
    ]);
    expect(rejudge.mock.calls[0]![1].map((q) => q.id)).toEqual(["k8s", "fintech"]);
    const regraded = await recruiting.readOriginalExaGrades(prisma, roleId);
    expect(regraded.get("linkedin:/in/bo")).toMatchObject({ grade: "Strong", score: 100 });
    // The role is told, with the saved facts, as when the search's own re-check finishes.
    const notices = await prisma.sessionInput.findMany({
      where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], string_starts_with: "recruiting-rejudge:" } },
      select: { payload: true },
    });
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices[0]!.payload)).toContain('\\"candidateKey\\":\\"linkedin:/in/bo\\"');
    expect(wakeSessions).toHaveBeenCalled();
    // A replayed job, or one queued under older requirements, reads nobody again. Stage 12-15: a
    // retry after the role's notice was lost (its transaction timed out) still tells the role once.
    await prisma.sessionInput.deleteMany({
      where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], string_starts_with: "recruiting-rejudge:" } },
    });
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } }, request);
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } }, request);
    expect(
      await prisma.sessionInput.count({
        where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], string_starts_with: "recruiting-rejudge:" } },
      }),
    ).toBe(1);
    await rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } },
      { ...request, requirementsRevision: after.revision - 1, candidateKeys: ["linkedin:/in/ada"] },
    );
    expect(rejudge).toHaveBeenCalledTimes(2);
    // A later request reads the person it names again.
    await rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } },
      { ...request, invocationId: "later-call", candidateKeys: ["linkedin:/in/bo"] },
    );
    expect(rejudge).toHaveBeenCalledTimes(3);
  });

  it("offers people already in our pool (any account's) to a new role first, reuses only those who really fit, and pays only for the rest", async () => {
    const otherUserId = `quick-other-${suffix}`;
    await prisma.user.create({ data: { id: otherUserId, name: "Other", email: `${otherUserId}@example.test` } });
    const saved = (ownerUserId: string, slug: string, title: string) =>
      prisma.recruitingSavedProfile.create({
        data: {
          spaceId, ownerUserId, personKey: `linkedin:/in/${slug}`, provider: "people_search",
          sourceEffectId: `earlier-${slug}`, fetchedAt: new Date(),
          profile: { headline: null, experience: [{ title, company_name: "Acme" }], education: [] },
        },
      });
    // Found for earlier roles, by this account or another: the pool is ours, shared across accounts.
    await saved(userId, "kai", "Kubernetes Site Reliability Engineer");
    await saved(userId, "lu", "Pastry chef");
    await saved(userId, "ny", "Site Reliability Engineer");
    await saved(userId, "zed", "Kubernetes Site Reliability Engineer");
    await saved(otherUserId, "mo", "Kubernetes Site Reliability Engineer");

    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Role B", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await recruiting.createThreadMessage(prisma, {
      threadId: thread.id, role: "user", blocks: [{ kind: "text", text: "Find 3 SREs with Kubernetes" }],
    });
    const ref = {
      id: `source-${message.id}`, kind: "original_material" as const,
      anchor: { kind: "message" as const, messageId: message.id, locator: "text:0" },
      readState: "read" as const, readAt: "2026-12-13T00:00:00.000Z",
    };
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id, expectedRevision: 0, title: "SRE B", sourceRefs: [ref],
      preferences: [], definitionQuestions: [],
      criteria: [{
        id: "k8s", verificationMethod: "profile", priority: "hard",
        expression: { kind: "atom", id: "k8s", statement: "Kubernetes in production" },
        sourceRefs: [ref], definitionQuestions: [],
      }, {
        id: "fintech", verificationMethod: "profile", priority: "preferred",
        expression: { kind: "atom", id: "fintech", statement: "Worked in fintech" },
        sourceRefs: [ref], definitionQuestions: [],
      }],
    });
    const roleId = role.role.id;
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: thread.id, status: "running", trigger: "user", sourceMessageId: message.id },
    });
    const scope = { ...actor, roleId, threadId: thread.id, botId };
    await prisma.$transaction((tx) => recruiting.setRoleSearchTarget(tx, scope, message, { asked: 3 }));
    const { hardCriteria, revision } = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    const server = await prisma.mcpServer.create({
      data: {
        spaceId, userId, name: "Exa", slug: `exa-pool-${suffix}`, transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const creationKey = `deep-pool-${suffix}`;
    const creation = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: "people-search__agent_run", idempotencyKey: creationKey,
        status: "completed", recruitingExaSource: true,
        request: ["__rakazoCatalogTool", "direct", {
          route: { connectorId: "mcp", resourceId: server.id, resourceRevision: server.revision, toolName: "agent_run" },
          args: { query: "Kubernetes site reliability engineers" },
        }],
        result: {
          content: [{ type: "text", text: JSON.stringify({ id: "agent_run_pool", status: "running" }) }],
          recruitingSearchBinding: {
            roleId, requestId: message.id, maxPeople: 3, requirementsRevision: revision,
            creationKey, createdAt: new Date().toISOString(), runId: "agent_run_pool",
            hardCriteria, candidateKeys: [],
          },
        },
      },
    });
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push({ url, ...body });
      if (url.endsWith("/contents"))
        return Response.json({
          results: (body.urls as string[]).map((u) => ({
            url: u, title: u, text: u.includes("kai")
              ? "Ran Kubernetes in production at a payments company."
              : u.includes("zed") ? "Ran Kubernetes in production at a game studio." : "Bakes bread.",
          })),
          costDollars: { total: 0.002 },
        });
      return Response.json({
        results: [{ url: "https://www.linkedin.com/in/new", title: "new", text: "Kubernetes in production since 2019." }],
        costDollars: { total: 0.01 },
      });
    });
    const criteria = vi.fn(async (state: Record<string, unknown>, questions: readonly { id: string }[]) => {
      const profile = String(state.profile);
      const answers = new Map<string, CriterionVerdict>([["k8s", profile.includes("Kubernetes")
        ? { level: "strong", confidence: 0.9, against: 0, evidence: "Kubernetes in production" }
        : { level: "silent", confidence: 0.8, against: 0 }]]);
      if (questions.some((q) => q.id === "fintech"))
        answers.set("fintech", profile.includes("payments")
          ? { level: "strong", confidence: 0.9, against: 0, evidence: "a payments company" }
          : { level: "opposite", confidence: 0.8, against: 1, evidence: "a game studio" });
      return answers;
    });
    await runQuickPeopleSearch(
      {
        prisma, artifacts: new LocalArtifactStore(dir), events: { wakeSessions: vi.fn(async () => undefined) },
        judge: { resolve: async () => ({ criteria }) },
        fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test",
      },
      { threadId: thread.id, botId, creationEffectId: creation.id },
    );
    // The pool's matching profiles were offered and re-read, whichever account found them; the paid
    // search was asked for the people still missing (plus the people it must skip).
    const contents = bodies.filter((b) => String(b.url).endsWith("/contents"));
    expect(contents.flatMap((b) => b.urls as string[]).sort()).toEqual([
      "https://www.linkedin.com/in/kai",
      "https://www.linkedin.com/in/mo",
      "https://www.linkedin.com/in/zed",
    ]);
    const search = bodies.find((b) => String(b.url).endsWith("/search"));
    expect(search?.numResults).toBe(3);
    const rows = await prisma.recruitingCandidate.findMany({ where: { roleId }, select: { candidateKey: true } });
    expect(rows.map((row) => row.candidateKey).sort()).toEqual(["linkedin:/in/kai", "linkedin:/in/new"]);
    const grades = await recruiting.readOriginalExaGrades(prisma, roleId);
    expect(grades.get("linkedin:/in/kai")).toMatchObject({ grade: "Strong" });
    // A word match the judge did not confirm (ny) and a person who meets the hard requirement but
    // contradicts the recruiter's nice-to-have (zed) do not join the role; each pool person was read
    // once against the hard requirements and the nice-to-haves, the new person once.
    expect(criteria).toHaveBeenCalledTimes(4);
    expect(criteria.mock.calls[0]?.[1].map((q) => q.id)).toEqual(["k8s", "fintech"]);
    await prisma.user.deleteMany({ where: { id: otherUserId } });
  });

  // Round AZ 12-11: a role waiting on the recruiter's card had 35 such people reach the chat only
  // after the answer; a run paused on a card posts them as they are saved.
  for (const cardWaiting of [false, true])
  it(`posts people found after the target is met in the role's chat itself, once${cardWaiting ? ", while a card waits" : ""}`, async () => {
    // User decision 12-10 17:09 (card): rounds AA–AD kept such people in Results only, because the
    // role chose not to post past the number asked; the system posts them now.
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Beyond", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await recruiting.createThreadMessage(prisma, {
      threadId: thread.id, role: "user", blocks: [{ kind: "text", text: "Find 2 SREs with Kubernetes" }],
    });
    const ref = {
      id: `source-${message.id}`, kind: "original_material" as const,
      anchor: { kind: "message" as const, messageId: message.id, locator: "text:0" },
      readState: "read" as const, readAt: "2026-12-08T00:00:00.000Z",
    };
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id, expectedRevision: 0, title: "SRE", sourceRefs: [ref],
      preferences: [], definitionQuestions: [], criteria: [{
        id: "k8s", verificationMethod: "profile", priority: "hard",
        expression: { kind: "atom", id: "k8s", statement: "Kubernetes in production" },
        sourceRefs: [ref], definitionQuestions: [],
      }],
    });
    const roleId = role.role.id;
    await prisma.thread.update({ where: { id: thread.id }, data: { activeRecruitingRoleId: roleId } });
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: thread.id, status: "running", trigger: "user", sourceMessageId: message.id },
    });
    const scope = { ...actor, roleId, threadId: thread.id, botId };
    await prisma.$transaction((tx) => recruiting.setRoleSearchTarget(tx, scope, message, { asked: 2 }));
    const { hardCriteria, revision } = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    const server = await prisma.mcpServer.create({
      data: {
        spaceId, userId, name: "Exa beyond", slug: `exa-beyond-${cardWaiting}-${suffix}`, transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const creationKey = `deep-beyond-${cardWaiting}-${suffix}`;
    const creation = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: "people-search__agent_run", idempotencyKey: creationKey,
        status: "completed", recruitingExaSource: true,
        request: ["__rakazoCatalogTool", "direct", {
          route: { connectorId: "mcp", resourceId: server.id, resourceRevision: server.revision, toolName: "agent_run" },
          args: { query: "Site reliability engineers with Kubernetes" },
        }],
        result: {
          content: [{ type: "text", text: JSON.stringify({ id: "agent_run_beyond", status: "running" }) }],
          recruitingSearchBinding: {
            roleId, requestId: message.id, maxPeople: 10, requirementsRevision: revision,
            creationKey, createdAt: new Date().toISOString(), runId: "agent_run_beyond",
            hardCriteria, candidateKeys: [],
          },
        },
      },
    });
    const person = (slug: string) => ({
      url: `https://www.linkedin.com/in/${slug}`, title: slug, text: `${slug} ran Kubernetes clusters in production.`,
      entities: [{ properties: { name: slug, location: "Austin, TX", workHistory: [{ title: "SRE", company: { name: "Acme" } }] } }],
    });
    const fetch = vi.fn(async () =>
      Response.json({ results: [person("dee"), person("eli")], costDollars: { total: 0.006 } }),
    );
    const criteria = vi.fn(async () =>
      new Map([["k8s", { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes clusters in production." }]]),
    );
    const deps = {
      prisma, artifacts: new LocalArtifactStore(dir), events: { wakeSessions: vi.fn(async () => undefined) },
      judge: { resolve: async () => ({ criteria }) },
      fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test",
    };
    // The role's turn has ended by the time the search's people are saved, or waits on a card.
    await prisma.run.update({
      where: { id: run.id },
      data: cardWaiting ? { status: "waiting_input" } : { status: "completed", completedAt: new Date() },
    });
    await runQuickPeopleSearch(deps, { threadId: thread.id, botId, creationEffectId: creation.id });

    const rounds = await prisma.recruitingCalibrationRound.findMany({ where: { roleId } });
    expect(rounds).toHaveLength(1);
    expect([...rounds[0]!.candidateKeys].sort()).toEqual(["linkedin:/in/dee", "linkedin:/in/eli"]);
    const listed = await prisma.message.findMany({ where: { threadId: thread.id, role: "bot" } });
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed[0]!.blocks)).toContain(rounds[0]!.effectId);
    expect(await recruiting.roleRequestState(prisma, scope, roleId)).toMatchObject({ qualifyingNotShownInChat: [] });
    // Posted under a run of its own, settled at once, so the role's next turn can open; or under
    // the run waiting on the card, which keeps waiting.
    const posting = await prisma.run.findUniqueOrThrow({ where: { id: listed[0]!.runId! } });
    if (cardWaiting) expect(posting).toMatchObject({ id: run.id, status: "waiting_input" });
    else {
      expect(posting).toMatchObject({ trigger: "recruiting_research", status: "completed" });
      expect(posting.id).not.toBe(run.id);
    }

    // Nobody is left to post: a later call (a turn ending) posts nothing.
    await postPeopleBeyondTarget({ prisma }, { userId, spaceId, threadId: thread.id, botId });
    expect(await prisma.recruitingCalibrationRound.count({ where: { roleId } })).toBe(1);
    expect(await prisma.message.count({ where: { threadId: thread.id, role: "bot" } })).toBe(1);
  });
  it("reads and grades a person the recruiter added by LinkedIn link, as a searched person", async () => {
    // Prod 12-14: a person added from a pasted link showed as "Unnamed candidate" with no grade.
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Supplied", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await recruiting.createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text: "Add this person https://www.linkedin.com/in/zoe-supplied" }],
    });
    const ref = {
      id: `source-${message.id}`, kind: "original_material" as const,
      anchor: { kind: "message" as const, messageId: message.id, locator: "text:0" },
      readState: "read" as const, readAt: "2026-12-14T00:00:00.000Z",
    };
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: thread.id, expectedRevision: 0, title: "SRE", sourceRefs: [ref], preferences: [],
      definitionQuestions: [],
      criteria: [{
        id: "k8s", verificationMethod: "profile", priority: "hard",
        expression: { kind: "atom", id: "k8s", statement: "Kubernetes in production" },
        sourceRefs: [ref], definitionQuestions: [],
      }, {
        id: "fintech", verificationMethod: "profile", priority: "preferred",
        expression: { kind: "atom", id: "fintech", statement: "Worked in fintech" },
        sourceRefs: [ref], definitionQuestions: [],
      }],
    });
    const roleId = role.role.id;
    const run = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: thread.id, status: "running", trigger: "user", sourceMessageId: message.id },
    });
    await prisma.mcpServer.create({
      data: {
        spaceId, userId, name: "Exa", slug: `exa-supplied-${suffix}`, transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const key = "linkedin:/in/zoe-supplied";
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: key } });
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: "recruiting_research", idempotencyKey: `supplied-${suffix}`, status: "completed",
        request: { operation: "save_contact", linkedinUrl: "https://www.linkedin.com/in/zoe-supplied" },
        result: { roleId, candidateKey: key, sourceMessageId: message.id, linkedinUrl: "https://www.linkedin.com/in/zoe-supplied" },
      },
    });
    const fetch = vi.fn(async () =>
      Response.json({
        results: [{
          url: "https://www.linkedin.com/in/zoe-supplied",
          title: "Zoe Supplied",
          text: "Ran Kubernetes clusters in production at Acme.",
          entities: [{ properties: { name: "Zoe Supplied", location: "Austin, TX", workHistory: [{ title: "Staff SRE", company: { name: "Acme" } }] } }],
        }],
        costDollars: { total: 0.001 },
      }),
    );
    const criteria = vi.fn(async () =>
      new Map([["k8s", { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes clusters in production at Acme." }]]),
    );
    const wakeSessions = vi.fn(async () => undefined);
    const deps = {
      prisma, artifacts: new LocalArtifactStore(dir), events: { wakeSessions },
      judge: { resolve: async () => ({ criteria }) },
      fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test",
    };
    const payload = { threadId: thread.id, botId, effectId: effect.id };
    await gradeSuppliedPeople(deps, payload);

    // The person shows with their profile, as searched people do, and has one grade.
    const page = await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 10 } as never);
    expect(page.items.find((item) => item.candidateKey === key)).toMatchObject({ name: "Zoe Supplied" });
    const grades = await recruiting.readOriginalExaGrades(prisma, roleId, [key]);
    expect(grades.get(key)).toMatchObject({ grade: "Strong", score: 100 });
    // The role is told what was read, once.
    const wakes = await prisma.sessionInput.findMany({
      where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], equals: `recruiting-supplied-people:${effect.id}` } },
    });
    expect(wakes).toHaveLength(1);
    expect(JSON.stringify(wakes[0]!.payload)).toContain("Zoe Supplied");

    // A replayed job, or one for someone already graded, reads nothing again.
    await gradeSuppliedPeople(deps, payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(wakeSessions).toHaveBeenCalledTimes(1);
  });
});


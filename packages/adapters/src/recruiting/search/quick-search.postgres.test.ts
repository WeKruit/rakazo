import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage } from "@rakazo/db";
import * as recruiting from "@rakazo/domain";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalArtifactStore } from "../../artifacts.js";
import type { CriterionVerdict } from "../judge/judge.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import * as terminal from "./terminal-collection.js";
import { runQuickPeopleSearch } from "./quick-search.js";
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
    const db = createDb(databaseUrl!);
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
    const message = await createThreadMessage(prisma, {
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
    expect(grades.get("linkedin:/in/bo")).toMatchObject({ grade: "Promising", score: 0 });
    // The grade's reason is the judge's reading of each requirement, where Results reads it.
    expect(grades.get("linkedin:/in/ada")?.reason).toBe(
      "Kubernetes in production: “Ran Kubernetes clusters in production for five years.”",
    );
    expect(grades.get("linkedin:/in/bo")?.reason).toBe("Kubernetes in production: not shown on the profile");
    const facts = (await recruiting.roleRequestFacts(prisma, scope, [roleId])).get(roleId)!;
    expect(facts.candidates.get("linkedin:/in/ada")?.state).toBe("verified");
    // A graded person with no contradiction counts, while missing evidence stays visible (P5).
    expect(facts.candidates.get("linkedin:/in/bo")?.state).toBe("verified");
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
    expect(wakeSessions).toHaveBeenCalledTimes(1);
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
    // liveAP 12-21: a deep search's own result holds no profile text; the text read before the save
    // stays on the person's row of the saved page. With the search calls' text gone, the real saved
    // page is read, for this role's owner only.
    const sourceIds = [...new Set((await prisma.recruitingCandidateOccurrence.findMany({
      where: { roleId }, select: { profileSourceEffectId: true },
    })).flatMap((row) => row.profileSourceEffectId ?? []))];
    const originals = await prisma.externalEffect.findMany({ where: { id: { in: sourceIds } }, select: { id: true, result: true } });
    for (const { id, result } of originals)
      await prisma.externalEffect.update({
        where: { id },
        data: { result: JSON.parse(JSON.stringify(result).replaceAll('\\"text\\":', '\\"gone\\":').replaceAll('"text":', '"gone":')) },
      });
    const pageKeys = ["linkedin:/in/ada", "linkedin:/in/bo"];
    const pageTexts = await savedProfileTexts(prisma, actor, roleId, pageKeys, { artifacts: deps.artifacts });
    expect(Object.fromEntries(pageTexts)).toEqual({
      "linkedin:/in/ada": "Ran Kubernetes clusters in production for five years.",
      "linkedin:/in/bo": "Linux admin.",
    });
    const stranger = { spaceId, userId: `other-${suffix}` };
    expect((await savedProfileTexts(prisma, stranger, roleId, pageKeys, { artifacts: deps.artifacts })).size).toBe(0);
    for (const { id, result } of originals)
      await prisma.externalEffect.update({ where: { id }, data: { result: result as never } });
    const texts = await savedProfileTexts(prisma, actor, roleId, ["linkedin:/in/ada", "linkedin:/in/bo", "linkedin:/in/nobody"], { artifacts: deps.artifacts });
    expect([...texts.keys()].sort()).toEqual(["linkedin:/in/ada", "linkedin:/in/bo"]);
    expect(texts.get("linkedin:/in/bo")).toBe("Linux admin.");
    wakeSessions.mockClear();
    const rejudge = vi.fn(async (_state: Record<string, unknown>, questions: readonly { id: string }[]) =>
      new Map(questions.map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Linux admin." }])),
    );
    const request = { threadId: thread.id, botId, runId: run.id, roleId, requirementsRevision: after.revision, candidateKeys: ["linkedin:/in/ada", "linkedin:/in/bo"] };
    fetch.mockClear();
    await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
    await rejudgeSavedPeople(deps, request);
    expect(fetch).not.toHaveBeenCalled();
    await prisma.run.update({ where: { id: run.id }, data: { status: "running" } });
    // An unavailable evaluator cannot use a paid profile read.
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => undefined } }, request);
    expect(fetch).not.toHaveBeenCalled();
    await rejudgeSavedPeople({
      ...deps, judge: { resolve: async () => ({ criteria: rejudge }) },
      fetch: async () => {
        await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
        return Response.json({ results: [] });
      },
    }, { ...request, invocationId: "stopped-during-read" });
    expect(rejudge).not.toHaveBeenCalled();
    await prisma.run.update({ where: { id: run.id }, data: { status: "running" } });
    const stop = new AbortController();
    await expect(rejudgeSavedPeople({
      ...deps, signal: stop.signal, judge: { resolve: async () => ({ criteria: rejudge }) },
      fetch: async () => {
        stop.abort();
        return Response.json({ results: [], costDollars: { total: 0.007 } });
      },
    }, { ...request, invocationId: "aborted" })).rejects.toMatchObject({ name: "AbortError" });
    expect(rejudge).not.toHaveBeenCalled();
    expect(await prisma.usageRecord.count({
      where: { runId: run.id, callId: { startsWith: "credits:people-search:quick:rejudge:" }, costUsd: 0.007 },
    })).toBe(1);
    // A stop while the judge reads saves no grade and wakes nobody; the read already paid for stays.
    const judgeStopped = vi.fn(async (_state: Record<string, unknown>, questions: readonly { id: string }[]) => {
      await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
      return new Map(questions.map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Linux admin." }]));
    });
    await rejudgeSavedPeople({
      ...deps, judge: { resolve: async () => ({ criteria: judgeStopped }) },
      fetch: async () => Response.json({ results: [], costDollars: { total: 0.013 } }),
    }, { ...request, invocationId: "stopped-during-judge" });
    expect(judgeStopped).toHaveBeenCalled();
    const stoppedKey = `rejudge:${roleId}:${after.revision}:${createHash("sha256").update(`stopped-during-judge|${[...request.candidateKeys].sort().join(",")}`).digest("hex").slice(0, 24)}`;
    expect(await prisma.externalEffect.count({ where: { idempotencyKey: { startsWith: `${stoppedKey}:grades:` } } })).toBe(0);
    expect(await prisma.sessionInput.count({
      where: { session: { threadId: thread.id }, payload: { path: ["wakeKey"], string_starts_with: "recruiting-rejudge:" } },
    })).toBe(0);
    expect(await prisma.usageRecord.count({
      where: { runId: run.id, callId: { startsWith: "credits:people-search:quick:rejudge:" }, costUsd: 0.013 },
    })).toBe(1);
    await prisma.run.update({ where: { id: run.id }, data: { status: "running" } });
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

    // A system re-check of all saved profiles runs in separate jobs. Results update per
    // person, while only one completion reaches the role. Explicit requests remain independent.
    const changed = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: changed.revision, title: "SRE", sourceRefs: [ref], preferences: [],
      definitionQuestions: [], criteria: [hard("k8s", "Kubernetes in production"), hard("go", "Production Go")],
    });
    const { revision: next } = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { target: 1 } });
    const runBatch = (key: string, automatic?: true) => rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } },
      { ...request, requirementsRevision: next, candidateKeys: [key], automatic, invocationId: (automatic ? "auto" : "explicit") + key },
    );
    const noticesNow = () => prisma.sessionInput.count({ where: { session: { threadId: thread.id } } });
    const before = await noticesNow();
    await runBatch("linkedin:/in/bo", true);
    expect(await recruiting.shownPeopleToRecheck(prisma, scope)).toEqual(["linkedin:/in/ada"]);
    expect(await noticesNow()).toBe(before);
    await runBatch("linkedin:/in/ada", true);
    const hardReads = rejudge.mock.calls.length;
    await rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } },
      { ...request, requirementsRevision: next, automatic: true, invocationId: "another-refresh" },
    );
    expect(rejudge).toHaveBeenCalledTimes(hardReads);
    await runBatch("linkedin:/in/bo", true);
    await runBatch("linkedin:/in/ada", true);
    expect(await noticesNow()).toBe(before + 1);
    await runBatch("linkedin:/in/bo");
    expect(await noticesNow()).toBe(before + 2);

    // An approved, still-open request needs one continuation together with the saved findings.
    await prisma.recruitingCalibrationRound.create({
      data: { roleId, round: 1, ownerBotId: botId, effectId: crypto.randomUUID(),
        candidateKeys: request.candidateKeys, approvedAt: new Date() },
    });
    await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { target: 20 } });
    const criteriaNow = [hard("k8s", "Kubernetes in production"), hard("rust", "Production Rust")];
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: changed.revision + 1, title: "SRE", sourceRefs: [ref],
      preferences: [], definitionQuestions: [], criteria: criteriaNow,
    });
    const latest = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    const automaticBatch = (key: string, preferencesOnly?: true) => rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: rejudge }) } },
      { ...request, automatic: true, preferencesOnly, requirementsRevision: latest.revision, candidateKeys: [key] },
    );
    const openBefore = await noticesNow();
    wakeSessions.mockClear();
    await automaticBatch("linkedin:/in/ada");
    expect(await noticesNow()).toBe(openBefore);
    await Promise.all(request.candidateKeys.map((key) => automaticBatch(key)));
    await Promise.all(request.candidateKeys.map((key) => automaticBatch(key)));
    expect(await noticesNow()).toBe(openBefore + 1);
    expect(wakeSessions).toHaveBeenCalledTimes(1);
    const completion = await prisma.sessionInput.findFirstOrThrow({
      where: { session: { threadId: thread.id } }, orderBy: { seq: "desc" },
    });
    expect(completion.payload).toMatchObject({
      recruitingRequestId: message.id, text: expect.stringContaining("authorized sourcing"),
    });
    expect(await recruiting.roleRequestProgress(prisma, scope)).toMatchObject({ target: 20, remaining: 18 });

    // A preference edit can share the hard revision and run. It cannot reopen a met target.
    await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { target: 2 } });
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: changed.revision + 2, title: "SRE", sourceRefs: [ref],
      preferences: ["Prefer observability experience"], definitionQuestions: [], criteria: criteriaNow,
    });
    const preferenceBefore = await noticesNow();
    wakeSessions.mockClear();
    await Promise.all(request.candidateKeys.map((key) => automaticBatch(key, true)));
    const reads = rejudge.mock.calls.length;
    await automaticBatch("linkedin:/in/bo", true);
    expect(rejudge).toHaveBeenCalledTimes(reads);
    expect(await noticesNow()).toBe(preferenceBefore + 1);
    expect(wakeSessions).toHaveBeenCalledTimes(1);
    const preference = await prisma.sessionInput.findFirstOrThrow({
      where: { session: { threadId: thread.id } }, orderBy: { seq: "desc" },
    });
    expect(preference.payload).toMatchObject({ text: expect.not.stringContaining("authorized sourcing") });
    expect(await recruiting.roleRequestProgress(prisma, scope)).toMatchObject({ target: 2, remaining: 0 });

    // Read A waits on the judge while edit B replaces the nice-to-have under the same hard
    // revision and is read first. A's late answer is for words the role no longer holds.
    let release!: () => void;
    let reached!: () => void;
    const judging = new Promise<void>((resolve) => { reached = resolve; });
    const stale = vi.fn(async (_state: Record<string, unknown>, questions: readonly { id: string }[]) => {
      reached();
      await new Promise<void>((resolve) => { release = resolve; });
      return new Map(questions.map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "A" }]));
    });
    const preferenceRead = (criteria: typeof rejudge, invocationId: string) => rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria }) } },
      { ...request, preferencesOnly: true, requirementsRevision: latest.revision, candidateKeys: ["linkedin:/in/ada"], invocationId },
    );
    const readA = preferenceRead(stale, "preference-a");
    await judging;
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: changed.revision + 3, title: "SRE", sourceRefs: [ref],
      preferences: ["Prefer tracing experience"], definitionQuestions: [], criteria: criteriaNow,
    });
    expect((await recruiting.roleSearchRequirementsSnapshot(prisma, scope)).revision).toBe(latest.revision);
    await preferenceRead(rejudge, "preference-b");
    const noticesAfterB = await noticesNow();
    release();
    await readA;
    const ada = await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey: "linkedin:/in/ada", requirementsRevision: latest.revision },
    });
    expect((ada.exaEvidence as { preferredCriteria: { statement: string }[] }).preferredCriteria.map((f) => f.statement))
      .toEqual(["Prefer tracing experience"]);
    expect(await noticesNow()).toBe(noticesAfterB);

    // An unavailable judge is not evidence about the person. Report the gap once, without
    // replaying the automatic check. A deliberate retry can still replace that result.
    const failedRead = vi.fn(async () => { throw new Error("temporarily unavailable"); });
    const check = (automatic: boolean) => rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: failedRead }) } },
      { ...request, preferencesOnly: true, requirementsRevision: latest.revision,
        candidateKeys: ["linkedin:/in/bo"], invocationId: "failed-read", ...(automatic ? { automatic: true } : {}) },
    );
    await check(true);
    await check(true);
    expect(failedRead).toHaveBeenCalledTimes(1);
    expect(await noticesNow()).toBe(noticesAfterB + 1);
    const automaticGap = await prisma.sessionInput.findFirstOrThrow({
      where: { session: { threadId: thread.id } }, orderBy: { seq: "desc" },
    });
    expect(automaticGap.payload).toMatchObject({ text: expect.stringContaining("Nice-to-have checks unavailable for 1") });
    const results = await recruiting.readRecruitingAssessmentPage(prisma, roleId, ["linkedin:/in/bo"]);
    expect(results.assessments.get("linkedin:/in/bo")?.niceToHaves).toContain("Check unavailable");
    await check(false);
    expect(await noticesNow()).toBe(noticesAfterB + 2);
    const gap = await prisma.sessionInput.findFirstOrThrow({
      where: { session: { threadId: thread.id } }, orderBy: { seq: "desc" },
    });
    expect(gap.payload).toMatchObject({ text: expect.stringContaining("the judge returned no answer") });

    // A named hard re-check reports only the people the judge read. An answer without any hard
    // question, or no answer at all, keeps the saved grade and is still reported.
    const lastNotice = async () => JSON.stringify((await prisma.sessionInput.findFirstOrThrow({
      where: { session: { threadId: thread.id } }, orderBy: { seq: "desc" },
    })).payload);
    const boGrade = (await recruiting.readOriginalExaGrades(prisma, roleId)).get("linkedin:/in/bo");
    expect(boGrade).toBeDefined();
    const hardIds = criteriaNow.map((c) => c.id);
    const partial = vi.fn(async (state: Record<string, unknown>, questions: readonly { id: string }[]) =>
      new Map(questions
        .filter((q) => String(state.profile).includes("Kubernetes") || !hardIds.includes(q.id))
        .map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes" }])));
    const hardCheck = (criteria: typeof rejudge, invocationId: string, candidateKeys = request.candidateKeys) =>
      rejudgeSavedPeople(
        { ...deps, judge: { resolve: async () => ({ criteria }) } },
        { ...request, requirementsRevision: latest.revision, candidateKeys, invocationId },
      );
    const beforeHard = await noticesNow();
    await hardCheck(partial, "mixed-hard");
    expect(partial).toHaveBeenCalledTimes(2);
    expect(await noticesNow()).toBe(beforeHard + 1);
    expect(await lastNotice()).toContain("re-read the full profile of 1 of these 2 people");
    expect(await lastNotice()).toContain('linkedin:/in/bo\\\",\\\"notReRead');
    expect((await recruiting.readOriginalExaGrades(prisma, roleId)).get("linkedin:/in/bo")).toEqual(boGrade);
    await hardCheck(failedRead as unknown as typeof rejudge, "failed-hard", ["linkedin:/in/bo"]);
    expect(await noticesNow()).toBe(beforeHard + 2);
    expect(await lastNotice()).toContain("re-read the full profile of 0 of these 1 people");
    expect((await recruiting.readOriginalExaGrades(prisma, roleId)).get("linkedin:/in/bo")).toEqual(boGrade);
    // The judge answers one of two hard questions for a Strong person: the unanswered one is no
    // evidence, so the sourced Strong finding and grade stay (P11).
    const adaGrade = (await recruiting.readOriginalExaGrades(prisma, roleId)).get("linkedin:/in/ada");
    expect(adaGrade).toMatchObject({ grade: "Strong" });
    const oneHard = vi.fn(async (_state: Record<string, unknown>, questions: readonly { id: string }[]) =>
      new Map(questions.filter((q) => q.id !== "rust")
        .map((q) => [q.id, { level: "strong" as const, confidence: 0.9, against: 0, evidence: "Ran Kubernetes" }])));
    await hardCheck(oneHard, "one-hard", ["linkedin:/in/ada"]);
    expect(oneHard).toHaveBeenCalledTimes(1);
    expect((await recruiting.readOriginalExaGrades(prisma, roleId)).get("linkedin:/in/ada")).toMatchObject({ grade: "Strong" });
    const adaRust = ((await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey: "linkedin:/in/ada", requirementsRevision: latest.revision },
    })).exaEvidence as { hardCriteria: { id: string; status: string; evidence: string }[] }).hardCriteria.find((f) => f.id === "rust");
    expect(adaRust).toMatchObject({ status: "confirmed", evidence: "Ran Kubernetes" });
    expect(await lastNotice()).toContain("an incomplete check left the saved grade unchanged");

    // A late quick result still belongs to the active request, even after criteria changed.
    await prisma.recruitingSearchRequest.updateMany({ where: { roleId }, data: { target: 20 } });
    const late = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: creation.kind, idempotencyKey: `${creationKey}-late`, status: "completed",
        recruitingExaSource: true, request: creation.request as never, result: creation.result as never,
      },
    });
    wakeSessions.mockClear();
    fetch.mockImplementationOnce(async () => Response.json({
      results: [person("late", "Ran Kubernetes clusters in production for five years.")],
    }));
    await runQuickPeopleSearch(deps, { ...payload, creationEffectId: late.id });
    expect(await recruiting.shownPeopleToRecheck(prisma, scope)).toEqual(["linkedin:/in/late"]);
    expect(wakeSessions).toHaveBeenCalledTimes(1);

    // A replacement request arriving during the lookup owns the next wake.
    const superseded = await prisma.externalEffect.create({
      data: {
        spaceId, runId: run.id, kind: creation.kind, idempotencyKey: `${creationKey}-superseded`, status: "completed",
        recruitingExaSource: true, request: creation.request as never, result: creation.result as never,
      },
    });
    fetch.mockImplementationOnce(async () => {
      const replacement = await createThreadMessage(prisma, {
        threadId: thread.id, role: "user", blocks: [{ kind: "text", text: "Find 30" }],
      });
      await prisma.$transaction(tx => recruiting.setRoleSearchTarget(tx, scope, replacement, { asked: 30, total: true }));
      return Response.json({ results: [person("old", "Kubernetes")] });
    });
    await runQuickPeopleSearch(deps, { ...payload, creationEffectId: superseded.id });
    expect(await recruiting.roleRequestProgress(prisma, scope)).toMatchObject({ target: 30 });
    expect(wakeSessions).toHaveBeenCalledTimes(1);

    // An automatic hard check the judge did not answer has finished without a result: the next
    // automatic check does not pay to read the person again.
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: changed.revision + 4, title: "SRE", sourceRefs: [ref],
      preferences: ["Prefer tracing experience"], definitionQuestions: [],
      criteria: [...criteriaNow, hard("ts", "Production TypeScript")],
    });
    const newest = await recruiting.roleSearchRequirementsSnapshot(prisma, scope);
    expect(newest.revision).toBeGreaterThan(latest.revision);
    expect((await recruiting.shownPeopleRecheck(prisma, scope)).notStarted).toContain("linkedin:/in/bo");
    await rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: failedRead as unknown as typeof rejudge }) } },
      { ...request, automatic: true, requirementsRevision: newest.revision, candidateKeys: ["linkedin:/in/bo"], invocationId: "auto-failed-hard" },
    );
    const afterFailure = await recruiting.shownPeopleRecheck(prisma, scope);
    expect(afterFailure.notStarted).not.toContain("linkedin:/in/bo");
    expect(afterFailure.finishedWithoutResult).toContain("linkedin:/in/bo");

    // A named re-check stops after one person's grade is saved and before its end save. The
    // queue's retry finds the saved rows: it pays for no read and asks the judge nothing again,
    // and the re-check ends with the grade it saved, told once.
    const crashRequest = {
      ...request, requirementsRevision: newest.revision, candidateKeys: ["linkedin:/in/ada", "linkedin:/in/bo"], invocationId: "crash-between",
    };
    const crashKey = `rejudge:${roleId}:${newest.revision}:${createHash("sha256").update(`crash-between|${crashRequest.candidateKeys.join(",")}`).digest("hex").slice(0, 24)}`;
    // The source effect has committed, but the job exits before Results sees the grade.
    const persist = terminal.saveReturnedPeopleReceipt;
    const save = vi.spyOn(terminal, "saveReturnedPeopleReceipt")
      .mockImplementationOnce(persist)
      .mockRejectedValueOnce(new Error("worker shutdown"));
    try {
      await expect(rejudgeSavedPeople(
        { ...deps, judge: { resolve: async () => ({ criteria: partial }) } }, crashRequest,
      )).rejects.toThrow("worker shutdown");
    } finally {
      save.mockRestore();
    }
    expect(await prisma.externalEffect.count({ where: { idempotencyKey: `${crashKey}:grades:0` } })).toBe(1);
    expect(await prisma.externalEffect.count({ where: { idempotencyKey: `${crashKey}:grades:end` } })).toBe(0);
    const beforeReplay = await noticesNow();
    fetch.mockClear();
    const replayed = vi.fn(async (state: Record<string, unknown>, questions: readonly { id: string }[]) => partial(state, questions));
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: replayed }) } }, crashRequest);
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: replayed }) } }, crashRequest);
    expect(fetch).not.toHaveBeenCalled();
    expect(replayed).not.toHaveBeenCalled();
    const settled = await recruiting.shownPeopleRecheck(prisma, scope);
    expect(settled.running).toEqual([]);
    expect(settled.finishedWithoutResult).toContain("linkedin:/in/bo");
    expect(await noticesNow()).toBe(beforeReplay + 1);
    expect(await lastNotice()).toContain("re-read the full profile of 1 of these 2 people");
    // A provider receipt can be persisted even if shutdown prevented the first rows save.
    const paid = { ...crashRequest, invocationId: "paid-before-rows" };
    const closing = new AbortController();
    await expect(rejudgeSavedPeople({
      ...deps, signal: closing.signal, judge: { resolve: async () => ({ criteria: replayed }) },
      fetch: async () => {
        closing.abort();
        return Response.json({ results: [], costDollars: { total: 0.007 } });
      },
    }, paid)).rejects.toMatchObject({ name: "AbortError" });
    await rejudgeSavedPeople({ ...deps, judge: { resolve: async () => ({ criteria: replayed }) } }, paid);
    expect(fetch).not.toHaveBeenCalled();
    expect(replayed).not.toHaveBeenCalled();
    expect(await lastNotice()).toContain("re-read the full profile of 0 of these 2 people");
    // The recruiter changed the conversation's active role while the judge was reading.
    const beforeSwitch = await noticesNow();
    const switchRole = vi.fn(async () => {
      await prisma.thread.update({ where: { id: thread.id }, data: { activeRecruitingRoleId: null } });
      return undefined;
    });
    await rejudgeSavedPeople(
      { ...deps, judge: { resolve: async () => ({ criteria: switchRole as unknown as typeof rejudge }) } },
      { ...crashRequest, invocationId: "unbound", candidateKeys: ["linkedin:/in/ada"] },
    );
    expect(switchRole).toHaveBeenCalledOnce();
    expect(await noticesNow()).toBe(beforeSwitch);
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
    const message = await createThreadMessage(prisma, {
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
    let releasePool!: () => void;
    const poolGate = new Promise<void>((resolve) => { releasePool = resolve; });
    const criteria = vi.fn(async (state: Record<string, unknown>, questions: readonly { id: string }[]) => {
      const profile = String(state.profile);
      if (!profile.includes("2019")) await poolGate;
      const answers = new Map<string, CriterionVerdict>([["k8s", profile.includes("Kubernetes")
        ? { level: "strong", confidence: 0.9, against: 0, evidence: "Kubernetes in production" }
        : { level: "silent", confidence: 0.8, against: 0 }]]);
      if (questions.some((q) => q.id === "fintech"))
        answers.set("fintech", profile.includes("payments")
          ? { level: "strong", confidence: 0.9, against: 0, evidence: "a payments company" }
          : { level: "opposite", confidence: 0.8, against: 1, evidence: "a game studio" });
      return answers;
    });
    const searchJob = runQuickPeopleSearch(
      {
        prisma, artifacts: new LocalArtifactStore(dir), events: { wakeSessions: vi.fn(async () => undefined) },
        judge: { resolve: async () => ({ criteria }) },
        fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "offline-test",
      },
      { threadId: thread.id, botId, creationEffectId: creation.id },
    );
    // A slow pool verdict must not hold back a fresh profile or its grade.
    try {
      await vi.waitFor(async () => {
        const grades = await recruiting.readOriginalExaGrades(prisma, roleId);
        expect(grades.get("linkedin:/in/new")).toMatchObject({ grade: "Strong" });
      }, { interval: 25, timeout: 3000 });
    } finally {
      releasePool();
      await searchJob;
    }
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

  it("reads and grades a person the recruiter added by LinkedIn link, as a searched person", async () => {
    // Prod 12-14: a person added from a pasted link showed as "Unnamed candidate" with no grade.
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Supplied", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await createThreadMessage(prisma, {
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


import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Actor,
  ExaFindingStatus,
  RecruitingResearchToolInput,
  RecruitingSourceRef,
} from "@rakazo/contracts";
import { recruitingSearchBriefMarkdown, verifiedRequestCount } from "@rakazo/contracts";
import { boundDirectApprovalRequest, catalogApprovalRequest } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSendConfirmation } from "@rakazo/agent/tools/confirmation";
import { connectorDefinitions } from "@rakazo/agent/tools/connector/catalog";
import { createEffectLedger, effectKey } from "@rakazo/domain/approvals";
import { feedbackTool } from "@rakazo/agent/tools/recruiting/feedback";
import {
  peopleSearchReturned,
  researchTool,
} from "@rakazo/agent/tools/recruiting/research";
import { LocalArtifactStore } from "../../adapters/src/artifacts.js";
import { McpConnector } from "../../adapters/src/mcp-connector.js";
import { projectRecruitingCandidateProfiles } from "../../adapters/src/recruiting/candidates/profiles.js";
import { copyRecruiterMessageToRole, openRoleGroup } from "../../adapters/src/recruiting/roles/role-start.js";
import type { ExaRunBinding } from "../../adapters/src/recruiting/search/exa-evidence.js";
import { cancelPeopleSearchRuns } from "@rakazo/providers/exa";
import {
  callPeopleSearchRun,
  type PeopleSearchPreview,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
  readPeopleSearchEvents,
} from "@rakazo/providers/exa";
import { prepareAgentRun, recordAgentRunCost } from "../../adapters/src/recruiting/search/research.js";
import {
  recruiterRequestText,
  rearmRecruitingAgentRunWaits,
  reconcileRecruitingSearchDispatches,
  waitForRecruitingAgentRun,
} from "../../adapters/src/recruiting-agent-run-wait.js";
import { executeRecruitingFeedback } from "../../adapters/src/recruiting-feedback.js";
import { saveRecruitingPeopleSearch } from "../../adapters/src/recruiting-tools.js";
import { recruitingRoundCsv } from "../../adapters/src/turn-end-guard.js";
import {
  logicalHref,
  mcpFetch,
  TEST_NETWORK,
} from "../../adapters/src/testing/mcp-connector-fixture.js";
import { saveLanguageCapacityFixture } from "../../adapters/src/testing/recruiting-language-capacity-fixture.js";
import { startWorkEstimate } from "../../adapters/src/work-estimate.js";
import { parseCsv } from "../../core/src/csv.js";
import type { Prisma, PrismaClient } from "../../db/src/client.js";
import { createDb, Prisma as PrismaSql } from "../../db/src/client.js";
import {
  IsolationError,
  conversationWork,
  createThreadMessage,
  createThreadMessageInTransaction,
  nativeRecruiterDeliveryKey,
  roleSourceNonce,
} from "@rakazo/db";
import * as recruiting from "../index.js";
import { roleRequestProgress } from "./recruiting-request-progress.js";
import { readRoleActivity } from "../mail/role-activity.js";
import { accountSpend } from "../billing/usage.js";

async function unexpectedPause(): Promise<never> {
  throw new Error("Unexpected request for recruiter input");
}

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("Exa qualification and replacement calibration (PostgreSQL)", () => {
  const suffix = crypto.randomUUID();
  const userId = `evidence-owner-${suffix}`;
  const foreignUserId = `other-evidence-owner-${suffix}`;
  const spaceId = `evidence-space-${suffix}`;
  const organizationId = `evidence-org-${suffix}`;
  const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: userId, name: "Owner", email: `${userId}@example.test` },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
    botId = (await prisma.bot.create({ data: { spaceId, userId, name: "Sourcer", color: "blue" } }))
      .id;
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, foreignUserId] } } });
    await close();
  });

  const source = (messageId: string): RecruitingSourceRef => ({
    id: `source-${messageId}`,
    kind: "original_material",
    anchor: { kind: "message", messageId, locator: "text:0" },
    readState: "read",
    readAt: "2026-10-15T00:00:00.000Z",
  });

  async function roleRunFixture(
    text = "At least seven years",
    hard: { id: string; statement: string; verificationMethod?: "profile" | "spoken_language" } = {
      id: "experience",
      statement: "At least seven years",
    },
    owner = { actor, botId },
  ) {
    const group = await prisma.chatGroup.create({
      data: {
        spaceId,
        userId: owner.actor.userId,
        name: "Role search",
        members: { create: { botId: owner.botId } },
      },
    });
    const thread = await prisma.thread.create({
      data: { spaceId, userId: owner.actor.userId, groupId: group.id },
    });
    const message = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const ref = source(message.id);
    const role = await recruiting.createRecruitingRole(prisma, owner.actor, {
      sourceThreadId: thread.id,
      expectedRevision: 0,
      title: "Software engineer",
      sourceRefs: [ref],
      preferences: [],
      definitionQuestions: [],
      criteria: [
        {
          id: hard.id,
          verificationMethod: hard.verificationMethod ?? "profile",
          priority: "hard",
          expression: { kind: "atom", id: hard.id, statement: hard.statement },
          sourceRefs: [ref],
          definitionQuestions: [],
        },
      ],
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId: owner.actor.userId,
        botId: owner.botId,
        threadId: thread.id,
        status: "running",
        trigger: "user",
        sourceMessageId: message.id,
      },
    });
    return { thread, message, role, run };
  }

  async function exaRoute(ownerId: string) {
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId: ownerId,
        name: "Exa",
        slug: `history-${crypto.randomUUID()}`,
        transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    return {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: "agent_run",
    };
  }

  async function assignedAgentRunRoute() {
    const route = await exaRoute(userId);
    await prisma.botMcpServer.create({
      data: {
        spaceId, userId, botId, serverId: route.resourceId,
        allowAllTools: false, allowedTools: ["agent_run"],
      },
    });
    return route;
  }

  const paidScope = (f: Awaited<ReturnType<typeof roleRunFixture>>) => ({
    ...actor,
    threadId: f.thread.id,
    botId,
    roleId: f.role.role.id,
    sessionId: f.thread.id,
    hideVendors: true,
  });

  function paidSearchCaller(connector: McpConnector, route: Awaited<ReturnType<typeof exaRoute>>) {
    return async (
      f: Awaited<ReturnType<typeof roleRunFixture>>,
      id: string,
      runId = f.run.id,
      signal = new AbortController().signal,
      args: Record<string, unknown> = { query: "People matching the role", effort: "low", requestedPeople: 10 },
    ) => {
      const ctx = {
        ...actor,
        botId,
        runId,
        operationId: runId,
        traceId: id,
        signal,
      };
      const effects = createEffectLedger(prisma);
      const name = "people-search__agent_run";
      const defs = connectorDefinitions(
        { prisma, connector, effects, context: async () => ctx },
        [{ name, description: "Search", inputSchema: { type: "object" }, route }],
        new Map([[route.resourceId, PLATFORM_PEOPLE_SEARCH_ENDPOINT]]),
      );
      const tool = defs[0]!;
      if (tool.effect !== "read") throw new Error("Expected paid search tool");
      return tool.run(args, {
        scope: paidScope(f),
        operationId: runId,
        invocationId: id,
        signal: ctx.signal,
        progress: () => {},
        memo: { getMemo: async () => undefined, setMemo: async () => {} },
        services: {
          effects,
          confirmation: createSendConfirmation({ prisma, effects }),
        },
      });
    };
  }

  it("lists graded people whose findings miss a current nice-to-have and saves them without touching the grade", async () => {
    // Prod 12-15 / user 12-19: a nice-to-have added mid-search was kept "for the next round" while
    // the people already found were never read against it.
    const f = await roleRunFixture();
    const roleId = f.role.role.id;
    const ref = source(f.message.id);
    const criterion = (id: string, statement: string, priority: "hard" | "preferred") => ({
      id, priority, verificationMethod: "profile" as const,
      expression: { kind: "atom" as const, id, statement }, sourceRefs: [ref], definitionQuestions: [],
    });
    await recruiting.reviseRecruitingRole(prisma, actor, {
      roleId, expectedRevision: 1, title: f.role.role.title, sourceRefs: [ref], preferences: ["Ideally image generation"],
      definitionQuestions: [], criteria: [criterion("pytorch", "Strong PyTorch", "hard"), criterion("video", "Video generation", "preferred")],
    });
    // Branch play 12-19: the role saved the nice-to-have as a preference line, not a criterion.
    const preferred = await recruiting.rolePreferredCriteria(prisma, roleId);
    expect(preferred.map((p) => p.statement)).toEqual(["Video generation", "Ideally image generation"]);
    expect(preferred[1]!.id).toMatch(/^preference:/);
    const { revision } = await recruiting.roleHardRequirementsSnapshot(prisma, { roleId });
    const graded = `linkedin:/in/graded-${suffix}`;
    const ungraded = `linkedin:/in/ungraded-${suffix}`;
    await prisma.recruitingCandidate.createMany({ data: [{ roleId, candidateKey: graded }, { roleId, candidateKey: ungraded }] });
    const confirmed = { id: "pytorch", statement: "Strong PyTorch", status: "confirmed" as const, evidence: "PyTorch",
      sourceUrls: ["https://example.test/profile"] };
    await recruiting.saveExaAssessment(prisma, roleId, graded, revision, {
      creationKey: `pref-${suffix}`, runId: "agent_run_pref", sourceEffectId: "effect-pref",
      createdAt: new Date().toISOString(), requestId: f.message.id, sourceUrls: ["https://example.test/profile"],
      hardCriteria: [confirmed],
    });
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, preferred.slice(0, 1))).missing).toEqual([graded]);
    const video = { id: "video", statement: "Video generation", status: "confirmed" as const, evidence: "Sora team",
      sourceUrls: ["https://example.test/profile"] };
    expect(await recruiting.savePreferenceFindings(prisma, roleId, revision, preferred, [{ candidateKey: graded, findings: [video] }])).toBe(1);
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, preferred.slice(0, 1))).missing).toEqual([]);
    // The recruiter rewords the criterion; its id stays, and the old finding no longer covers it.
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, [{ id: "video", statement: "Image generation" }])).missing)
      .toEqual([graded]);
    const saved = await prisma.recruitingAssessment.findUniqueOrThrow({
      where: { roleId_candidateKey_requirementsRevision: { roleId, candidateKey: graded, requirementsRevision: revision } },
    });
    const evidence = saved.exaEvidence as { hardCriteria: unknown[]; preferredCriteria: unknown[] };
    expect(evidence.hardCriteria).toEqual([confirmed]);
    expect(evidence.preferredCriteria).toEqual([video]);
  });

  it("keeps a newer nice-to-have finding when a later search receipt read older words", async () => {
    // P7 review 12-20 F3: a hard recheck read "Video generation", the recruiter reworded only the
    // nice-to-have, its check saved the new words, then the recheck's newer receipt replaced them.
    const f = await roleRunFixture();
    const roleId = f.role.role.id;
    const ref = source(f.message.id);
    const criterion = (id: string, statement: string, priority: "hard" | "preferred") => ({
      id,
      priority,
      verificationMethod: "profile" as const,
      expression: { kind: "atom" as const, id, statement },
      sourceRefs: [ref],
      definitionQuestions: [],
    });
    const revise = (expectedRevision: number, statement: string) =>
      recruiting.reviseRecruitingRole(prisma, actor, {
        roleId,
        expectedRevision,
        title: f.role.role.title,
        sourceRefs: [ref],
        preferences: [],
        definitionQuestions: [],
        criteria: [
          criterion("pytorch", "Strong PyTorch", "hard"),
          criterion("video", statement, "preferred"),
        ],
      });
    await revise(1, "Video generation");
    const { revision } = await recruiting.roleHardRequirementsSnapshot(prisma, { roleId });
    const person = `linkedin:/in/reworded-${suffix}`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: person } });
    const hard = (evidence: string) => ({
      id: "pytorch",
      statement: "Strong PyTorch",
      status: "confirmed" as const,
      evidence,
      sources: [{ url: "https://example.test/profile", scope: "finding" as const }],
      sourceUrls: ["https://example.test/profile"],
    });
    const receipt = (
      at: string,
      evidence: string,
      preferredCriteria?: Omit<ReturnType<typeof hard>, "sources">[],
    ) => ({
      creationKey: `reword-${at}-${suffix}`,
      runId: "agent_run_reword",
      sourceEffectId: `effect-${at}`,
      createdAt: at,
      requestId: f.message.id,
      sourceUrls: ["https://example.test/profile"],
      hardCriteria: [hard(evidence)],
      ...(preferredCriteria ? { preferredCriteria } : {}),
    });
    await recruiting.saveExaAssessment(
      prisma,
      roleId,
      person,
      revision,
      receipt("2026-12-20T00:00:00.000Z", "PyTorch"),
    );
    await revise(2, "Image generation");
    expect((await recruiting.roleHardRequirementsSnapshot(prisma, { roleId })).revision).toBe(
      revision,
    );
    const image = {
      id: "video",
      statement: "Image generation",
      status: "confirmed" as const,
      evidence: "Imagen",
      sourceUrls: ["https://example.test/profile"],
    };
    const current = await recruiting.rolePreferredCriteria(prisma, roleId);
    expect(
      await recruiting.savePreferenceFindings(prisma, roleId, revision, current, [
        { candidateKey: person, findings: [image] },
      ]),
    ).toBe(1);
    const stale = {
      id: "video",
      statement: "Video generation",
      status: "contradicted" as const,
      evidence: "No video",
      sourceUrls: ["https://example.test/profile"],
    };
    await recruiting.saveExaAssessments(prisma, roleId, [
      {
        candidateKey: person,
        revision,
        evidence: receipt("2026-12-20T01:00:00.000Z", "PyTorch 2", [stale]),
      },
    ]);
    const saved = await prisma.recruitingAssessment.findUniqueOrThrow({
      where: {
        roleId_candidateKey_requirementsRevision: {
          roleId,
          candidateKey: person,
          requirementsRevision: revision,
        },
      },
    });
    const evidence = saved.exaEvidence as {
      hardCriteria: unknown[];
      preferredCriteria?: unknown[];
    };
    expect(evidence.hardCriteria).toEqual([hard("PyTorch 2")]);
    expect(evidence.preferredCriteria).toEqual([image]);
    expect((await recruiting.shownPreferenceChecks(prisma, roleId, current)).missing).toEqual([]);
    // Losing access to the page isn't new evidence against the existing finding.
    await recruiting.savePreferenceFindings(prisma, roleId, revision, current, [{
      candidateKey: person,
      findings: [{ ...image, status: "insufficient", evidence: "", sourceUrls: [], verificationIssue: "read_failed" }],
    }]);
    const results = () => recruiting.readRecruitingAssessmentPage(prisma, roleId, [person]);
    expect((await results()).assessments.get(person)?.niceToHaves).toContain("Imagen");
    await revise(3, "Video production");
    const changed = await results();
    expect(changed.assessments.get(person)?.niceToHaves).toBeUndefined();
    expect(changed.evidenceByKey.get(person)).not.toHaveProperty("preferredCriteria");
  });

  it("keeps sourced findings for unchanged hard requirements when the hard set changes", async () => {
    // Branch play 12-07 (user card: ask once about an unprovable requirement): the recruiter made
    // the license a preference and every person went back to pending, though their confirmed
    // finding for the remaining requirement had not changed.
    const f = await roleRunFixture();
    const roleId = f.role.role.id;
    const ref = source(f.message.id);
    const criterion = (id: string, statement: string, priority: "hard" | "preferred") => ({
      id, priority, verificationMethod: "profile" as const,
      expression: { kind: "atom" as const, id, statement }, sourceRefs: [ref], definitionQuestions: [],
    });
    const revise = (expectedRevision: number, criteria: ReturnType<typeof criterion>[]) =>
      recruiting.reviseRecruitingRole(prisma, actor, {
        roleId, expectedRevision, title: f.role.role.title, sourceRefs: [ref], preferences: [],
        definitionQuestions: [], criteria,
      });
    await revise(1, [criterion("experience", "At least seven years", "hard"), criterion("license", "Arizona license", "hard")]);
    const key = `linkedin:/in/carried-${suffix}`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: key } });
    const finding = (id: string, statement: string, status: ExaFindingStatus) =>
      ({ id, statement, status, evidence: `${statement}: ${status}`, sourceUrls: ["https://example.test/profile"],
        sources: [{ url: "https://example.test/profile", scope: "finding" as const }] });
    await recruiting.saveExaAssessment(prisma, roleId, key, 2, {
      creationKey: `carried-${suffix}`, runId: "agent_run_carried", sourceEffectId: "effect-carried",
      createdAt: new Date().toISOString(), requestId: f.message.id, sourceUrls: ["https://example.test/profile"],
      hardCriteria: [finding("experience", "At least seven years", "confirmed"), finding("license", "Arizona license", "insufficient")],
    });
    const state = async () =>
      (await recruiting.roleRequestFacts(prisma, actor, [roleId], [key])).get(roleId)!.candidates.get(key)?.state;
    expect(await state()).toBe("pending");
    await revise(2, [criterion("experience", "At least seven years", "hard"), criterion("license", "Arizona license", "preferred")]);
    expect(await state()).toBe("verified");
    // A requirement added later has no finding yet, so the person waits for its check.
    await revise(3, [criterion("experience", "At least seven years", "hard"), criterion("team", "Led ten nurses", "hard")]);
    expect(await state()).toBe("pending");
    // User card 12-07: people already shown are re-checked when a hard requirement changes. Only
    // a shown person whose findings predate the change is listed; one never checked is not.
    const unchecked = `linkedin:/in/never-checked-${suffix}`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: unchecked } });
    await prisma.recruitingCalibrationRound.create({
      data: { roleId, round: 1, candidateKeys: [unchecked, key], effectId: `round-carried-${suffix}` },
    });
    expect(await recruiting.shownPeopleNeedingRecheck(prisma, roleId)).toEqual([key]);
    // PM review 12-14: a person a later search saved to Results, never posted in a chat round,
    // kept a reworded requirement unchecked ("No matching search finding"). Results show them too.
    const resultsOnly = `linkedin:/in/results-only-${suffix}`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: resultsOnly } });
    await recruiting.saveExaAssessment(prisma, roleId, resultsOnly, 2, {
      creationKey: `results-only-${suffix}`, runId: "agent_run_results_only", sourceEffectId: "effect-results-only",
      createdAt: new Date().toISOString(), requestId: f.message.id, sourceUrls: ["https://example.test/profile"],
      hardCriteria: [finding("experience", "At least seven years", "confirmed")],
    });
    expect(await recruiting.shownPeopleNeedingRecheck(prisma, roleId)).toEqual([key, resultsOnly]);
    await prisma.recruitingAssessment.delete({
      where: { roleId_candidateKey_requirementsRevision: { roleId, candidateKey: resultsOnly, requirementsRevision: 2 } },
    });
    // User card 12-11: the system starts each shown person's recheck once per requirements revision.
    const scope = { ...actor, roleId };
    expect(await recruiting.shownPeopleToRecheck(prisma, scope)).toEqual([key]);
    const creationKey = `recheck-started-${suffix}`;
    await prisma.externalEffect.create({ data: {
      spaceId, runId: f.run.id, kind: "mcp", idempotencyKey: creationKey, request: {}, status: "executing",
      result: { pendingRecruitingSearch: { binding: { roleId, requirementsRevision: 4, candidateKeys: [key], creationKey } } },
    }});
    expect(await recruiting.shownPeopleToRecheck(prisma, scope)).toEqual([]);
    expect(await recruiting.shownPeopleNeedingRecheck(prisma, roleId)).toEqual([key]);
    expect(await recruiting.shownPeopleRecheck(prisma, scope)).toEqual({ notStarted: [], running: [key], finishedWithoutResult: [] });
    // Round CP 12-12: a recheck that ended without current evidence for the person is finished, not
    // "not done yet".
    // Stage PM14 12-14: the re-check's provider run was still live after its dispatch completed,
    // yet the person read as re-checked without a result and the recheck read as "searching".
    const recheckRun = `agent_run_recheck_${suffix}`;
    await prisma.externalEffect.updateMany({ where: { idempotencyKey: creationKey }, data: {
      status: "completed",
      result: { recruitingSearchBinding: { roleId, requirementsRevision: 4, candidateKeys: [key], creationKey, runId: recheckRun } },
    }});
    await prisma.externalEffect.create({ data: {
      spaceId, runId: f.run.id, kind: "work_estimate", idempotencyKey: `work_estimate:${recheckRun}`, request: {}, status: "running",
    }});
    expect(await recruiting.shownPeopleRecheck(prisma, scope)).toEqual({ notStarted: [], running: [key], finishedWithoutResult: [] });
    expect((await recruiting.roleRequestState(prisma, actor, roleId))?.searching).toBe(false);
    await prisma.externalEffect.updateMany({ where: { idempotencyKey: `work_estimate:${recheckRun}` }, data: { status: "done" } });
    expect(await recruiting.shownPeopleRecheck(prisma, scope)).toEqual({ notStarted: [], running: [], finishedWithoutResult: [key] });
    await recruiting.saveExaAssessment(prisma, roleId, key, 4, {
      creationKey: `rechecked-${suffix}`, runId: "agent_run_rechecked", sourceEffectId: "effect-rechecked",
      createdAt: new Date().toISOString(), requestId: f.message.id, sourceUrls: ["https://example.test/profile"],
      hardCriteria: [finding("experience", "At least seven years", "confirmed"), finding("team", "Led ten nurses", "confirmed")],
    });
    expect(await recruiting.shownPeopleNeedingRecheck(prisma, roleId)).toEqual([]);
  });

  it("carries an explicit chat correction through its saved role brief into the next provider POST", async () => {
    const f = await roleRunFixture();
    await prisma.$transaction(tx=>recruiting.setRoleSearchTarget(tx, {...actor, roleId: f.role.role.id}, f.message, {asked: 3}));
    const next = "For this role require production Kubernetes. Prefer observability experience. Prefer incident response.";
    const chat = await createThreadMessage(prisma, {
      threadId: f.thread.id, role: "user", blocks: [{ kind: "text", text: next }],
    });
    await prisma.run.update({ where: {id: f.run.id}, data: {sourceMessageId: chat.id} });
    const ref = source(chat.id);
    const criteria = [
      { id: "k8s", priority: "hard" as const, expression: {kind: "atom" as const, id: "k", statement: "Production Kubernetes"}, sourceRefs: [ref], definitionQuestions: [] },
      { id: "obs", priority: "preferred" as const, expression: {kind: "atom" as const, id: "o", statement: "Observability experience"}, sourceRefs: [ref], definitionQuestions: [] },
    ];
    const mutation = {
      operation: "revise" as const, roleId: f.role.role.id, expectedRevision: 1,
      title: f.role.role.title, sourceRefs: [ref], criteria, preferences: ["Prefer incident response."], definitionQuestions: [],
      intent: {basis: "direct" as const, quote: next},
    };
    const effect = await prisma.externalEffect.create({data: {
      spaceId, runId: f.run.id, kind: "recruiting_role", idempotencyKey: "feedback-brief-" + suffix,
      request: mutation, status: "executing",
    }});
    const changed = await recruiting.executeRecruitingRoleMutation(prisma, actor, {
      threadId: f.thread.id, botId, runId: f.run.id, sourceMessageId: chat.id, effectId: effect.id, effectRequest: mutation,
    }, mutation);
    expect(changed.source?.anchor).toMatchObject({messageId: chat.id});
    const saved = await recruiting.getRecruitingRoleSnapshot(prisma, actor, {threadId: f.thread.id});
    const markdown = recruitingSearchBriefMarkdown(saved!.revision);
    expect(markdown).toBe("## Requirements\n- Production Kubernetes\n\n## Preferences\n- Observability experience\n- Prefer incident response.");
    expect(await roleRequestProgress(prisma, paidScope(f))).toMatchObject({ requestId: f.message.id, target: 3 });
    const prepared = await prepareAgentRun(prisma, {...actor,runId:f.run.id}, {
      id: "test-provider",revision:1,transport:"streamable_http",endpoint:PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    }, "agent_run", {query:"Find engineers",effort:"low"});
    const transport = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ id: "agent_run_offline_feedback", status: "running" }));
    await callPeopleSearchRun(prepared, {fetch: transport, apiKey: "offline-test"});
    const payload = JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
    expect(payload.query).toContain(markdown);
    expect(payload.query).not.toContain("At least seven years");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  async function acceptWake(f: Awaited<ReturnType<typeof roleRunFixture>>, previousRunId: string) {
    const wake = await prisma.sessionInput.findFirstOrThrow({
      where: {
        session: { threadId: f.thread.id },
        deliveredAt: null,
        payload: { path: ["recruitingRequestId"], equals: f.message.id },
      },
    });
    expect(wake.payload).toMatchObject({ internal: true, recruitingRequestId: f.message.id });
    await prisma.run.update({ where: { id: previousRunId }, data: { status: "completed" } });
    const run = await prisma.run.create({
      data: {
        id: wake.id,
        spaceId,
        userId,
        botId,
        threadId: f.thread.id,
        status: "running",
        trigger: "recruiting_research",
      },
    });
    const lease = await recruiting.acquireSessionLease(
      prisma,
      wake.sessionId,
      "offline-payment-worker",
    );
    expect(lease).toBeTruthy();
    expect(
      await recruiting.markSessionInputDelivered(prisma, lease!, wake.id, {
        operationId: run.id,
      }),
    ).toBe(true);
    return run.id;
  }

  it("continues once during optional first-ten review and respects active, stopped and budget states", async () => {
    const role = await roleRunFixture();
    const scope = paidScope(role);
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, role.message, { asked: 25 }),
    );
    expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({ maxPeople: 10 });
    const sample = await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId, round: 1, ownerBotId: botId, effectId: crypto.randomUUID(),
        candidateKeys: Array.from({ length: 10 }, (_, i) => `unverified-sample-${i}`),
      },
    });
    const resume = () => prisma.$transaction((tx) =>
      recruiting.continueRoleDiscovery(tx, scope, "round:1", role.message.id),
    );
    const results = await Promise.all([resume(), resume()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const wakes = () => prisma.sessionInput.count({ where: {
      session: { threadId: role.thread.id },
      payload: { path: ["wakeKey"], equals: `recruiting-request:${scope.roleId}:${role.message.id}:round:1` },
    } });
    expect(await wakes()).toBe(1);
    const open = (resume = false) => prisma.$transaction((tx) =>
      recruiting.openRequestFacts(tx, scope, role.message.id, resume),
    );
    const atStop = () => prisma.$transaction((tx) =>
      recruiting.openRequestFacts(tx, scope, undefined, false, Number.NEGATIVE_INFINITY, true),
    );
    expect(await atStop()).toMatchObject({ requestId: role.message.id });
    expect(await open(true)).toMatchObject({ requestId: role.message.id });
    expect(await prisma.$transaction((tx) =>
      recruiting.continueRoleDiscovery(tx, scope, "stale", "old-request"),
    )).toBeNull();
    const change = (data: { stoppedAt?: Date | null; activeSearchKey?: string | null }) =>
      prisma.recruitingSearchRequest.updateMany({ where: { roleId: scope.roleId }, data });
    await change({ activeSearchKey: "in-flight" });
    expect(await open()).toBeNull();
    await change({ activeSearchKey: null, stoppedAt: new Date() });
    expect(await open(true)).toBeNull();
    await change({ stoppedAt: null });
    const budget = await prisma.externalEffect.create({ data: {
      spaceId, runId: role.run.id, idempotencyKey: crypto.randomUUID(),
      kind: "recruiting_research", status: "completed",
      request: { operation: "set_search_budget", requestId: role.message.id, currency: "USD", totalUsd: 0.01 },
      result: { requestId: role.message.id, budgetRoleId: scope.roleId },
    } });
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({ limit: "request_budget" });
    expect(await open()).toBeNull();
    expect(await atStop()).toBeNull();
    await prisma.externalEffect.delete({ where: { id: budget.id } });
    expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 25, maxPeople: 25 });
    await prisma.recruitingCalibrationRound.update({ where: { id: sample.id }, data: { approvedAt: new Date() } });
    await resume();
    await resume();
    expect(await wakes()).toBe(1);
    expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
      target: 25, counted: 0, remaining: 25, maxPeople: 25,
    });
  });

  it("keeps a REST 402 on its request, suppresses automatic POSTs, and resumes that same request once", async () => {
    const original = await roleRunFixture();
    const other = await roleRunFixture();
    const route = await assignedAgentRunRoute();
    const unrelated = await roleRunFixture();
    const actors = [original, other, unrelated];
    for (const f of actors)
      await prisma.$transaction((tx) =>
        recruiting.setRoleSearchTarget(tx, { ...actor, roleId: f.role.role.id }, f.message, {
          asked: 3,
        }),
      );
    const api = "https://api.exa.ai/agent/runs";
    const mcp = mcpFetch(
      { failNext: false, initializations: 0 },
      PLATFORM_PEOPLE_SEARCH_ENDPOINT + ",agent_run",
    );
    const reason = "Acceptance search or total target limit reached";
    const calls: string[] = [];
    let refusalStatus: number | undefined = 402;
    const transport = async (input: string | URL | Request, init?: RequestInit) => {
      const url = logicalHref(input, init);
      if (new URL(url).hostname === "mcp.exa.ai") return mcp(input, init);
      if (url !== api || init?.method !== "POST") throw new Error("Unexpected test transport");
      calls.push(String(init.body));
      return refusalStatus
        ? Response.json(
            {
              message:
                refusalStatus === 402 ? reason : "Invalid query mentioning HTTP 402 and credits",
            },
            { status: refusalStatus },
          )
        : Response.json({ id: "agent_run_admitted_" + calls.length, status: "running" });
    };
    vi.stubEnv("EXA_API_KEY", "offline-payment-test-key");
    vi.stubGlobal("fetch", transport);
    const connector = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
    const scope = paidScope;
    const call = paidSearchCaller(connector, route);
    const lookup = () => roleRequestProgress(prisma, scope(original));
    try {
      await expect(call(original, "refusal-" + suffix)).rejects.toThrow(reason);
      await expect(call(original, "refusal-" + suffix)).rejects.toThrow(reason);
      expect(calls).toHaveLength(1);
      expect(await lookup()).toMatchObject({
        requestId: original.message.id,
        limit: "provider",
        providerRefusal: reason,
        target: 3,
        counted: 0,
        remaining: 3,
        stopped: false,
      });
      const saved = await prisma.externalEffect.findFirstOrThrow({
        where: { runId: original.run.id, kind: "people-search__agent_run" },
      });
      expect(saved.status).toBe("failed");
      expect(saved.recruitingReservedUsd).toBeNull();
      expect(JSON.stringify(saved.result)).toContain("3 still needed");
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId: original.role.role.id,
          round: 1,
          candidateKeys: Array.from({ length: 10 }, (_, i) => "sample-" + i),
          effectId: "paid-cal-" + suffix,
          approvedAt: new Date(),
          ownerBotId: botId,
        },
      });
      expect(
        await prisma.$transaction((tx) =>
          recruiting.continueRoleDiscovery(tx, scope(original), "repeated-wake"),
        ),
      ).toBeNull();
      await expect(call(original, "new-tool-call-" + suffix)).rejects.toThrow(reason);
      expect(calls).toHaveLength(1);
      await expect(
        prisma.$transaction((tx) =>
          recruiting.setRoleSearchTarget(tx, scope(original), original.message, { resume: true }),
        ),
      ).resolves.toBeDefined();
      refusalStatus = undefined;
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId: other.role.role.id,
          round: 1,
          candidateKeys: Array.from({ length: 10 }, (_, i) => "cal-other-" + i),
          effectId: "other-cal-" + suffix,
          ownerBotId: botId,
        },
      });
      await recruiting.approveRecruitingCalibrationRound(prisma, actor, {
        threadId: other.thread.id,
        round: 1,
      });
      const automatic = await acceptWake(other, other.run.id);
      await call(other, "other-" + suffix, automatic);
      expect(calls).toHaveLength(2);
      expect(await roleRequestProgress(prisma, scope(other))).toMatchObject({
        activeSearchRunId: "agent_run_admitted_2",
      });
      expect(
        await prisma.message.count({ where: { threadId: other.thread.id, role: "user" } }),
      ).toBe(1);
      const message = await createThreadMessage(prisma, {
        threadId: original.thread.id,
        role: "user",
        blocks: [
          { kind: "text", text: "I increased the provider budget. Continue this same search." },
        ],
      });
      await prisma.run.update({ where: { id: original.run.id }, data: { status: "completed" } });
      const resumed = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId: original.thread.id,
          status: "running",
          trigger: "user",
          sourceMessageId: message.id,
        },
      });
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: resumed.id,
          kind: "recruiting_research",
          status: "executing",
          idempotencyKey: "resume-payment-" + suffix,
          request: { operation: "resume_search" },
        },
      });
      const progress = await recruiting.saveRoleSearchTarget(prisma, actor, resumed.id, effect.id, {
        operation: "resume_search",
      });
      expect(progress).toMatchObject({ requestId: original.message.id, remaining: 3 });
      expect(progress).not.toHaveProperty("limit");
      const nextRun = await acceptWake(original, resumed.id);
      await call(original, "same-resumed-create-" + suffix, nextRun);
      await call(original, "same-resumed-create-" + suffix, nextRun);
      expect(calls).toHaveLength(3);
      expect(
        await prisma.message.count({ where: { threadId: original.thread.id, role: "user" } }),
      ).toBe(2);
      // A second search of the same request runs beside the first (maintainer 12-20: no limit on
      // searches at once).
      await call(original, "while-running-" + suffix, nextRun);
      expect(calls).toHaveLength(4);
      refusalStatus = 422;
      await expect(call(unrelated, "other-transport-" + suffix)).rejects.toThrow("HTTP 422");
      await expect(call(unrelated, "other-transport-" + suffix)).rejects.toThrow("HTTP 422");
      expect(await roleRequestProgress(prisma, scope(unrelated))).not.toHaveProperty(
        "providerRefusal",
      );
      expect(calls).toHaveLength(5);
    } finally {
      await connector.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      // The two accepted synthetic runs deliberately remain in flight at the assertion.
      await prisma.externalEffect.deleteMany({
        where: { run: { threadId: { in: actors.map((f) => f.thread.id) } } },
      });
    }
  });

  it.each([
    "transient",
    "blocked",
    "recovered",
    "recovered after calibration",
    "after collection",
    "empty results",
    "prior refusal",
    "unpublished",
    "published directly",
    "target filled",
    "fulfilled in Results",
    "superseded during progress read",
    "status read outage",
    "superseded during failed GET",
    "credit ownership",
  ] as const)(
    "follows the original search through %s without another recruiter message or provider POST",
    async (failure) => {
      const f = await roleRunFixture();
      const scope = paidScope(f);
      const route = await exaRoute(userId);
      await prisma.botMcpServer.create({
        data: { spaceId, userId, botId, serverId: route.resourceId, allowedTools: ["agent_run"] },
      });
      // The visible roster and CSV finish an initial sample that arrived in parts (P6).
      // A recovered search after approval instead leaves the same people in Results (P22).
      const calibrating = ["recovered", "after collection", "unpublished", "published directly"].includes(failure);
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId: scope.roleId,
          round: 1,
          ownerBotId: botId,
          candidateKeys: Array.from({ length: calibrating ? 1 : 10 }, (_, n) => "prior-" + n),
          effectId: "prior-" + f.run.id,
          approvedAt: calibrating ? null : new Date(),
        },
      });
      const target = ["target filled", "credit ownership", "fulfilled in Results"].includes(failure)
        ? 1
        : 3;
      let roleInput: Pick<typeof f.message, "id" | "clientNonce" | "seq" | "createdAt"> = f.message;
      if (failure === "fulfilled in Results") {
        const main = await prisma.thread.create({ data: { spaceId, userId, botId } });
        const brief = await createThreadMessage(prisma, {
          threadId: main.id,
          role: "user",
          blocks: [
            {
              kind: "text",
              text: "At least seven years. Show Results only. No more spending today.",
            },
          ],
        });
        f.message = await createThreadMessage(prisma, {
          threadId: main.id,
          role: "user",
          blocks: [{ kind: "text", text: "Open that role." }],
        });
        await copyRecruiterMessageToRole(
          { prisma, events: { notify: async () => {} } },
          { threadId: main.id, spaceId },
          {
            threadId: f.thread.id,
            botId,
            askedMessageId: f.message.id,
            originalRequestId: brief.id,
            deliveryKey: nativeRecruiterDeliveryKey(f.message.id),
          },
        );
        roleInput = await prisma.message.findUniqueOrThrow({
          where: {
            threadId_clientNonce: {
              threadId: f.thread.id,
              clientNonce: roleSourceNonce(
                nativeRecruiterDeliveryKey(f.message.id),
              ),
            },
          },
        });
      }
      await prisma.$transaction((tx) =>
        recruiting.setRoleSearchTarget(tx, scope, roleInput, { asked: target }),
      );
      const providerId = "agent_run_terminal_" + crypto.randomUUID();
      const methods: string[] = [];
      let getResponse: (() => Response) | undefined;
      const candidateKey = "linkedin:/in/local-search-verified";
      const output = {
        structured: {
          people: [
            {
              name: "Protocol Person",
              linkedin_url: "https://www.linkedin.com/in/local-search-verified",
              match_score: 94,
              match_tier: "Strong",
              fit_reasons: "Provider finding",
              hard_criteria: [
                {
                  id: "experience",
                  status: "confirmed",
                  evidence: "The profile documents eight years.",
                },
              ],
            },
            {
              name: "Unchecked Protocol Person",
              linkedin_url: "https://www.linkedin.com/in/local-search-unchecked",
              match_score: 30,
              match_tier: "Weak",
              fit_reasons: "Missing evidence",
              hard_criteria: [
                { id: "experience", status: "insufficient", evidence: "No tenure dates." },
              ],
            },
          ],
        },
        grounding: [
          {
            field: "structured.people[0].hard_criteria[0].evidence",
            citations: [{ url: "https://example.test/source" }],
          },
        ],
      };
      const mcp = mcpFetch(
        { failNext: false, initializations: 0 },
        PLATFORM_PEOPLE_SEARCH_ENDPOINT + ",agent_run",
      );
      vi.stubEnv("EXA_API_KEY", "offline-only");
      vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(logicalHref(input, init));
        if (url.hostname === "mcp.exa.ai") return mcp(input, init);
        if (url.origin !== "https://api.exa.ai") throw new Error("Unexpected destination");
        // Saving a page reads each person's own profile from the contents index; not a search.
        if (url.pathname === "/contents") return Response.json({ results: [] });
        methods.push(String(init?.method));
        if (url.pathname === "/agent/runs" && init?.method === "POST")
          return Response.json({ id: providerId, status: "running" });
        if (url.pathname === "/agent/runs/" + providerId && init?.method === "GET")
          return (
            getResponse?.() ??
            Response.json({
              id: providerId,
              status: "completed",
              costDollars: { total: 0.025 },
              output: failure === "empty results" ? { structured: { people: [] } } : output,
            })
          );
        throw new Error("Unexpected search operation");
      });
      const connector = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
      const deps = {
        prisma,
        jobs: { enqueue: vi.fn(async () => {}) },
        events: { wakeSessions: vi.fn(async () => {}) },
        artifacts: { put: async () => ({ id: crypto.randomUUID() }) } as never,
      };
      const check = (now: number) =>
        waitForRecruitingAgentRun(
          deps,
          { threadId: f.thread.id, botId, agentRunId: providerId },
          now,
        );
      const wakes = () =>
        prisma.sessionInput.findMany({
          where: {
            session: { threadId: f.thread.id },
            payload: { path: ["recruitingRequestId"], equals: f.message.id },
          },
          orderBy: { seq: "asc" },
        });
      const nextRound = async () =>
        (await wakes()).filter(
          (w) =>
            (w.payload as { wakeKey?: string }).wakeKey ===
            "recruiting-request:" + scope.roleId + ":" + f.message.id + ":round:2",
        );
      const expectCompletedDelivery = async () => {
        // The saved person counts immediately in Results. P22 leaves chat publication
        // to a requested list. Replayed provider checks produce a single completion.
        const progress = await roleRequestProgress(prisma, scope);
        expect(progress).toMatchObject({
          requestId: f.message.id, verifiedAwaitingPresentation: 1, counted: 0, remaining: 0,
        });
        expect(verifiedRequestCount(progress)).toBe(1);
        expect(await recruiting.roleRequestState(prisma, actor, scope.roleId)).toMatchObject({
          requestId: f.message.id, counted: 1, remaining: 0,
          qualifyingNotShownInChat: [{ candidateKey, name: "Protocol Person", shownInList: null }],
        });
        expect(await nextRound()).toHaveLength(0);
        expect(await prisma.message.count({
          where: { threadId: f.thread.id, clientNonce: { startsWith: "recruiting-round-list:" } },
        })).toBe(0);
        const notices = await wakes();
        expect(notices).toHaveLength(1);
        expect(notices[0]!.payload).toMatchObject({
          recruitingRequestId: f.message.id,
          recruitingTerminalKey: expect.stringContaining(providerId),
          recruitingSearchCompletion: { added: 2, alreadySaved: 0, roleShortlisted: 0 },
        });
        expect(JSON.stringify(notices[0]!.payload)).toContain(candidateKey);
        expect((notices[0]!.payload as { text: string }).text).not.toContain(providerId);
      };
      const start = Date.now();
      try {
        if (failure === "fulfilled in Results") {
          await prisma.$transaction((tx) =>
            recruiting.continueRoleDiscovery(tx, scope, `target:${f.message.id}`, f.message.id),
          );
          expect(await wakes()).toHaveLength(1);
        }
        await paidSearchCaller(connector, route)(f, "terminal-" + providerId);
        if (failure === "fulfilled in Results") expect(await wakes()).toHaveLength(0);
        await startWorkEstimate(prisma, f.run, { ref: providerId, kind: "search", people: 3 });

        if (failure === "status read outage") {
          let clock = start;
          const statuses = [
            [429, "rate_limited"],
            [429, "rate_limited"],
            [503, "temporary"],
            [401, "access"],
            [403, "access"],
            [404, "unknown_run"],
            [404, "unknown_run"],
          ] as const;
          let previousReason: string | undefined;
          let notices = 0;
          for (const [http, reason] of statuses) {
            getResponse = () =>
              Response.json(
                { message: "private provider detail" },
                {
                  status: http,
                  headers: http === 429 ? { "retry-after": "90" } : {},
                },
              );
            await Promise.all([check(clock), check(clock)]);
            const progress = await roleRequestProgress(prisma, scope);
            expect(progress).toMatchObject({
              requestId: f.message.id,
              activeSearchRunId: providerId,
              counted: 0,
              remaining: target,
              searchReadIssue: { reason, lastStatus: "running" },
            });
            expect(
              await prisma.sessionInput.findFirstOrThrow({
                where: {
                  session: { threadId: f.thread.id, botId },
                  payload: { path: ["recruitingRequestId"], equals: f.message.id },
                },
                orderBy: { seq: "desc" },
              }),
            ).toMatchObject({
              payload: {
                internal: true,
                text: expect.stringContaining("request_state"),
              },
            });
            const retry = Date.parse(progress.searchReadIssue!.retryAt);
            expect(retry - clock).toBeGreaterThan(5_000);
            if (http === 429) expect(retry - clock).toBeGreaterThanOrEqual(90_000);
            if (previousReason !== reason) notices++;
            expect(await wakes()).toHaveLength(notices);
            previousReason = reason;
            const reads = methods.length;
            await rearmRecruitingAgentRunWaits(deps, new Date(clock + 1000), 50);
            await check(retry - 1);
            expect(methods).toHaveLength(reads);
            await expect(
              paidSearchCaller(connector, route)(f, `manual-read-${clock}`, f.run.id, undefined, {
                runId: providerId,
              }),
            ).rejects.toThrow(/next automatic check/);
            expect(methods).toHaveLength(reads);
            clock = retry;
          }
          getResponse = () => Response.json({ id: providerId, status: "running" });
          await check(clock);
          expect((await roleRequestProgress(prisma, scope)).searchReadIssue).toBeUndefined();
          expect(await wakes()).toHaveLength(notices + 1);
          getResponse = undefined;
          await check(clock + 5_000);
          await check(clock + 10_000);
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            requestId: f.message.id,
            remaining: target - 1,
            verifiedAwaitingPresentation: 1,
          });
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          expect(
            await prisma.usageRecord.count({
              where: { spaceId, userId, callId: { endsWith: providerId }, costUsd: 0.025 },
            }),
          ).toBe(1);
          return;
        }

        if (
          failure === "superseded during progress read" ||
          failure === "superseded during failed GET"
        ) {
          const replacement = await createThreadMessage(prisma, {
            role: "user",
            threadId: f.thread.id,
            blocks: [{ kind: "text", text: "Begin a separate request on the updated brief." }],
          });
          if (failure === "superseded during failed GET") {
            await waitForRecruitingAgentRun(
              {
                ...deps,
                readRun: async () => {
                  await prisma.$transaction((tx) =>
                    recruiting.setRoleSearchTarget(tx, scope, replacement, { asked: 2 }),
                  );
                  return callPeopleSearchRun(
                    { runId: providerId },
                    { apiKey: "fixture", fetch: async () => Response.json({}, { status: 401 }) },
                  );
                },
              },
              { threadId: f.thread.id, botId, agentRunId: providerId },
              start,
            );
            const current = await roleRequestProgress(prisma, scope);
            expect(current).toMatchObject({ requestId: replacement.id, counted: 0, remaining: 2 });
            expect(current.searchReadIssue).toBeUndefined();
            expect(await wakes()).toHaveLength(0);
            expect(methods).toEqual(["POST"]);
            return;
          }
          const notify = vi.fn(async () => {});
          await waitForRecruitingAgentRun(
            {
              ...deps,
              notify,
              readRun: async () => ({
                content: [
                  { type: "text", text: JSON.stringify({ id: providerId, status: "running" }) },
                ],
              }),
              readEvents: async () => {
                await prisma.$transaction((tx) =>
                  recruiting.setRoleSearchTarget(tx, scope, replacement, { asked: 2 }),
                );
                return { cursor: "late", eventIds: ["late"], started: true, sources: 1 };
              },
            },
            { threadId: f.thread.id, botId, agentRunId: providerId },
            start,
          );
          expect(notify).not.toHaveBeenCalled();
          const old = await prisma.externalEffect.findUniqueOrThrow({
            where: { idempotencyKey: effectKey("terminal-" + providerId) },
          });
          expect(old.result).not.toHaveProperty("recruitingSearchPreview");
          const current = await roleRequestProgress(prisma, scope);
          expect(current).toMatchObject({ requestId: replacement.id, remaining: 2 });
          expect(current.sourceProgress).toBeUndefined();
          expect(methods).toEqual(["POST"]);
          return;
        }

        if (failure === "target filled") {
          const job = { threadId: f.thread.id, botId, agentRunId: providerId };
          // A running search from before event IDs were saved can rebuild its preview on the original run.
          const { activeSearchKey } = await prisma.recruitingSearchRequest.findUniqueOrThrow({
            where: {
              roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: f.message.id },
            },
          });
          expect(
            await prisma.$executeRaw`UPDATE external_effects SET result=jsonb_set(result,
            '{recruitingSearchPreview}', '{"cursor":"b","sources":4,"started":true}')
            WHERE "idempotencyKey"=${activeSearchKey}`,
          ).toBe(1);
          expect((await roleRequestProgress(prisma, scope)).sourceProgress).toEqual({
            started: true,
            sources: 0,
          });
          const replayCursors: Array<string | null> = [];
          const stream: typeof fetch = async (_url, init) => {
            const after = new Headers(init?.headers).get("last-event-id");
            replayCursors.push(after);
            const ids =
              after === null ? ["start", "a", "b"] : after === "b" ? ["a", "c", "b"] : ["a", "b"];
            return new Response(
              ids
                .map(
                  (id) =>
                    `id: ${id}\nevent: agent_run.${id === "start" ? "started" : "source.added"}\ndata: {}\n\n`,
                )
                .join(""),
              {
                headers: { "content-type": "text/event-stream" },
              },
            );
          };
          const progressDeps = {
            ...deps,
            readRun: async () => ({
              content: [
                { type: "text", text: JSON.stringify({ id: providerId, status: "running" }) },
              ],
            }),
            readEvents: (id: string, previous: PeopleSearchPreview | null) =>
              readPeopleSearchEvents(id, previous, { apiKey: "local-test", fetch: stream }),
            notify: vi.fn(async () => {}),
          };
          await Promise.all([
            waitForRecruitingAgentRun(progressDeps, job, start),
            waitForRecruitingAgentRun(progressDeps, job, start),
          ]);
          await waitForRecruitingAgentRun(progressDeps, job, start);
          await waitForRecruitingAgentRun(progressDeps, job, start);
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            counted: 0,
            remaining: target,
            sourceProgress: { started: true, sources: 3 },
          });
          expect(replayCursors).toEqual(expect.arrayContaining([null, "b", "c"]));
          expect(progressDeps.notify).toHaveBeenCalledTimes(2);
          expect(await wakes()).toHaveLength(0);

          // The worker posts the completed list itself. An already earned result is still
          // delivered at the cap, while a different open request must not start a search.
          const other = await roleRunFixture("Find one more engineer for this other role.");
          const otherScope = paidScope(other);
          await prisma.$transaction((tx) =>
            recruiting.setRoleSearchTarget(tx, otherScope, other.message, { asked: 1 }),
          );
          expect(await recruiting.roleDiscoveryGate(prisma, otherScope)).toMatchObject({
            remaining: 1,
          });
          expect((await accountSpend(prisma, userId))?.reached).toBe(false);
          const before = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
          await prisma.deploymentSettings.upsert({
            where: { id: "default" },
            create: { id: "default", accountMonthlySpendCapUsd: 0 },
            update: { accountMonthlySpendCapUsd: 0 },
          });
          try {
            expect(await accountSpend(prisma, userId)).toMatchObject({ capUsd: 0, reached: true });
            await check(start);
            await check(start + 1000);
            await Promise.all([check(start + 180_000), check(start + 180_000)]);
            await expectCompletedDelivery();
            // Completed sourcing is visible at the monthly cap, but a fresh paid search is not allowed.
            await expect(recruiting.roleDiscoveryGate(prisma, scope)).rejects.toThrow("account spending limit");
            const roleId = scope.roleId;
            expect(await prisma.recruitingCandidate.count({ where: { roleId } })).toBe(2);
            expect(
              await prisma.recruitingCandidate.count({
                where: { roleId, creditedRequestId: f.message.id, candidateKey },
              }),
            ).toBe(1);
            expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "user" } })).toBe(1);

            const spend = await accountSpend(prisma, userId);
            expect(spend).toMatchObject({ capUsd: 0, reached: true });
            const ledger = () => prisma.usageRecord.count({ where: { userId, spaceId } });
            const entries = await ledger();
            await expect(recruiting.roleDiscoveryGate(prisma, otherScope)).rejects.toThrow(
              "account spending limit",
            );
            expect(await roleRequestProgress(prisma, otherScope)).toMatchObject({
              counted: 0,
              remaining: 1,
              limit: "account",
            });
            await expect(
              paidSearchCaller(connector, route)(other, "deny-" + providerId),
            ).rejects.toThrow(/account budget|account spending limit/i);
            expect(
              await prisma.externalEffect.count({
                where: {
                  runId: other.run.id,
                  OR: [{ recruitingReservedUsd: { gt: 0 } }, { status: "completed" }],
                },
              }),
            ).toBe(0);
            expect(
              await prisma.recruitingSearchRequest.findUniqueOrThrow({
                where: {
                  roleId_sourceMessageId: { roleId: otherScope.roleId, sourceMessageId: other.message.id },
                },
              }),
            ).toMatchObject({ activeSearchKey: null });
            expect(await ledger()).toBe(entries);
            expect(await accountSpend(prisma, userId)).toEqual(spend);
            expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          } finally {
            if (before)
              await prisma.deploymentSettings.update({
                where: { id: "default" },
                data: { accountMonthlySpendCapUsd: before.accountMonthlySpendCapUsd },
              });
            else await prisma.deploymentSettings.delete({ where: { id: "default" } });
          }
          return;
        }

        if (failure === "empty results") {
          await check(start);
          await check(start + 180_000);
          const inputs = await wakes();
          expect(inputs).toHaveLength(1);
          expect(inputs[0]?.payload).toMatchObject({
            wakeKey: expect.stringContaining(":collected:"),
          });
          expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
            remaining: target,
            maxPeople: target,
          });
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          expect(methods.filter((m) => m === "GET")).toHaveLength(1);
          return;
        }

        if (failure === "prior refusal") {
          // A historical SDK operation retained the actual HTTP result before stopKind existed.
          await prisma.run.update({
            where: { id: f.run.id },
            data: {
              status: "failed",
              modelId: "local-protocol",
              modelProvider: "anthropic",
              error: "API Error: 402 Isolated protocol fixture",
              completedAt: new Date(start + 10_000),
            },
          });
          await check(start + 30_000);
          await check(start + 300_000);
          expect(await wakes()).toHaveLength(0);
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            counted: 0,
            verifiedAwaitingPresentation: 1,
            searchDelivery: "blocked",
          });
          expect(methods).toEqual(["POST", "GET"]);
          return;
        }
        await check(start);
        if (failure === "fulfilled in Results" || failure === "credit ownership") {
          // A single terminal receipt informs the role about the saved Results.
          await check(start + 1000);
          await Promise.all([check(start + 180_000), check(start + 180_000)]);
          await expectCompletedDelivery();
          await expect(recruiting.roleDiscoveryGate(prisma, scope)).resolves.toMatchObject({ remaining: 0 });
        }
        if (failure === "fulfilled in Results") {
          const progress = await roleRequestProgress(prisma, scope);
          expect(progress.searchDelivery).toBeUndefined();
          const asked = await recruiterRequestText(prisma, f.thread.id, f.message.id);
          expect(asked).toContain("At least seven years");
          expect(asked).toContain("No more spending today.");
          const sourceRead = await recruiting.listRecruitingCandidateSources(prisma, actor, {
            roleId: scope.roleId,
            candidateKey,
            limit: 1,
          });
          const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
            roleId: scope.roleId,
            query: "Protocol Person",
          });
          const field = sourceRead.roleAssessment?.find(
            (item) => item.label === "Requirements assessment",
          );
          expect(field?.structuredValue).toMatchObject({
            requirementChecks: [
              {
                evidence: "The profile documents eight years.",
                level: "strong",
                sourceUrls: [expect.stringMatching(/^https:/)],
              },
            ],
          });
          expect(
            listed.items.find((item) => item.candidateKey === candidateKey)?.latestSource?.report
              ?.fields,
          ).toContainEqual(field);
          // Only the existing calibration round is in chat.
          expect(
            await prisma.recruitingCalibrationRound.count({ where: { roleId: scope.roleId } }),
          ).toBe(1);
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          return;
        }
        if (failure === "credit ownership") {
          await prisma.run.update({
            where: { id: f.run.id },
            data: { status: "completed", completedAt: new Date(start) },
          });
          const next = await createThreadMessage(prisma, {
            role: "user",
            threadId: f.thread.id,
            blocks: [{ kind: "text", text: "Find one more new person." }],
          });
          // Re-open a pre-ownership deployment snapshot: only the complete bound original may reserve this person.
          await prisma.$executeRaw`UPDATE recruiting_candidates SET "creditedRequestId"=NULL WHERE "roleId"=${scope.roleId}`;
          await prisma.$executeRaw`UPDATE recruiting_search_requests SET "needsCreditReplay"=true WHERE "roleId"=${scope.roleId}`;
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            requestId: f.message.id,
            remaining: 0,
            counted: 0,
            verifiedAwaitingPresentation: 1,
          });
          // One previously found person plus one more. Concurrent delivery of the
          // same recruiter message must preserve the cumulative target on every read.
          const attempts = await Promise.all(
            [0, 1].map(() =>
              prisma.$transaction((tx) =>
                recruiting.setRoleSearchTarget(tx, scope, next, { asked: 1 }),
              ),
            ),
          );
          expect(attempts.map(({ target }) => target)).toEqual([2, 2]);
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            requestId: next.id, target: 2, counted: 0, verifiedAwaitingPresentation: 1, remaining: 1,
          });
          expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
            requestId: next.id, remaining: 1, maxPeople: 1,
          });
          const publishing = await prisma.run.create({
            data: {
              spaceId,
              userId,
              botId,
              threadId: f.thread.id,
              status: "running",
              trigger: "user",
              sourceMessageId: next.id,
            },
          });
          const raw = {
            operation: "calibration_round" as const,
            expectedRoleRevision: f.role.role.revision,
            candidateKeys: [candidateKey],
            requestId: next.id,
          };
          const effect = await prisma.externalEffect.create({
            data: {
              spaceId,
              runId: publishing.id,
              kind: "recruiting_research",
              status: "executing",
              request: raw,
              idempotencyKey: `duplicate-round:${publishing.id}`,
            },
          });
          // The requested list may show someone found on an earlier request. It must
          // never count them twice or fill the new request, even on replay.
          const publish = vi.fn(async (tx: Prisma.TransactionClient) => {
            const message = await createThreadMessageInTransaction(tx, {
              threadId: f.thread.id, runId: publishing.id, botId, role: "bot",
              clientNonce: `recruiting-round-list:${effect.id}`,
              blocks: [{ kind: "text", text: candidateKey, recruitingRoundList: { roundId: effect.id } }],
            });
            return { shownToRecruiter: { messageId: message.id, threadId: f.thread.id, roleId: scope.roleId, listed: 1 } };
          });
          const show = () => recruiting.saveRecruitingCalibrationRound(
            prisma, actor,
            { runId: publishing.id, effectId: effect.id, effectRequest: raw },
            raw, async () => undefined, publish,
          );
          const shown = await show();
          expect(shown).toMatchObject({ status: "saved", shownToRecruiter: { listed: 1 } });
          expect(await show()).toEqual(shown);
          expect(publish).toHaveBeenCalledOnce();
          expect(await prisma.recruitingCandidate.findFirstOrThrow({
            where: { roleId: scope.roleId, candidateKey },
          })).toMatchObject({ creditedRequestId: next.id });
          expect(await recruiting.roleRequestState(prisma, actor, scope.roleId)).toMatchObject({
            requestId: next.id, target: 2, counted: 1, remaining: 1,
          });
          // Prod walk 12-13: "get me to 25" after the first people were found started a request
          // that counted only people found after it. A total target counts everyone already
          // counted, so the request and Results report one number.
          const total = await createThreadMessage(prisma, {
            role: "user",
            threadId: f.thread.id,
            blocks: [{ kind: "text", text: "Get this role to three people in total." }],
          });
          await prisma.$transaction((tx) =>
            recruiting.setRoleSearchTarget(tx, scope, total, { asked: 3, total: true }),
          );
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            requestId: total.id,
            counted: 1,
            remaining: 2,
          });
          // A corrected absolute reading of that same message still replaces the target.
          const corrected = await prisma.$transaction((tx) =>
            recruiting.setRoleSearchTarget(tx, scope, total, { asked: 4, total: true }),
          );
          expect(corrected).toMatchObject({ requestId: total.id, target: 4, counted: 1, remaining: 3 });
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          return;
        }
        expect(await wakes()).toHaveLength(1);
        const notice = (await wakes())[0]!.payload as { text: string };
        expect(notice.text).toContain("At least seven years");
        expect(notice.text).not.toContain(providerId);
        const id = await acceptWake(f, f.run.id);
        expect((await wakes())[0]!.payload).toMatchObject({
          recruitingSearchCompletion: {
            added: 2, alreadySaved: 0, roleShortlisted: 0,
          },
        });
        await prisma.run.update({
          where: { id },
          data: {
            status: "failed",
            completedAt: new Date(start),
            stopKind: failure === "blocked" ? "model_blocked" : null,
            modelProvider: "anthropic",
            modelId: "local-protocol",
          },
        });
        await check(start + 1000);
        expect(await wakes()).toHaveLength(1);
        await Promise.all([check(start + 180_000), check(start + 180_000)]);
        const expected = failure === "blocked" ? 1 : 2;
        expect(await wakes()).toHaveLength(expected);
        if (calibrating || failure === "recovered after calibration") {
          expect(await roleRequestProgress(prisma, scope)).toMatchObject({
            counted: 0,
            remaining: target - 1,
            verifiedAwaitingPresentation: 1,
            searchDelivery: "pending",
          });
          expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
            remaining: target - 1,
            maxPeople: target - 1,
          });
          const next = (await wakes()).at(-1)!;
          const run = await prisma.run.create({
            data: {
              id: next.id,
              spaceId,
              userId,
              botId,
              threadId: f.thread.id,
              status: "running",
              trigger: "recruiting_research",
            },
          });
          await prisma.sessionInput.update({
            where: { id: next.id },
            data: { deliveredAt: new Date(), operationId: run.id },
          });
          const signal = new AbortController().signal;
          const invocationId = "collect-" + providerId;
          const effects = createEffectLedger(prisma);
          const call = {
            scope,
            operationId: run.id,
            invocationId,
            signal,
            memo: { getMemo: async () => undefined, setMemo: async () => {} },
            progress: () => {},
            services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
          };
          const services = {
            prisma,
            artifacts: deps.artifacts,
            events: {
              notify: async () => {},
              append: async () => {
                throw new Error("Unexpected extra event");
              },
              pauseRunForInput: unexpectedPause,
              publishTransient: async () => {},
            },
          };
          if (failure !== "published directly") {
            const raw = await paidSearchCaller(connector, route)(f, invocationId, run.id, signal, {
              runId: providerId,
            });
            const effect = await prisma.externalEffect.findUniqueOrThrow({
              where: { idempotencyKey: effectKey(invocationId) },
            });
            const collected = await peopleSearchReturned(services)(
              call,
              { route },
              PLATFORM_PEOPLE_SEARCH_ENDPOINT,
              effect.id,
              raw,
            );
            expect(collected).toMatchObject({ savedToResults: true });
          }
          if (failure === "after collection" || failure === "unpublished") {
            if (failure === "unpublished")
              await createThreadMessage(prisma, {
                threadId: f.thread.id,
                role: "bot",
                botId,
                runId: run.id,
                blocks: [{ kind: "text", text: "I have delivered the list." }],
              });
            await prisma.run.update({
              where: { id: run.id },
              data: {
                status: failure === "unpublished" ? "completed" : "failed",
                modelId: "local-protocol",
                modelProvider: "anthropic",
                completedAt: new Date(start + 180_001),
              },
            });
            await check(start + 200_000);
            expect(await wakes()).toHaveLength(2);
            await Promise.all([check(start + 500_000), check(start + 500_000)]);
            if (failure === "unpublished") {
              // A delivered notice is not sent again (user decision 12-11); the role's turn end
              // (openRequestAtStop, the Stop hook) continues a request whose saved verified people are unshown.
              expect(await wakes()).toHaveLength(2);
              await prisma.$transaction((tx) =>
                recruiting.continueRoleDiscovery(
                  tx,
                  scope,
                  "turn-ended:0",
                  f.message.id,
                  false,
                  Number.NEGATIVE_INFINITY,
                ),
              );
            }
            const attempts = await wakes();
            expect(attempts).toHaveLength(3);
            const resumed = attempts.at(-1)!;
            await prisma.run.create({
              data: {
                id: resumed.id,
                userId,
                spaceId,
                botId,
                threadId: f.thread.id,
                status: "running",
                trigger: "recruiting_research",
              },
            });
            await prisma.sessionInput.update({
              where: { id: resumed.id },
              data: { operationId: resumed.id, deliveredAt: new Date() },
            });
            call.operationId = resumed.id;
          }
          const publish = researchTool(services);
          if (publish.effect !== "internal") throw new Error("Expected native research tool");
          const publishSavedPeople = () =>
            publish.run(
              {
                operation: "calibration_round",
                replyLanguage: "zh",
                requestId: f.message.id,
                candidateKeys: [candidateKey],
              },
              { ...call, invocationId: "publish-" + providerId },
            );
          if (calibrating && failure !== "unpublished")
            expect((await roleRequestProgress(prisma, scope)).searchDelivery).toBe("pending");
          const receipt = await publishSavedPeople();
          await check(start + 900_000);
          const progress = await roleRequestProgress(prisma, scope);
          if (!calibrating) {
            expect(receipt).toMatchObject({ status: "results_only" });
            expect(await publishSavedPeople()).toEqual(receipt);
            expect(progress).toMatchObject({
              requestId: f.message.id, counted: 0, verifiedAwaitingPresentation: 1, remaining: target - 1,
            });
            expect(verifiedRequestCount(progress)).toBe(1);
            expect(await recruiting.roleRequestState(prisma, actor, scope.roleId)).toMatchObject({
              requestId: f.message.id, counted: 1, remaining: target - 1,
              qualifyingNotShownInChat: [{ candidateKey, name: "Protocol Person", shownInList: null }],
            });
            const results = await recruiting.listRecruitingCandidates(prisma, actor, { roleId: scope.roleId });
            expect(results.items.map((row) => row.candidateKey)).toContain(candidateKey);
            expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "bot" } })).toBe(0);
            expect(await prisma.recruitingCalibrationRound.count({ where: { roleId: scope.roleId } })).toBe(1);
            expect(await nextRound()).toHaveLength(0);
            expect(methods.filter((m) => m === "POST")).toHaveLength(1);
            return;
          }
          expect(progress).toMatchObject({
            requestId: f.message.id,
            counted: 1,
            remaining: target - 1,
            verifiedAwaitingPresentation: 0,
          });
          const message = await prisma.message.findFirstOrThrow({
            where: {threadId: f.thread.id, clientNonce: {startsWith: "recruiting-round-list:"}},
          });
          const blocks = message.blocks as {kind: string; text?: string; recruitingRoundList?: {roundId?: string}}[];
          // The round's spreadsheet is built when the recruiter downloads it.
          const roundId = blocks.find(b=>b.recruitingRoundList)?.recruitingRoundList?.roundId;
          const csv = parseCsv((await recruitingRoundCsv(prisma, actor, {threadId: f.thread.id, roundId: roundId!})).csv);
          const chat = blocks.find(b=>b.kind==="text")!.text!;
          expect(chat).toContain("本轮");
          expect(chat).not.toContain("本次请求已核实达标");
          const members = await prisma.recruitingCandidateOccurrence.findMany({where:{roleId:scope.roleId}});
          for (const person of output.structured.people) {
            expect(members.find(row=>row.linkedinUrl === person.linkedin_url)?.name).toBe(person.name);
            const row = csv.rows.find(cells=>cells[csv.header.indexOf("LinkedIn")] === person.linkedin_url);
            if (person.hard_criteria[0]!.status !== "confirmed") {
              expect(row).toBeUndefined();
              expect(chat).not.toContain(person.linkedin_url);
              continue;
            }
            expect(row).toBeDefined();
            expect(row![csv.header.indexOf("Name")]).toBe(person.name);
            expect(row![csv.header.indexOf("Grade")]).toBe(person.match_tier);
            expect(row![csv.header.indexOf("Match score")]).toBe(String(person.match_score));
            expect(row![csv.header.indexOf("Selection reason")]).toBe(person.fit_reasons);
            expect(chat).toContain(person.name);
            expect(chat).toContain(person.linkedin_url);
          }
          expect(csv.rows).toHaveLength(progress.counted);
          expect(progress.searchDelivery).toBeUndefined();
          expect(progress.activeSearchRunId).toBeNull();
          expect(
            await prisma.externalEffect.findUnique({
              where: { idempotencyKey: "work_estimate:" + providerId },
            }),
          ).toMatchObject({ status: "done" });
          expect(await nextRound()).toHaveLength(1);
          expect(
            await prisma.message.count({
              where: {
                threadId: f.thread.id,
                clientNonce: { startsWith: "recruiting-round-list:" },
              },
            }),
          ).toBe(1);
          expect(
            await prisma.message.count({ where: { threadId: f.thread.id, role: "user" } }),
          ).toBe(1);
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          return;
        }
        const blocked = failure === "blocked";
        const last = id;
        if (!blocked) {
          const next = (await wakes())[1]!;
          await prisma.run.create({
            data: {
              id: next.id,
              userId,
              spaceId,
              botId,
              threadId: f.thread.id,
              trigger: "recruiting_research",
              modelProvider: "anthropic",
              modelId: "local-protocol",
              status: "failed",
              completedAt: new Date(start + 180_001),
            },
          });
          await prisma.sessionInput.update({
            where: { id: next.id },
            data: { operationId: next.id, deliveredAt: new Date() },
          });
          await check(start + 360_000);
          const attempts = await wakes();
          expect(attempts).toHaveLength(3);
          const third = attempts.at(-1)!;
          await prisma.run.create({
            data: {
              id: third.id,
              userId,
              spaceId,
              botId,
              threadId: f.thread.id,
              status: "failed",
              trigger: "recruiting_research",
              modelId: "local-protocol",
              modelProvider: "anthropic",
              completedAt: new Date(start + 360_001),
            },
          });
          await prisma.sessionInput.update({
            where: { id: third.id },
            data: { operationId: third.id, deliveredAt: new Date() },
          });
          await Promise.all([check(start + 13 * 60 * 60_000), check(start + 13 * 60 * 60_000)]);
          expect(await wakes()).toHaveLength(4);
          expect(methods.filter((m) => m === "POST")).toHaveLength(1);
          return;
        }
        for (let i = 1; i <= 3; i++) await check(start + 180_000 * (i + 1));
        expect(await wakes()).toHaveLength(expected);
        expect(await roleRequestProgress(prisma, scope)).toMatchObject({
          requestId: f.message.id,
          counted: 0,
          remaining: 2,
          searchDelivery: "blocked",
        });
        const recoveredAt = new Date(start + 800_000);
        const healthy = await prisma.run.create({
          data: {
            spaceId,
            userId,
            botId,
            threadId: f.thread.id,
            status: "completed",
            trigger: "recruiting_checkin",
            modelProvider: "anthropic",
            modelId: "local-protocol",
            completedAt: recoveredAt,
          },
        });
        // A quiet completed job is not a model recovery receipt.
        await check(start + 900_000);
        expect(await wakes()).toHaveLength(expected);
        await prisma.usageRecord.create({
          data: {
            runId: healthy.id,
            userId,
            spaceId,
            botId,
            provider: "anthropic",
            model: "local-protocol",
            outputTokens: 3,
            unit: "tokens",
          },
        });
        await Promise.all([check(start + 900_000), check(start + 900_000)]);
        expect(await wakes()).toHaveLength(expected + 1);
        expect((await wakes()).at(-1)?.payload).toMatchObject({
          text: expect.stringContaining("request_state"),
          recruitingTerminalKey: expect.stringContaining(providerId),
          recruitingRequestId: f.message.id,
        });
        expect(await roleRequestProgress(prisma, scope)).toMatchObject({
          requestId: f.message.id,
          counted: 0,
          remaining: 2,
          searchDelivery: "pending",
        });
        // A notice is delivered once (nextTerminalDeliveryKey): once the role's turn on it has
        // completed, no chat update is coming, and the request reads as open, not "preparing"
        // (prod 12-14: "Preparing chat update" beside a stopped 115 / 200, and the collected
        // search's continuation was skipped because a delivery still read as pending).
        const delivered = (await wakes()).at(-1)!;
        await prisma.run.create({
          data: {
            id: delivered.id,
            userId,
            spaceId,
            botId,
            threadId: f.thread.id,
            status: "completed",
            trigger: "recruiting_research",
            modelId: "local-protocol",
            modelProvider: "anthropic",
            completedAt: new Date(start + 900_001),
          },
        });
        await prisma.sessionInput.update({
          where: { id: delivered.id },
          data: { operationId: delivered.id, deliveredAt: new Date() },
        });
        expect((await roleRequestProgress(prisma, scope)).searchDelivery).toBeUndefined();
        expect(methods.filter((m) => m === "POST")).toHaveLength(1);
        expect(methods.filter((m) => m === "GET")).toHaveLength(1);
        expect(
          await prisma.usageRecord.count({
            where: { spaceId, userId, callId: { endsWith: providerId }, costUsd: 0.025 },
          }),
        ).toBe(1);
        expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "user" } })).toBe(
          1,
        );
        expect(await prisma.run.findUnique({ where: { id: last } })).toMatchObject({
          status: "failed",
        });
      } finally {
        await connector.close();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await prisma.externalEffect.deleteMany({ where: { run: { threadId: f.thread.id } } });
      }
    },
  );

  it("recovers an authorized search after a pre-connect failure, a throttle, and an accepted POST returning HTTP 503", async () => {
    const f = await roleRunFixture();
    const route = await assignedAgentRunRoute();
    const scope = paidScope(f);
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 3 }),
    );
    const providerId = "agent_run_retry_" + suffix;
    let attempts = 0;
    let listReads = 0;
    let runReads = 0;
    const creations: string[] = [];
    const mcp = mcpFetch(
      { failNext: false, initializations: 0 },
      PLATFORM_PEOPLE_SEARCH_ENDPOINT + ",agent_run",
    );
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(logicalHref(input, init));
      if (url.hostname === "mcp.exa.ai") return mcp(input, init);
      if (url.origin !== "https://api.exa.ai") throw new Error("Unexpected destination");
      if (url.pathname === "/agent/runs" && init?.method === "POST") {
        attempts++;
        if (attempts === 1)
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          });
        if (attempts === 2) return Response.json({ message: "Please retry" }, { status: 429 });
        creations.push(JSON.parse(String(init.body)).metadata.recruitingDispatch);
        return Response.json({ message: "upstream unavailable" }, { status: 503 });
      }
      if (url.pathname === "/agent/runs" && init?.method === "GET") {
        listReads++;
        return Response.json({
          data:
            listReads === 1
              ? []
              : [
                  {
                    id: providerId,
                    object: "agent_run",
                    status: "running",
                    createdAt: new Date().toISOString(),
                    request: { metadata: { recruitingDispatch: creations[0] } },
                  },
                ],
          hasMore: false,
        });
      }
      if (url.pathname === "/agent/runs/" + providerId && init?.method === "GET") {
        runReads++;
        return Response.json({ id: providerId, status: "completed", costDollars: { total: 0 } });
      }
      throw new Error("Unexpected search request");
    };
    vi.stubEnv("EXA_API_KEY", "offline-retry-test-key");
    vi.stubGlobal("fetch", transport);
    const connector = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
    const call = paidSearchCaller(connector, route);
    try {
      await expect(call(f, "retry-" + suffix)).rejects.toThrow("Search dispatch is unconfirmed");
      expect(attempts).toBe(3);
      expect(creations).toEqual([expect.any(String)]);
      const currentEffect = () =>
        prisma.externalEffect.findUniqueOrThrow({
          where: { idempotencyKey: effectKey("retry-" + suffix) },
        });
      expect(await currentEffect()).toMatchObject({
        status: "uncertain",
        recruitingReservedUsd: expect.any(Number),
      });
      const enqueue = vi.fn(
        async (
          _job: import("../ports/index.js").BackgroundJob,
        ) => {},
      );
      const deps = { prisma, jobs: { enqueue }, events: { wakeSessions: vi.fn(async () => {}) } };
      const first = new Date(Date.now() + 180_000);
      await rearmRecruitingAgentRunWaits(deps, first, 50);
      await rearmRecruitingAgentRunWaits(deps, first, 50);
      expect(listReads).toBe(1);
      expect(await currentEffect()).toMatchObject({
        status: "uncertain",
        recruitingReservedUsd: expect.any(Number),
      });
      await expect(call(f, "while-unknown-" + suffix)).rejects.toThrow();
      expect(attempts).toBe(3);
      const next = new Date(first.getTime() + 180_000);
      await rearmRecruitingAgentRunWaits(deps, next, 50);
      expect(listReads).toBe(2);
      expect(await currentEffect()).toMatchObject({
        status: "completed",
        result: { recruitingSearchBinding: { runId: providerId, requestId: f.message.id } },
      });
      expect(await roleRequestProgress(prisma, scope)).toMatchObject({
        activeSearchRunId: providerId,
        remaining: 3,
      });
      const job = enqueue.mock.calls
        .map(([queued]) => queued)
        .find(
          (queued) =>
            queued.name === "recruiting_agent_run.wait" && queued.payload.agentRunId === providerId,
        );
      if (job?.name !== "recruiting_agent_run.wait") throw new Error("No search follow-up queued");
      await waitForRecruitingAgentRun(deps, job.payload, next.getTime());
      await waitForRecruitingAgentRun(deps, job.payload, next.getTime());
      const wakes = await prisma.sessionInput.findMany({
        where: {
          session: { threadId: f.thread.id },
          payload: { path: ["recruitingRequestId"], equals: f.message.id },
        },
      });
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.payload).toMatchObject({
        internal: true,
        text: expect.stringContaining(providerId),
      });
      expect(runReads).toBe(2);
      expect(creations).toHaveLength(1);
      expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "user" } })).toBe(
        1,
      );
    } finally {
      await connector.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await prisma.externalEffect.deleteMany({ where: { run: { threadId: f.thread.id } } });
    }
  }, 15_000);

  it.each([false, true])(
    "recovers a definitively unsubmitted search after the original tool deadline unless stopped (%s)",
    async (stopped) => {
      const f = await roleRunFixture();
      const route = await assignedAgentRunRoute();
      const scope = paidScope(f);
      await prisma.$transaction((tx) =>
        recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 3 }),
      );
      const controller = new AbortController();
      const attempts: string[] = [];
      const providerId = "agent_run_after_timeout_" + suffix;
      let accepted = 0;
      let ready = false;
      const transport: typeof fetch = async (input, init) => {
        expect(logicalHref(input, init)).toBe("https://api.exa.ai/agent/runs");
        expect(init?.method).toBe("POST");
        attempts.push(JSON.parse(String(init?.body)).metadata.recruitingDispatch);
        if (!ready) {
          setTimeout(() => controller.abort(new Error("SDK deadline")), 50);
          return Response.json({ message: "try later" }, { status: 429 });
        }
        accepted++;
        return Response.json({ id: providerId, status: "running" });
      };
      vi.stubEnv("EXA_API_KEY", "offline-retry-test-key");
      vi.stubGlobal("fetch", transport);
      const connector = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
      const call = paidSearchCaller(connector, route);
      // A reconciler that selected the pending token before the 429 can mark the released row uncertain.
      const execute = connector.execute.bind(connector);
      let marked = 0;
      if (!stopped) vi.spyOn(connector, "execute").mockImplementationOnce(async function* (request, context) {
        try {
          yield* execute(request, context);
        } finally {
          marked = (await prisma.externalEffect.updateMany({
            where: { idempotencyKey: effectKey("expired-" + suffix), status: "executing" },
            data: { status: "uncertain" },
          })).count;
        }
      });
      try {
        await expect(call(f, "expired-" + suffix, f.run.id, controller.signal)).rejects.toThrow();
        if (!stopped) expect(marked).toBe(1);
        if (stopped)
          await prisma.$transaction(async (tx) => {
            await tx.thread.update({
              where: { id: f.thread.id },
              data: { nextEventSeq: { increment: 0 } },
            });
            await recruiting.endThreadWorkInTransaction(tx, scope);
          });
        const jobs = { enqueue: vi.fn(async () => {}) };
        ready = true;
        const after = new Date(Date.now() + 180_000);
        await rearmRecruitingAgentRunWaits({ prisma, jobs }, after, 50);
        await rearmRecruitingAgentRunWaits({ prisma, jobs }, after, 50);
        expect(
          await prisma.sessionInput.count({
            where: {
              session: { threadId: f.thread.id },
              payload: { path: ["recruitingRequestId"], equals: f.message.id },
            },
          }),
        ).toBe(stopped ? 0 : 1);
        if (stopped) {
          expect(accepted).toBe(0);
          expect(attempts).toHaveLength(1);
          return;
        }
        const automatic = await acceptWake(f, f.run.id);
        await call(f, "after-timeout-" + suffix, automatic);
        await call(f, "after-timeout-" + suffix, automatic);
        expect(attempts).toHaveLength(2);
        expect(accepted).toBe(1);
        expect(await roleRequestProgress(prisma, scope)).toMatchObject({
          activeSearchRunId: providerId,
          remaining: 3,
        });
        expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "user" } })).toBe(
          1,
        );
      } finally {
        await connector.close();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await prisma.externalEffect.deleteMany({ where: { run: { threadId: f.thread.id } } });
      }
    },
  );

  it("requires the recruiter's original chat decision and resumes only the same request at its cumulative USD ceiling", async () => {
    const f = await roleRunFixture(),
      other = await roleRunFixture();
    for (const r of [f, other]) {
      await prisma.recruitingCalibrationRound.create({
        data: {
          roleId: r.role.role.id,
          round: 1,
          candidateKeys: ["prior"],
          effectId: "budget-prior-" + r.run.id,
          approvedAt: new Date(),
          ownerBotId: botId,
        },
      });
      await prisma.$transaction((tx) =>
        recruiting.setRoleSearchTarget(tx, paidScope(r), r.message, { asked: 3 }),
      );
    }
    const scope = paidScope(f),
      decision = "Use USD 5.50 total for this same search and keep going.";
    const msg = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "user",
      blocks: [{ kind: "text", text: decision }],
    });
    await prisma.run.update({
      where: { id: f.run.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const human = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: f.thread.id,
        status: "running",
        trigger: "user",
        sourceMessageId: msg.id,
      },
    });
    const args = {
      operation: "set_search_budget" as const,
      requestId: f.message.id,
      currency: "USD" as const,
      totalUsd: 5.5,
      previousTotalUsd: null,
      authorizationQuote: decision,
      amountExpression: "5.50",
      amountUsd: 5.5,
      change: "total" as const,
    };
    const invoke = async (runId: string, params: typeof args, key: string) => {
      const effect = await prisma.externalEffect.upsert({
        where: { idempotencyKey: key },
        update: {},
        create: {
          idempotencyKey: key,
          spaceId,
          runId,
          kind: "recruiting_research",
          status: "executing",
          request: params,
        },
      });
      return recruiting.saveRoleSearchTarget(prisma, actor, runId, effect.id, params);
    };
    await expect(invoke(other.run.id, args, "cross-" + f.run.id)).rejects.toThrow();
    await expect(invoke(f.run.id, args, "no-consent-" + f.run.id)).rejects.toThrow();
    await expect(
      invoke(human.id, { ...args, totalUsd: 50 }, "wrong-amount-" + f.run.id),
    ).rejects.toThrow();
    expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBeNull();
    await invoke(human.id, args, "grant-" + f.run.id);
    await invoke(human.id, args, "grant-" + f.run.id);
    expect(await roleRequestProgress(prisma, scope)).toMatchObject({
      searchBudget: { approvedTotalUsd: 5.5, settledUsd: 0, reservedUsd: 0 },
    });
    expect(
      (await roleRequestProgress(prisma, paidScope(other))).searchBudget?.approvedTotalUsd,
    ).toBeNull();
    expect(
      await prisma.sessionInput.count({
        where: {
          session: { threadId: f.thread.id },
          payload: { path: ["recruitingRequestId"], equals: f.message.id },
        },
      }),
    ).toBe(1);
    const workerRun = await acceptWake(f, human.id);
    const route = await exaRoute(userId);
    await prisma.botMcpServer.create({
      data: { spaceId, userId, botId, serverId: route.resourceId, allowedTools: ["agent_run"] },
    });
    const id = "agent_run_budget_" + crypto.randomUUID(),
      charges: number[] = [];
    const mcp = mcpFetch(
      { failNext: false, initializations: 0 },
      PLATFORM_PEOPLE_SEARCH_ENDPOINT + ",agent_run",
    );
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(logicalHref(input, init));
      if (url.hostname === "mcp.exa.ai") return mcp(input, init);
      if (
        url.origin === "https://api.exa.ai" &&
        url.pathname === "/agent/runs" &&
        init?.method === "POST"
      ) {
        charges.push(JSON.parse(String(init.body)).budget.maxCostDollars);
        return Response.json({
          id,
          object: "agent_run",
          status: "running",
          createdAt: new Date().toISOString(),
        });
      }
      if (
        url.origin === "https://api.exa.ai" &&
        url.pathname === "/agent/runs/" + id &&
        init?.method === "GET"
      )
        return Response.json({
          id,
          object: "agent_run",
          status: "failed",
          costDollars: { total: 5.5 },
        });
      throw new Error("Unexpected fixture destination");
    };
    vi.stubGlobal("fetch", transport);
    vi.stubEnv("EXA_API_KEY", "offline-budget-test");
    const connector = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
    const call = paidSearchCaller(connector, route);
    try {
      const signal = new AbortController().signal;
      const wave = { query: "Find verified people", effort: "auto", requestedPeople: 10 };
      await call(f, "budget-wave-" + suffix, workerRun, signal, wave);
      await call(f, "budget-wave-" + suffix, workerRun, signal, wave);
      expect(charges).toEqual([5.5]);
      const active = await roleRequestProgress(prisma, scope);
      expect(active.searchBudget).toMatchObject({
        reservedUsd: 5.5,
        settledUsd: 0,
        firstStartedAt: expect.any(String),
      });
      expect(active.limit).toBeUndefined();
      await call(f, "budget-fee-" + suffix, workerRun, signal, { runId: id });
      expect((await roleRequestProgress(prisma, scope)).searchBudget).toMatchObject({
        reservedUsd: 0,
        settledUsd: 5.5,
      });
      await prisma.recruitingCandidate.create({
        data: { roleId: scope.roleId, candidateKey: "linkedin:/in/budget-recheck" },
      });
      await expect(
        call(f, "unapproved-extra-" + suffix, workerRun, signal, {
          query: "recheck",
          effort: "low",
          recheckCandidateKeys: ["linkedin:/in/budget-recheck"],
        }),
      ).rejects.toThrow();
      expect(charges).toEqual([5.5]);
    } finally {
      await connector.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("binds natural chat additions and brief answers to one original decision and the actual published proposal", async () => {
    const f = await roleRunFixture();
    const scope = paidScope(f);
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 3 }),
    );
    let runId = f.run.id;
    const turn = async (text: string) => {
      await prisma.run.update({ where: { id: runId }, data: { status: "completed" } });
      const message = await createThreadMessage(prisma, {
        threadId: f.thread.id,
        role: "user",
        blocks: [{ kind: "text", text }],
      });
      const run = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId: f.thread.id,
          status: "running",
          trigger: "user",
          sourceMessageId: message.id,
        },
      });
      runId = run.id;
      return message;
    };
    type Input = Extract<
      RecruitingResearchToolInput,
      { operation: "set_search_budget" | "propose_search_budget" }
    >;
    const invoke = async (input: Input) => {
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          idempotencyKey: crypto.randomUUID(),
          kind: "recruiting_research",
          status: "executing",
          request: input,
        },
      });
      return recruiting.saveRoleSearchTarget(prisma, actor, runId, effect.id, input);
    };
    const base = {
      operation: "set_search_budget" as const,
      requestId: f.message.id,
      currency: "USD" as const,
    };
    const grant = async (
      words: string,
      expression: string,
      amountUsd: number,
      previousTotalUsd: number | null,
      totalUsd: number,
      change: "total" | "additional" = "total",
      currencyExpression?: string,
    ) => {
      await turn(words);
      return invoke({
        ...base,
        authorizationQuote: words,
        amountExpression: expression,
        amountUsd,
        change,
        previousTotalUsd,
        totalUsd,
        ...(currencyExpression ? { currencyExpression } : {}),
      });
    };
    await expect(grant("Limit this search to CAD $10.", "10", 10, null, 10)).rejects.toThrow();
    await expect(grant("I approve $3.15.", "3.15", 315, null, 315)).rejects.toThrow();
    await expect(grant("I approve $0.10.", "0.10", 10, null, 10)).rejects.toThrow();
    await grant("五美元", "五美元", 5, null, 5, "total", "美元");
    const add = {
      ...base,
      authorizationQuote: "再加两美元",
      amountExpression: "两美元",
      amountUsd: 2,
      change: "additional" as const,
      previousTotalUsd: 5,
      totalUsd: 7,
    };
    await turn(add.authorizationQuote);
    await invoke(add);
    await invoke(add);
    await expect(invoke({ ...add, previousTotalUsd: 7, totalUsd: 9 })).rejects.toThrow();
    await grant(
      "For ALL applicants I approve 10 US dollars total on this request.",
      "10 US dollars",
      10,
      7,
      10,
    );
    await grant("same $2 again", "$2", 2, 10, 12, "additional");
    const ask = {
      operation: "propose_search_budget" as const,
      requestId: f.message.id,
      currency: "USD" as const,
      previousTotalUsd: 12,
      totalUsd: 13,
      question: "继续这次搜索，总计最多 {{totalCredits}} 积分，可以吗？",
    };
    await expect(
      invoke({ ...ask, totalUsd: 500, question: "提高到五美元好吗？" }),
    ).rejects.toThrow();
    const proposal = (await invoke(ask)) as { messageId: string };
    const question = await prisma.message.findUniqueOrThrow({ where: { id: proposal.messageId } });
    expect(question.blocks).toEqual([
      { kind: "text", text: ask.question.replace("{{totalCredits}}", "2600") },
    ]);
    expect(await invoke(ask)).toMatchObject({ messageId: proposal.messageId });
    expect(await prisma.message.count({ where: { threadId: f.thread.id, role: "bot" } })).toBe(1);
    expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBe(12);
    await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "bot",
      botId,
      runId,
      blocks: [{ kind: "text", text: "May I send the scheduling email?" }],
    });
    await turn("好");
    const answer = {
      ...base,
      authorizationQuote: "好",
      amountSourceMessageId: proposal.messageId,
      previousTotalUsd: 12,
      totalUsd: 13,
    };
    await expect(invoke(answer)).rejects.toThrow();
    await expect(
      invoke({
        ...base,
        authorizationQuote: "好",
        amountExpression: "好",
        amountUsd: 13,
        change: "total",
        previousTotalUsd: 12,
        totalUsd: 13,
      }),
    ).rejects.toThrow();
    expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBe(12);
    const second = (await invoke(ask)) as { messageId: string };
    await turn("好");
    await invoke({ ...answer, amountSourceMessageId: second.messageId });
    expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBe(13);
  });

  it("uses the actual Kruit main chat proposal and its forwarded human reply to raise only the original role request", async () => {
    const f = await roleRunFixture(),
      scope = paidScope(f);
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 2 }),
    );
    const main = await prisma.bot.create({
      data: {
        userId,
        spaceId,
        name: "Kruit",
        color: "blue",
        spawnKey: `recruiting:${userId}:main`,
      },
    });
    try {
      const thread = await prisma.thread.create({ data: { userId, spaceId, botId: main.id } });
      const instruction = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "What would it cost to finish that search?" }],
      });
      const run = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: main.id,
          threadId: thread.id,
          sourceMessageId: instruction.id,
          status: "running",
          trigger: "user",
        },
      });
      const effects = createEffectLedger(prisma),
        events = {
          notify: vi.fn(async () => {}),
          pauseRunForInput: unexpectedPause,
          publishTransient: vi.fn(async () => {}),
          append: vi.fn(async () => {
            throw new Error("unexpected append");
          }),
        };
      const tool = researchTool({ prisma, events });
      const invoke = (
        runId: string,
        threadId: string,
        speaker: string,
        input: Record<string, unknown>,
      ) =>
        tool.run(input, {
          scope: { ...scope, threadId, botId: speaker, sessionId: threadId },
          operationId: runId,
          invocationId: crypto.randomUUID(),
          signal: new AbortController().signal,
          memo: { getMemo: async () => undefined, setMemo: async () => {} },
          progress: () => {},
          services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
        });
      const base = {
        requestId: f.message.id,
        totalUsd: 7.25,
        currency: "USD",
        previousTotalUsd: null,
      };
      await invoke(run.id, thread.id, main.id, {
        ...base,
        operation: "propose_search_budget",
        roleId: scope.roleId,
        question: "May I use a total of {{totalCredits}} credits for this search?",
      });
      const question = await prisma.message.findFirstOrThrow({
        where: { threadId: thread.id, role: "bot", runId: run.id },
      });
      expect(question.blocks).toEqual([
        { kind: "text", text: "May I use a total of 1450 credits for this search?" },
      ]);
      expect(events.notify).toHaveBeenCalledWith(thread.id, expect.any(Number));
      expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBeNull();
      const human = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Yes, continue." }],
      });
      await copyRecruiterMessageToRole(
        { prisma, events },
        { spaceId, threadId: thread.id, sourceMessageId: human.id },
        {
          threadId: f.thread.id,
          botId,
          deliveryKey: nativeRecruiterDeliveryKey(human.id),
          askedMessageId: human.id,
        },
      );
      const copy = await prisma.message.findFirstOrThrow({
        where: {
          threadId: f.thread.id,
          clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(human.id)),
        },
      });
      await prisma.run.update({ where: { id: f.run.id }, data: { status: "completed" } });
      const roleRun = await prisma.run.create({
        data: {
          userId,
          spaceId,
          botId,
          threadId: f.thread.id,
          trigger: "user",
          status: "running",
          sourceMessageId: copy.id,
        },
      });
      await invoke(roleRun.id, f.thread.id, botId, {
        ...base,
        operation: "set_search_budget",
        authorizationQuote: "Yes, continue.",
        amountSourceMessageId: question.id,
      });
      expect((await roleRequestProgress(prisma, scope)).searchBudget?.approvedTotalUsd).toBe(7.25);
      expect(await prisma.message.count({ where: { threadId: thread.id, role: "bot" } })).toBe(1);
    } finally {
      await prisma.bot.update({ where: { id: main.id }, data: { spawnKey: null } });
    }
  });
  it("commits the original request's ceiling and target together through the selected role-opening card", async () => {
    const membership = await prisma.member.create({
      data: {
        id: crypto.randomUUID(),
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    try {
      await prisma.spaceMember.create({
        data: {
          id: crypto.randomUUID(),
          spaceId,
          organizationId,
          userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      const quote = "Spend at most USD 0.025 on this request.";
      const main = await roleRunFixture("Find 50 payment engineers. " + quote);
      const panel = { spaceId, threadId: main.thread.id, runId: main.run.id };
      await prisma.run.update({ where: { id: main.run.id }, data: { status: "waiting_input" } });
      const card = await createThreadMessage(prisma, {
        threadId: main.thread.id,
        botId,
        runId: main.run.id,
        role: "bot",
        blocks: [
          {
            kind: "ask",
            text: "Open this role?",
            status: "pending",
            toolCallId: "open-role",
            actions: [{ id: "yes", label: "Open this role" }],
          },
        ],
      });
      expect(
        await recruiting.answerRunInput(prisma, {
          ...panel,
          messageId: card.id,
          answeredByUserId: userId,
          answer: "yes",
        }),
      ).toBe(true);
      const answer = await prisma.message.findFirstOrThrow({
        where: { threadId: main.thread.id, role: "user", runId: main.run.id },
      });
      const helper = await prisma.bot.create({
        data: { spaceId, userId, name: "Role colleague", color: "blue" },
      });
      const open = async (
        title: string,
        origin = main,
        decision = answer,
        confirmedOriginalTerms?: boolean,
      ) => {
        const created = await openRoleGroup(prisma, {
          ...actor,
          threadId: origin.thread.id,
          title,
          botIds: [botId, helper.id],
          askedMessageId: origin.message.id,
          decisionMessageId: decision.id,
        });
        const threadId = created.group.thread!.id;
        await copyRecruiterMessageToRole(
          { prisma, events: { notify: async () => {} } },
          { spaceId, threadId: origin.thread.id },
          {
            threadId,
            botId,
            deliveryKey: nativeRecruiterDeliveryKey(decision.id),
            askedMessageId: decision.id,
            originalRequestId: origin.message.id,
            confirmedOriginalTerms,
          },
        );
        const copied = await prisma.message.findFirstOrThrow({ where: { threadId, role: "user" } });
        const run = await prisma.run.create({
          data: {
            ...actorIds,
            threadId,
            botId,
            trigger: "user",
            status: "running",
            sourceMessageId: copied.id,
          },
        });
        return { threadId, roleId: created.roleId!, runId: run.id };
      };
      const actorIds = { userId, spaceId };
      const role = await open("Payments");
      const initialBudget = {
        currency: "USD" as const,
        authorizationQuote: quote,
        amountExpression: "USD 0.025",
        totalUsd: 0.025,
      };
      const input = { operation: "set_search_target" as const, asked: 50, initialBudget };
      const save = async (
        runId: string,
        params: Extract<RecruitingResearchToolInput, { operation: "set_search_target" }>,
        key = crypto.randomUUID(),
      ) => {
        const effect = await prisma.externalEffect.upsert({
          where: { idempotencyKey: key },
          update: {},
          create: {
            spaceId,
            runId,
            kind: "recruiting_research",
            status: "executing",
            idempotencyKey: key,
            request: params,
          },
        });
        return recruiting.saveRoleSearchTarget(prisma, actor, runId, effect.id, params);
      };
      const requests = (roleId: string) =>
        prisma.recruitingSearchRequest.count({ where: { roleId } });
      await expect(
        save(role.runId, { ...input, initialBudget: { ...initialBudget, totalUsd: 0.25 } }),
      ).rejects.toThrow();
      expect(await requests(role.roleId)).toBe(0);
      expect(
        await prisma.sessionInput.count({
          where: { session: { threadId: role.threadId }, trigger: "recruiting_checkin" },
        }),
      ).toBe(0);
      const key = crypto.randomUUID();
      await save(role.runId, input, key);
      await save(role.runId, input, key);
      await save(role.runId, input);
      expect(await roleRequestProgress(prisma, { ...actor, ...role })).toMatchObject({
        target: 50,
        searchBudget: { approvedTotalUsd: 0.025, reservedUsd: 0, settledUsd: 0 },
      });
      expect(
        await prisma.externalEffect.count({
          where: {
            runId: role.runId,
            request: { path: ["operation"], equals: "set_search_budget" },
            result: { path: ["sourceMessageId"], equals: main.message.id },
          },
        }),
      ).toBe(1);
      const uncapped = await roleRunFixture(
        "Find ten production Kubernetes maintainers. Show each person's evidence.",
      );
      await expect(
        save(uncapped.run.id, {
          ...input,
          asked: 10,
          initialBudget: {
            currency: "USD",
            authorizationQuote: "Spend cap for this request: $5.",
            amountExpression: "$5",
            totalUsd: 5,
          },
        }),
      ).rejects.toThrow("initialBudget: null");
      expect(await requests(uncapped.role.role.id)).toBe(0);
      // A message typed during the turn holds the search back until the agent has taken it in;
      // the SDK's queued_command attachment records that it has (prod 12-15 "cash base").
      const typedMidTurn = await createThreadMessage(prisma, {
        threadId: uncapped.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "cash base" }],
      });
      const session = await prisma.conversationSession.create({
        data: { id: crypto.randomUUID(), spaceId, userId, threadId: uncapped.thread.id, botId },
      });
      const midTurnInput = await prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq: 1,
          kind: "message",
          trigger: "user",
          messageId: typedMidTurn.id,
          payload: {},
        },
      });
      const target = { operation: "set_search_target" as const, asked: 10, initialBudget: null };
      await expect(save(uncapped.run.id, target)).rejects.toThrow(/newer message/);
      await prisma.sessionEntry.create({
        data: {
          sessionId: session.id,
          id: crypto.randomUUID(),
          seq: 1,
          timestamp: BigInt(Date.now()),
          type: "claude",
          body: {
            type: "attachment",
            attachment: { type: "queued_command", source_uuid: midTurnInput.id },
          },
        },
      });
      await save(uncapped.run.id, target);
      // A background turn (a search result, no message of its own) that takes in the recruiter's
      // typed message acts on it as that message's run does (stage 12-15 mid-turn play).
      await prisma.run.update({ where: { id: uncapped.run.id }, data: { status: "completed" } });
      const background = await prisma.run.create({
        data: {
          userId,
          spaceId,
          threadId: uncapped.thread.id,
          botId: uncapped.run.botId,
          trigger: "recruiting_checkin",
          status: "running",
        },
      });
      const typedIntoBackground = await createThreadMessage(prisma, {
        threadId: uncapped.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Find people who would accept 150-300k." }],
      });
      const backgroundInput = await prisma.sessionInput.create({
        data: {
          sessionId: session.id,
          seq: 2,
          kind: "message",
          trigger: "user",
          messageId: typedIntoBackground.id,
          payload: {},
        },
      });
      const again = { ...target, asked: 12 };
      await expect(save(background.id, again)).rejects.toThrow();
      await prisma.sessionEntry.create({
        data: {
          sessionId: session.id,
          id: crypto.randomUUID(),
          seq: 2,
          timestamp: BigInt(Date.now()),
          type: "claude",
          body: {
            type: "attachment",
            attachment: { type: "queued_command", source_uuid: backgroundInput.id },
          },
        },
      });
      await save(background.id, again);
      expect(await roleRequestProgress(prisma, paidScope(uncapped))).toMatchObject({
        target: 12,
        searchBudget: { approvedTotalUsd: null },
      });
      const freeText = await roleRunFixture("Find 50 engineers. " + quote);
      await createThreadMessage(prisma, {
        threadId: freeText.thread.id,
        botId,
        runId: freeText.run.id,
        role: "bot",
        blocks: [{ kind: "text", text: "Open a new role for this request?" }],
      });
      const plain = await createThreadMessage(prisma, {
        threadId: freeText.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Yes, open the role as discussed." }],
      });
      const typed = await open("Payments from chat", freeText, plain, true);
      await save(typed.runId, input);
      expect(await roleRequestProgress(prisma, { ...actor, ...typed })).toMatchObject({
        target: 50,
        searchBudget: { approvedTotalUsd: 0.025 },
      });
      const changed = await roleRunFixture("Find 50 engineers. " + quote);
      const correction = await createThreadMessage(prisma, {
        threadId: changed.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Open it, but the budget is now USD 0." }],
      });
      const revised = await open("Updated terms", changed, correction);
      await expect(save(revised.runId, input)).rejects.toThrow();
      expect(await requests(revised.roleId)).toBe(0);
      await save(revised.runId, {
        ...input,
        initialBudget: {
          currency: "USD",
          authorizationQuote: "the budget is now USD 0",
          amountExpression: "USD 0",
          totalUsd: 0,
        },
      });
      expect(await roleRequestProgress(prisma, { ...actor, ...revised })).toMatchObject({
        searchBudget: { approvedTotalUsd: 0 },
      });
      const other = await open("Other role");
      await expect(save(other.runId, input)).rejects.toThrow(/already been applied/);
      expect(await requests(other.roleId)).toBe(0);
      await createThreadMessage(prisma, {
        threadId: main.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Stop the search." }],
      });
      await expect(save(role.runId, input)).rejects.toThrow(/newer message/);
    } finally {
      await prisma.member.delete({ where: { id: membership.id } });
    }
  });

  it("reserves the remaining account balance once across discovery and a named recheck, including uncertain dispatch", async () => {
    const roles = await Promise.all([roleRunFixture(), roleRunFixture()]);
    const candidateKey = "linkedin:/in/budget-person";
    for (const f of roles) {
      await prisma.recruitingSearchRequest.create({
        data: {
          roleId: f.role.role.id,
          sourceMessageId: f.message.id,
          sourceSeq: f.message.seq,
          target: 10,
          afterRound: 0,
        },
      });
      await prisma.recruitingCandidate.create({ data: { roleId: f.role.role.id, candidateKey } });
    }
    const spend = await recruiting.accountSpend(prisma, userId);
    expect(spend).toBeTruthy();
    const seed = await prisma.usageRecord.create({
      data: {
        userId,
        spaceId,
        provider: "test",
        model: "prior-cost",
        unit: "credits",
        costUsd: spend!.capUsd - spend!.spentUsd - 7.25,
      },
    });
    const server = {
      id: "budget-exa",
      revision: 1,
      slug: "people-search",
      transport: "streamable_http" as const,
      endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    };
    async function create(index: number, targeted: boolean, name: string, effort = "auto") {
      const runId = roles[index]!.run.id;
      const key = `budget-${name}-${suffix}`;
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          idempotencyKey: key,
          kind: "mcp",
          request: {},
          status: "executing",
        },
      });
      let binding!: Omit<ExaRunBinding, "runId">;
      const args = await prepareAgentRun(
        prisma,
        { spaceId, userId, runId },
        server,
        "agent_run",
        {
          query: "Search",
          effort,
          ...(targeted ? { recheckCandidateKeys: [candidateKey] } : {}),
        },
        {
          creationKey: key,
          dispatch: { createdAt: new Date().toISOString(), token: key },
          bind(value) {
            binding = value;
          },
        },
      );
      return { index, key, binding, args };
    }
    const providerId = `agent_run_budget_${suffix}`;
    try {
      const attempts = await Promise.allSettled([
        create(0, false, "discovery"),
        create(1, true, "recheck"),
      ]);
      const successful = attempts.filter((result) => result.status === "fulfilled");
      expect(successful).toHaveLength(1);
      expect(attempts.find((result) => result.status === "rejected")?.reason.message).toMatch(
        /budget/i,
      );
      const winner = successful[0]!.value;
      expect(winner.args.budget).toEqual({ maxCostDollars: 7.25 });
      const other = 1 - winner.index;
      await prisma.externalEffect.update({
        where: { idempotencyKey: winner.key },
        data: { status: "uncertain" },
      });
      await expect(create(other, other === 1, "still-uncertain", "low")).rejects.toBeInstanceOf(recruiting.RecruitingDiscoveryDeferred);
      const bound = { ...winner.binding, runId: providerId };
      await prisma.externalEffect.update({
        where: { idempotencyKey: winner.key },
        data: { status: "completed", result: { recruitingSearchBinding: bound } },
      });
      const cost = (status: string, total?: number) =>
        recordAgentRunCost(
          prisma,
          { userId, spaceId, botId, runId: roles[winner.index]!.run.id },
          server,
          "agent_run",
          {
            recruitingSearchBinding: bound,
            structuredContent: {
              id: providerId,
              status,
              ...(total === undefined ? {} : { costDollars: { total } }),
            },
          },
        );
      await cost("cancelled");
      await expect(create(other, other === 1, "no-final-fee", "low")).rejects.toThrow(/budget/i);
      await Promise.all([cost("cancelled", 6.65), cost("cancelled", 6.65)]);
      await expect(create(other, other === 1, "too-expensive")).rejects.toThrow(/budget/i);
      const affordable = await create(other, other === 1, "affordable", "low");
      const held = async (key: string) =>
        (
          await prisma.$queryRaw<{ amount: number | null }[]>`
        SELECT "recruitingReservedUsd" AS amount FROM external_effects WHERE "idempotencyKey"=${key}`
        )[0]!.amount;
      expect(await held(affordable.key)).toBe(0.025);
      await recruiting.releaseRefusedRecruitingSearch(
        prisma,
        affordable.binding,
        "another-attempt",
      );
      expect(await held(affordable.key)).toBe(0.025);
      await recruiting.releaseRefusedRecruitingSearch(prisma, affordable.binding, affordable.key);
      expect(await held(affordable.key)).toBeNull();
      const free = await create(other, other === 1, "confirmed-zero", "high");
      await recordAgentRunCost(
        prisma,
        { userId, spaceId, botId, runId: roles[other]!.run.id },
        server,
        "agent_run",
        {
          recruitingSearchBinding: { ...free.binding, runId: providerId + "zero" },
          structuredContent: {
            id: providerId + "zero",
            status: "failed",
            costDollars: { total: 0 },
          },
        },
      );
      expect(await held(free.key)).toBeNull();
      expect(
        await prisma.usageRecord.count({
          where: { userId, callId: `credits:people-search:${providerId}` },
        }),
      ).toBe(1);
    } finally {
      await prisma.usageRecord.deleteMany({
        where: { userId, OR: [{ id: seed.id }, { callId: `credits:people-search:${providerId}` }] },
      });
    }
  });

  it("admits one replacement calibration after a whole-round decision even when the qualified target was filled", async () => {
    const f = await roleRunFixture();
    const roleId = f.role.role.id;
    const scope = { spaceId, userId, roleId };
    await prisma.recruitingSearchRequest.create({
      data: {
        roleId,
        sourceMessageId: f.message.id,
        sourceSeq: f.message.seq,
        target: 1,
        afterRound: 0,
      },
    });
    const publish = async (round: number, keys: string[]) => {
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "recruiting_research",
          status: "completed",
          idempotencyKey: `redo-round-${round}-${suffix}`,
          request: { operation: "calibration_round", candidateKeys: keys },
        },
      });
      await prisma.recruitingCandidate.createMany({
        data: keys.map((candidateKey) => ({ roleId, candidateKey })),
      });
      return prisma.recruitingCalibrationRound.create({
        data: { roleId, round, candidateKeys: keys, effectId: effect.id, ownerBotId: botId },
      });
    };
    const historicKey = `linkedin:/in/legacy-short-${suffix}`;
    await publish(1, [historicKey]);
    // An incomplete, unapproved historical sample cannot deadlock current calibration.
    expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({ remaining: 1 });
    const finding = { id: "experience", status: "confirmed", evidence: "Eight years in the role" };
    const profileUrl = "https://www.linkedin.com" + historicKey.slice("linkedin:".length);
    const binding = {
      roleId,
      requirementsRevision: 1,
      creationKey: `native-proof-${suffix}`,
      runId: "agent_run_proof",
      createdAt: new Date().toISOString(),
      requestId: f.message.id,
      hardCriteria: [{ id: finding.id, statement: "At least seven years" }],
      candidateKeys: [],
    };
    const proof = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "mcp",
        status: "completed",
        idempotencyKey: binding.creationKey,
        request: boundDirectApprovalRequest(
          await exaRoute(userId),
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
                    people: [
                      { name: "Example", linkedin_url: profileUrl, hard_criteria: [finding] },
                    ],
                  },
                  grounding: [{ field: "structured.people[0]", citations: [{ url: profileUrl }] }],
                },
              }),
            },
          ],
        },
      },
    });
    await recruiting.saveExaAssessment(prisma, roleId, historicKey, 1, {
      creationKey: binding.creationKey,
      runId: "agent_run_proof",
      sourceEffectId: proof.id,
      createdAt: new Date().toISOString(),
      requestId: f.message.id,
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
    // The original one-person request is full; a search the agent starts still runs.
    await expect(recruiting.roleDiscoveryGate(prisma, scope)).resolves.toMatchObject({ remaining: 0 });
    const keys = Array.from({ length: 10 }, (_, i) => `linkedin:/in/recalibrate-${suffix}-${i}`);
    const full = await publish(2, keys);
    const quote = "The calibration profile is off. Please redo the entire sample.";
    const human = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "user",
      blocks: [{ kind: "text", text: quote }],
    });
    await prisma.run.update({ where: { id: f.run.id }, data: { sourceMessageId: human.id } });
    await recruiting.recordRecruitingVerdict(prisma, actor, {
      roleId,
      candidateKeys: [keys[1]!],
      fit: "not_fit",
      messageId: human.id,
    });
    const state = async () =>
      (await recruiting.roleRequestFacts(prisma, actor, [roleId])).get(roleId)!;
    expect(await state()).toMatchObject({
      awaitingCalibration: true,
      replacementCalibration: false,
      progress: { counted: 1, remaining: 0 },
    });
    const feedback = {
      target: "round" as const,
      operation: "reject" as const,
      round: 2,
      roleId,
      expectedRoleRevision: 1,
      sourceRefs: [],
      summary: quote,
      intent: { basis: "direct" as const, quote },
    };
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "recruiting_feedback",
        status: "executing",
        idempotencyKey: `replace-${suffix}`,
        request: feedback,
      },
    });
    const redo = () =>
      executeRecruitingFeedback(
        { prisma },
        { actor, runId: f.run.id, sourceMessageId: human.id },
        feedback,
        {
          spaceId,
          userId,
          botId,
          runId: f.run.id,
          operationId: f.run.id,
          traceId: f.run.id,
          signal: new AbortController().signal,
        },
        { mutation: { threadId: f.thread.id, effectId: effect.id, effectRequest: feedback } },
      );
    await redo();
    await redo();
    expect(await state()).toMatchObject({
      awaitingCalibration: false,
      replacementCalibration: true,
      calibrated: false,
      progress: { counted: 1, remaining: 0 },
    });
    const cached = Array.from({ length: 7 }, (_, i) => ({
      roleId,
      candidateKey: `cached-replacement-${i}`,
    }));
    await prisma.recruitingCandidate.createMany({ data: cached });
    await prisma.recruitingAssessment.createMany({
      data: cached.map((person) => ({
        ...person,
        requirementsRevision: 1,
        summary: "",
        exaEvidence: {
          runId: "agent_run_cached",
          sourceEffectId: "cached",
          sourceUrls: ["https://example.test/person"],
          hardCriteria: [],
        },
      })),
    });
    expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
      requestId: f.message.id,
      counted: 1,
      remaining: 0,
      maxPeople: 3,
    });
    expect(
      await prisma.sessionInput.count({
        where: {
          payload: {
            path: ["wakeKey"],
            equals: `recruiting-request:${roleId}:${f.message.id}:replace:${full.effectId}`,
          },
        },
      }),
    ).toBe(1);
    expect(
      await prisma.recruitingCandidate.count({
        where: { roleId, verdict: { not: PrismaSql.DbNull } },
      }),
    ).toBe(1);
    // A later explicit approval supersedes rejection, including on replay.
    const approve = () => recruiting.approveRecruitingCalibrationRound(prisma, actor, {
      threadId: f.thread.id, round: 2,
    });
    const approval = await approve();
    expect(approval).toMatchObject({ round: 2, approvedAt: expect.any(String) });
    expect(await approve()).toEqual(approval);
    expect(await state()).toMatchObject({ calibrated: true, replacementCalibration: false });
  });

  it("replays a historical person-row citation only for the bound candidate, role, revision and native run", async () => {
    const f = await roleRunFixture();
    const other = await roleRunFixture();
    const roleId = f.role.role.id;
    const req = { id: "experience", statement: "At least seven years" };
    await prisma.user.create({
      data: { id: foreignUserId, name: "Other", email: `${foreignUserId}@example.test` },
    });
    const foreignBot = await prisma.bot.create({
      data: { spaceId, userId: foreignUserId, name: "Other", color: "blue" },
    });
    const foreign = await roleRunFixture(undefined, undefined, {
      actor: { ...actor, userId: foreignUserId },
      botId: foreignBot.id,
    });
    const [ownRoute, foreignRoute] = await Promise.all([exaRoute(userId), exaRoute(foreignUserId)]);
    const keys = [
      "correct",
      "foreign-role",
      "old-revision",
      "other-run",
      "other-person",
      "missing-receipt",
      "incomplete-binding",
      "foreign-owner",
      "non-exa-receipt",
    ].map((k) => `linkedin:/in/${k}`);
    await prisma.recruitingCandidate.createMany({
      data: keys.map((candidateKey) => ({ roleId, candidateKey })),
    });
    await prisma.recruitingSearchRequest.create({
      data: {
        roleId,
        sourceMessageId: f.message.id,
        sourceSeq: f.message.seq,
        target: keys.length,
        afterRound: 0,
      },
    });
    const make = async (key: string, index: number) => {
      const runId = "agent_run_history_" + index;
      const creationKey = `archived-${suffix}-${index}`;
      const linkedin =
        "https://www.linkedin.com" + (index === 4 ? "/in/other" : key.slice("linkedin:".length));
      const binding = {
        roleId: index === 1 ? other.role.role.id : roleId,
        requirementsRevision: index === 2 ? 2 : 1,
        runId,
        creationKey,
        requestId: f.message.id,
        createdAt: new Date().toISOString(),
        candidateKeys: [],
        hardCriteria: [req],
      };
      const body = {
        id: runId,
        status: "completed",
        output: {
          structured: {
            people: [
              {
                name: "Person",
                linkedin_url: linkedin,
                hard_criteria: [
                  { id: req.id, status: "confirmed", evidence: "Eight years of experience.", source_urls: [linkedin] },
                ],
              },
            ],
          },
          grounding: [{ field: index ? "structured.people[0]" : "structured.people[0].hard_criteria", citations: [{ url: linkedin }] }],
        },
      };
      const effect = await prisma.externalEffect.create({
        data: {
          runId: index === 7 ? foreign.run.id : f.run.id,
          spaceId,
          kind: "mcp",
          status: "completed",
          idempotencyKey: creationKey,
          request:
            index === 8
              ? {}
              : (boundDirectApprovalRequest(
                  index === 7 ? foreignRoute : ownRoute,
                  { runId },
                  "__rakazoCatalogTool",
                ) as Prisma.InputJsonValue),
          result: {
            recruitingSearchBinding: index === 6 ? { runId } : binding,
            content: [{ type: "text", text: JSON.stringify(body) }],
          },
        },
      });
      await recruiting.saveExaAssessment(prisma, roleId, key, 1, {
        runId: index === 3 ? "agent_run_other" : runId,
        sourceEffectId: index === 5 ? "missing-native-receipt" : effect.id,
        creationKey,
        createdAt: binding.createdAt,
        requestId: f.message.id,
        sourceUrls: [linkedin],
        hardCriteria: [
          {
            ...req,
            status: index ? "confirmed" : "insufficient",
            evidence: "Eight years of experience.",
            sourceUrls: index ? [linkedin] : [],
            ...(index ? {} : { sources: [], providerStatus: "confirmed", verificationIssue: "unattributed_source" }),
          },
        ],
      });
      return effect.id;
    };
    const effects = await Promise.all(keys.map(make));
    // Persist the search rows as well as the assessments. A LinkedIn key without a
    // search occurrence is a saved contact and cannot exercise the candidate counts.
    const artifact = await prisma.artifact.create({
      data: {
        userId, spaceId, groupId: f.thread.groupId, name: "history.json",
        mimeType: "application/json", hash: "a".repeat(64), size: 2, storageKey: `history/${suffix}`,
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: effects[0]!, roleId, roleRevisionId: f.role.revision.id,
        artifactId: artifact.id, artifactHash: artifact.hash, observedAt: new Date(), rowCount: keys.length,
      },
    });
    await prisma.recruitingCandidateOccurrence.createMany({
      data: keys.map((candidateKey, rowIndex) => ({
        pageId: effects[0]!, roleId, rowIndex, candidateKey, issues: [],
      })),
    });
    await prisma.recruitingCalibrationRound.create({
      data: { roleId, round: 1, candidateKeys: keys, effectId: effects[0]!, ownerBotId: botId },
    });
    expect(await roleRequestProgress(prisma, { roleId, spaceId, userId })).toMatchObject({
      counted: 1,
      remaining: keys.length - 1,
    });
    const page = await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 10 });
    expect(
      page.items.filter((p) => p.qualification?.state === "verified").map((p) => p.candidateKey),
    ).toEqual([keys[0]]);
    expect(
      page.items
        .filter((p) => p.qualification?.state === "pending")
        .map((p) => p.candidateKey)
        .sort(),
    ).toEqual(keys.slice(1).sort());
    // The one people query agrees with the page's own rows and the request (plan 2026-12-10).
    // A row no search returned, like a stage test contact, is a contact (round X 12-10).
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey: `stage-contact-${suffix}`, contactName: "Test", contactEmail: "test@example.test" },
    });
    // Round AU change-mid: the role called the stage test contacts "contacts you saved earlier".
    await prisma.recruitingSavedProfile.create({
      data: {
        spaceId,
        ownerUserId: userId,
        personKey: `stage-contact-${suffix}`,
        provider: "synthetic_stage_fixture",
        sourceEffectId: "fixture",
        profile: {},
        fetchedAt: new Date(),
      },
    });
    const people = await recruiting.readRolePeople(prisma, actor, roleId);
    // Every surface's number is the one people query's (data-access standard D5): the Results
    // list, the request progress Kruit, the roster and the live table read. A surface that shows
    // a count of this role's people joins this list.
    const counts = recruiting.countRolePeople(people);
    expect({
      resultsTotal: (await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 1 }))
        .total,
      requestCounted: verifiedRequestCount(
        await roleRequestProgress(prisma, { roleId, spaceId, userId }),
      ),
    }).toEqual({ resultsTotal: counts.total, requestCounted: counts.countedForRequest });
    expect(recruiting.countRolePeople(people)).toMatchObject({
      total: keys.length + 1,
      candidates: keys.length,
      contacts: 1,
      stageTestContacts: ["Test"],
      qualifying: 1,
      notCounting: keys.length - 1,
      shownInChat: keys.length,
      countedForRequest: 1,
    });
    expect(recruiting.selectRolePeople(people, { state: "verified" })).toEqual([keys[0]]);
    const assessment = await recruiting.readRecruitingAssessments(prisma, roleId, [keys[0]!]);
    expect(assessment.get(keys[0]!)?.criteria).toMatchObject([
      { status: "confirmed", sources: [{ scope: "person" }] },
    ]);
    const raw = await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey: keys[0] },
    });
    expect(raw.exaEvidence).toMatchObject({
      hardCriteria: [{ status: "insufficient", sourceUrls: [] }],
    });
    const foreignReceipt = await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey: keys[7] },
    });
    const mixed = await recruiting.historicalExaEvidence(prisma, [
      raw,
      foreignReceipt,
      { ...raw, roleId: foreign.role.role.id, exaEvidence: structuredClone(raw.exaEvidence) },
    ]);
    expect(mixed.get(foreignReceipt.exaEvidence)).toBeNull();
  });

  it.each([true, false])(
    "stops only the selected background search and reports the actual external receipt (confirmed %s)",
    async (confirmed) => {
      const { cancelThreadBackgroundTask, stopThreadRuns } = await import("../../adapters/src/thread-stop.js");
      const selected = await roleRunFixture("在上海找工程师");
      const other = await roleRunFixture();
      const ids: string[] = [];
      const native = await exaRoute(userId);
      for (const f of [selected, other]) {
        const roleId = f.role.role.id;
        const creationKey = "stop-create-" + roleId;
        const runId = "agent_run_" + roleId;
        ids.push(runId);
        await prisma.recruitingSearchRequest.create({
          data: {
            roleId,
            sourceMessageId: f.message.id,
            sourceSeq: f.message.seq,
            target: 10,
            afterRound: 0,
            activeSearchKey: creationKey,
          },
        });
        await prisma.externalEffect.create({
          data: {
            spaceId,
            runId: f.run.id,
            kind: "mcp",
            status: "completed",
            idempotencyKey: creationKey,
            request: boundDirectApprovalRequest(
              native,
              { query: "Shanghai engineers" },
              "__rakazoCatalogTool",
            ) as Prisma.InputJsonValue,
            recruitingExaSource: true,
            result: {
              recruitingSearchBinding: {
                roleId,
                requestId: f.message.id,
                creationKey,
                runId,
                createdAt: new Date().toISOString(),
                requirementsRevision: 1,
                candidateKeys: [],
                hardCriteria: [],
                maxPeople: 10,
              },
            },
          },
        });
        await prisma.run.update({
          where: { id: f.run.id },
          data: { status: "completed", completedAt: new Date() },
        });
      }
      // A second discovery has a native receipt before its countdown is installed.
      const parallelId = ids[0] + "_parallel";
      const parallelKey = "parallel-" + selected.role.role.id;
      const lead = await prisma.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: "stop-create-" + selected.role.role.id },
      });
      const { recruitingSearchBinding } = lead.result as { recruitingSearchBinding: Prisma.JsonObject };
      await prisma.externalEffect.create({
        data: {
          spaceId, runId: selected.run.id, kind: "mcp", status: "completed",
          idempotencyKey: parallelKey, request: lead.request as Prisma.InputJsonValue,
          result: { recruitingSearchBinding: { ...recruitingSearchBinding, creationKey: parallelKey, runId: parallelId } },
        },
      });
      // Stopping one countdown must leave both live discoveries available for bulk stop.
      for (const stale of ["recheck", "collected"]) {
        const staleId = ids[0] + "_" + stale;
        const staleKey = stale + "-" + selected.role.role.id;
        await prisma.externalEffect.create({
          data: {
            spaceId, runId: selected.run.id, kind: "mcp", status: "completed",
            idempotencyKey: staleKey, request: lead.request as Prisma.InputJsonValue,
            result: {
              recruitingSearchBinding: {
                ...recruitingSearchBinding, creationKey: staleKey, runId: staleId,
                candidateKeys: stale === "recheck" ? ["linkedin:/in/saved"] : [],
              },
              ...(stale === "collected" ? { recruitingCollectionEffectId: "already-saved" } : {}),
            },
          },
        });
        const countdown = await prisma.externalEffect.create({
          data: {
            spaceId, runId: selected.run.id, kind: "work_estimate", status: "running",
            idempotencyKey: "work_estimate:" + staleId, request: {},
          },
        });
        expect(await cancelThreadBackgroundTask(prisma, actor, paidScope(selected), {
          kind: "agent_run", id: countdown.id,
        })).toEqual({ runIds: [], searchId: staleId });
        expect(await roleRequestProgress(prisma, paidScope(selected))).toMatchObject({ stopped: false });
        expect(await recruiting.uncollectedRecruitingSearches(prisma, 1, parallelKey))
          .toEqual([{ threadId: selected.thread.id, botId, agentRunId: parallelId }]);
      }
      const list = (f: typeof selected) => conversationWork(prisma, f.thread.id);
      expect(await list(selected)).toMatchObject({
        roleSearchActive: true,
        recruitingRoleId: selected.role.role.id,
        turns: [],
        background: [],
      });
      await prisma.recruitingCandidate.create({
        data: { roleId: selected.role.role.id, candidateKey: "already-saved", shortlisted: true },
      });
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: selected.run.id,
          kind: "work_estimate",
          status: "running",
          request: {},
          idempotencyKey: "work_estimate:" + (confirmed ? ids[0] : parallelId),
        },
      });
      const fetch = vi.fn(async (url: string) =>
        confirmed
          ? Response.json({ id: String(url).includes(parallelId) ? parallelId : ids[0], status: "cancelled", costDollars: { total: 0.025 } })
          : new Response(null, { status: 503 }),
      );
      vi.stubEnv("EXA_API_KEY", "isolated-test");
      vi.stubGlobal("fetch", fetch);
      try {
        await stopThreadRuns(
          {
            prisma,
            events: { notify: vi.fn(async () => {}), wakeSessions: vi.fn(async () => {}) } as never,
            sandbox: {} as never,
          },
          actor,
          { threadId: selected.thread.id },
          undefined,
          "turn",
          true,
          "zh-CN",
        );
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
      expect(fetch).toHaveBeenCalledWith(
        "https://api.exa.ai/agent/runs/" + ids[0] + "/cancel",
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetch).toHaveBeenCalledWith(
        "https://api.exa.ai/agent/runs/" + parallelId + "/cancel",
        expect.objectContaining({ method: "POST" }),
      );
      expect(fetch).toHaveBeenCalledTimes(confirmed ? 4 : 2);
      if (confirmed) {
        const parallel = await prisma.externalEffect.findUniqueOrThrow({ where: { idempotencyKey: parallelKey } });
        expect(parallel.result).toHaveProperty("recruitingCollectionEffectId");
      }
      const matches = { roleId: selected.role.role.id, sourceMessageId: selected.message.id };
      const savedRequest = await prisma.recruitingSearchRequest.findUniqueOrThrow({
        where: { roleId_sourceMessageId: matches },
      });
      expect(savedRequest.activeSearchKey).toBe(confirmed ? null : "stop-create-" + matches.roleId);
      expect(savedRequest.stoppedAt).toBeInstanceOf(Date);
      if (confirmed) {
        const source = await createThreadMessage(prisma, {
          threadId: selected.thread.id,
          role: "user",
          blocks: [{ kind: "text", text: "只要做过支付系统的，继续找10个" }],
        });
        const scope = paidScope(selected);
        await prisma.$transaction((tx) =>
          recruiting.setRoleSearchTarget(tx, scope, source, { resume: true }),
        );
        expect(await recruiting.roleDiscoveryGate(prisma, scope)).toMatchObject({
          requestId: selected.message.id,
          remaining: 10,
        });
        const charge = await prisma.usageRecord.findFirst({
          where: { runId: selected.run.id, model: "agent_run", usageSource: "provider_receipt" },
        });
        expect(Number(charge?.costUsd)).toBe(0.025);
      }
      expect((await list(selected)).roleSearchActive).toBeFalsy();
      expect((await list(selected)).background).toEqual([]);
      expect((await list(other)).roleSearchActive).toBe(true);
      expect(
        await prisma.recruitingCandidate.findMany({ where: { roleId: selected.role.role.id } }),
      ).toEqual([expect.objectContaining({ candidateKey: "already-saved", shortlisted: true })]);
      const system = await prisma.message.findMany({
        where: { threadId: selected.thread.id, role: "system" },
      });
      expect(system).toHaveLength(1);
      const text = JSON.stringify(system[0]!.blocks);
      expect(text).toContain("停止时本岗位保留了 1 位人选");
      expect(system[0]!.blocks).toEqual([expect.objectContaining({ savedPeopleAtStop: 1 })]);
      await prisma.recruitingCandidate.create({ data: { roleId: selected.role.role.id, candidateKey: "saved-later" } });
      const [afterStop] = await readRoleActivity(prisma, actor, { threadId: selected.thread.id });
      expect(afterStop?.previousSearchStop?.savedPeople).toBe(1);
      expect(text).toContain(confirmed ? "外部搜索已确认取消" : "外部搜索尚未确认结束");
      if (!confirmed) {
        expect(text).not.toContain("后台没有别的在进行");
        const source = await createThreadMessage(prisma, {
          threadId: selected.thread.id, role: "user", blocks: [{ kind: "text", text: "Continue" }],
        });
        await prisma.$transaction((tx) =>
          recruiting.setRoleSearchTarget(tx, paidScope(selected), source, { resume: true }),
        );
        expect(await recruiting.uncollectedRecruitingSearches(prisma, 1, parallelKey))
          .toEqual([{ threadId: selected.thread.id, botId, agentRunId: parallelId }]);
      }
      expect(
        await prisma.message.count({ where: { threadId: other.thread.id, role: "system" } }),
      ).toBe(0);
    },
  );

  it("carries next-round feedback once from a native chat receipt into the actual Exa POST, including retries", async () => {
    const words = "For this next batch, prioritize payments infrastructure.";
    const updated = "Prefer settlement over card processing for this batch.";
    const personal = "I talked to this candidate last year.";
    const f = await roleRunFixture(words + " " + personal);
    const scope = paidScope(f);
    await prisma.$transaction((tx) => recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 10 }));
    const route = await exaRoute(userId);
    const server = await prisma.mcpServer.findUniqueOrThrow({where:{id:route.resourceId}});
    const effects = createEffectLedger(prisma);
    const tool = feedbackTool({ prisma, events: {} as never });
    const save = async (quote: string, summary: string, candidateKey?: string) => {
      const target = candidateKey ? { target:"candidate", operation:"review", candidateKeys:[candidateKey] } : {target:"round",operation:"scope"};
      const result = await tool.run({ ...target, roleId:scope.roleId, expectedRoleRevision:1,
        summary, intent:{basis:"direct",quote}, sourceRefs:[] }, {
        scope, operationId:f.run.id, invocationId:crypto.randomUUID(), signal:new AbortController().signal,
        services:{effects, confirmation:createSendConfirmation({prisma,effects})},
        memo:{getMemo:async()=>undefined,setMemo:async()=>{}}, progress:()=>{},
      });
      expect(result).toMatchObject({status:"recorded"});
    };
    await prisma.recruitingCandidate.create({data:{roleId:scope.roleId,candidateKey:"linkedin:/in/round-feedback-person"}});
    await save(personal, personal, "linkedin:/in/round-feedback-person");
    await save(words, "Search payments infrastructure");
    await save(words, "Search payments infrastructure");
    // A non-verbatim reading can be recorded. Only a quote in the original human
    // message enters queued search directions and the provider request.
    const invented = "An invented recruiter quote";
    await save(invented, "Not from this person");
    expect((await recruiting.pendingRoundDirections(prisma, scope)).map((item) => item.quote)).toEqual([words]);
    const wake = await prisma.$transaction(tx=>recruiting.continueRoleDiscovery(tx, scope, "feedback-integration",f.message.id,true));
    expect(wake).toBeTruthy();
    expect(await prisma.sessionInput.findFirst({where:{sessionId:wake!,payload:{path:["text"],string_contains:words}}})).toBeTruthy();
    const submit = async () => {
      const key = crypto.randomUUID();
      const args = {query:"Qualified engineers", effort:"low"};
      const effect = await prisma.externalEffect.create({ data: {spaceId,runId:f.run.id,kind:"mcp",
        status:"executing",idempotencyKey:key,request:boundDirectApprovalRequest(route,args,"__rakazoCatalogTool") as Prisma.InputJsonValue} });
      let bound!: Omit<ExaRunBinding,"runId">;
      const prepared = await prepareAgentRun(prisma,{spaceId,userId,runId:f.run.id},server,"agent_run",args,{
        creationKey:key,dispatch:{createdAt:new Date().toISOString(),token:key},bind:(value)=>{bound=value;},
      });
      const id = "agent_run_"+crypto.randomUUID();
      let wire: Record<string,unknown> = {};
      const transport = vi.fn<typeof fetch>(async (_url,options)=>{
        wire=JSON.parse(String(options?.body)); return Response.json({id,status:"running"});
      });
      const envelope = await callPeopleSearchRun(prepared,{fetch:transport,apiKey:"isolated-test"});
      expect(transport).toHaveBeenCalledTimes(1);
      const binding={...bound,runId:id};
      await prisma.externalEffect.update({where:{id:effect.id},data:{status:"completed",
        result:{...envelope,recruitingSearchBinding:binding} as Prisma.InputJsonValue}});
      return {wire,binding};
    };
    const first=await submit();
    expect(first.binding.roundDirections?.map(x=>x.quote)).toEqual([words]);
    expect(first.wire.query).toContain(words);
    expect(first.wire.query).not.toContain(personal);
    expect(first.wire.query).not.toContain(invented);
    const { settleRecruitingSearchReceipt } = recruiting;
    await expect(prisma.$transaction(tx =>
      settleRecruitingSearchReceipt(tx, { ...scope, userId: foreignUserId }, first.binding, "foreign", false),
    )).rejects.toBeInstanceOf(IsolationError);
    await expect(prisma.$transaction(async tx => {
      await settleRecruitingSearchReceipt(tx, scope, first.binding, "rolled-back", true);
      throw new Error("delivery rolled back");
    })).rejects.toThrow("delivery rolled back");
    await settleRecruitingSearchReceipt(prisma, scope, first.binding, "failed-observation", false);
    const receipt = await prisma.externalEffect.findUniqueOrThrow({
      where: { idempotencyKey: first.binding.creationKey },
    });
    expect(receipt.result).toMatchObject({ recruitingCollectionEffectId: "failed-observation" });
    const correction=await createThreadMessage(prisma,{threadId:f.thread.id,role:"user",blocks:[{kind:"text",text:updated}]});
    await prisma.run.update({where:{id:f.run.id},data:{sourceMessageId:correction.id}});
    await save(updated,"Prioritize settlement");
    const retried=await submit();
    expect(retried.binding.roundDirections?.map(x=>x.quote)).toEqual([words,updated]);
    expect(retried.wire.query).toContain(updated);
    await prisma.$transaction(tx=>settleRecruitingSearchReceipt(tx,scope,retried.binding,"complete-observation",true));
    const following=await submit();
    expect(following.wire.query).not.toContain(words);
    expect(following.wire.query).not.toContain(updated);
    expect(following.binding.hardCriteria).toEqual(first.binding.hardCriteria);
  });

  it("stops across the countdown and provider-read windows, then resumes only the original native run until collection", async () => {
    const f = await roleRunFixture();
    const scope = { roleId: f.role.role.id, spaceId, userId, threadId: f.thread.id };
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 10 }),
    );
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Stop and resume",
        slug: `resume-${suffix}`,
        transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const route = {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: "agent_run",
    };
    const native = (key: string, args: Record<string, unknown>) =>
      prisma.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "mcp",
          status: "executing",
          idempotencyKey: key,
          request: boundDirectApprovalRequest(
            route,
            args,
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
        },
      });
    const providerId = `agent_run_resume_${suffix}`;
    const creationKey = `resume-create-${suffix}`;
    const payload = { threadId: f.thread.id, botId, agentRunId: providerId };
    const args = { query: "Qualified software engineers" };
    const creation = await native(creationKey, args);
    const context = { spaceId, userId, runId: f.run.id };
    let binding!: Omit<ExaRunBinding, "runId">;
    const prepare = (key: string, input: Record<string, unknown>) =>
      prepareAgentRun(prisma, context, server, "agent_run", input, {
        creationKey: key,
        dispatch: { createdAt: new Date().toISOString(), token: key },
        bind: (value) => {
          binding = value;
        },
      });
    const storeReceipt = (id: string, receipt: unknown) =>
      prisma.externalEffect.update({
        where: { id },
        data: { status: "completed", result: receipt as Prisma.InputJsonValue },
      });
    let status = "running";
    let stopDuringRead = false;
    const stop = () =>
      prisma.$transaction(async (tx) => {
        await tx.thread.update({
          where: { id: f.thread.id },
          data: { nextEventSeq: { increment: 0 } },
        });
        return recruiting.endThreadWorkInTransaction(tx, scope);
      });
    const transport = vi.fn<typeof fetch>(async () => {
      if (stopDuringRead) {
        stopDuringRead = false;
        await stop();
      }
      return Response.json({ id: providerId, status });
    });
    const request = (input: Record<string, unknown>) =>
      callPeopleSearchRun(input, { fetch: transport, apiKey: "isolated-test" });
    const created = {
      ...(await request(await prepare(creationKey, args))),
      recruitingSearchBinding: { ...binding, runId: providerId },
    };
    await storeReceipt(creation.id, created);
    const resume = async () => {
      const source = await createThreadMessage(prisma, {
        threadId: f.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Resume this search" }],
      });
      await prisma.$transaction((tx) =>
        recruiting.setRoleSearchTarget(tx, scope, source, { resume: true }),
      );
    };
    const waiting = () => recruiting.uncollectedRecruitingSearches(prisma, 1, creationKey);
    const jobs = { enqueue: vi.fn(async () => {}) };
    const events = { wakeSessions: vi.fn(async () => {}) };
    const wait = () =>
      waitForRecruitingAgentRun(
        { prisma, jobs, events, readRun: (runId) => request({ runId }) },
        payload,
      );
    const gate = () => recruiting.roleDiscoveryGate(prisma, scope);
    const effects = createEffectLedger(prisma);
    const call = {
      scope: { ...scope, botId, sessionId: suffix, hideVendors: true },
      operationId: f.run.id,
      invocationId: suffix,
      signal: new AbortController().signal,
      services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
      memo: { getMemo: async () => undefined, setMemo: async () => {} },
      progress: () => {},
    };
    const returned = peopleSearchReturned({
      prisma,
      events: {
        notify: async () => {},
        append: async () => {
          throw new Error("Unexpected extra event");
        },
        pauseRunForInput: unexpectedPause,
        publishTransient: async () => {},
      },
    });
    // Stop between native creation and its countdown. The cancellation is not acknowledged.
    const stopped = await stop();
    expect(stopped.searches).toEqual([providerId]);
    const cancel = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    expect(
      await cancelPeopleSearchRuns(stopped.searches, { apiKey: "isolated-test", fetch: cancel }),
    ).toMatchObject({ ended: [], failed: [{ id: providerId }] });
    expect(cancel).toHaveBeenCalledExactlyOnceWith(
      `https://api.exa.ai/agent/runs/${providerId}/cancel`,
      expect.objectContaining({ method: "POST" }),
    );
    expect(await stop()).toEqual({ searches: [] });
    expect(await waiting()).toEqual([]);
    await wait();
    expect(transport).toHaveBeenCalledTimes(1);
    await expect(gate()).rejects.toThrow(/stopped/);
    await resume();
    expect(await waiting()).toEqual([payload]);
    await returned(call, { route }, PLATFORM_PEOPLE_SEARCH_ENDPOINT, creation.id, created);
    expect(await stop()).toEqual({ searches: [providerId] });
    await wait();
    expect(transport).toHaveBeenCalledTimes(1);
    await resume();
    await wait();
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    status = "cancelled";
    stopDuringRead = true;
    await wait();
    expect(events.wakeSessions).not.toHaveBeenCalled();
    await expect(gate()).rejects.toThrow(/stopped/);
    await resume();
    await wait();
    expect(events.wakeSessions).toHaveBeenCalledOnce();
    const read = await native(`resume-read-${suffix}`, { runId: providerId });
    const terminal = {
      ...(await request(await prepare(`resume-read-${suffix}`, { runId: providerId }))),
      recruitingSearchBinding: { ...binding, runId: providerId },
    };
    await storeReceipt(read.id, terminal);
    await returned(call, { route }, PLATFORM_PEOPLE_SEARCH_ENDPOINT, read.id, terminal);
    expect(await waiting()).toEqual([]);
    expect(await gate()).toMatchObject({ requestId: f.message.id, remaining: 10 });
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: creation.id } })).result,
    ).toMatchObject({ recruitingCollectionEffectId: read.id });
    const calls = transport.mock.calls.map(([url, options]) => [
      options?.method,
      new URL(String(url)).pathname,
    ]);
    expect(calls).toEqual([
      ["POST", "/agent/runs"],
      ...Array.from({ length: 4 }, () => ["GET", `/agent/runs/${providerId}`]),
    ]);
  });

  it.each([false, true])(
    "stores a worker-observed native terminal once (concurrent agent %s)",
    async (race) => {
      const suffix = crypto.randomUUID();
      const { collectRecruitingTerminalPeople } = await import(
        "../../adapters/src/recruiting/search/terminal-collection.js"
      );
      const f = await roleRunFixture("Use the attached historical roster to exclude previous candidates. Reference profiles are examples only.");
      const scope = paidScope(f);
      const route = await exaRoute(userId);
      const creationKey = "observed-" + suffix;
      const providerId = "agent_run_observed_" + suffix;
      await prisma.recruitingSearchRequest.create({
        data: {
          roleId: scope.roleId,
          sourceMessageId: f.message.id,
          sourceSeq: f.message.seq,
          target: race ? 2 : 1,
          afterRound: 0,
          activeSearchKey: race ? null : creationKey,
        },
      });
      let sourceExclusionEffectId: string | undefined;
      if (race) {
        const bytes = Buffer.from(
          "Profile,Note\nhttps://uk.linkedin.com/in/OBSERVED-reference/?trk=test,old\nhttps://linkedin.com/in/observed-reference,duplicate",
        );
        const { createHash } = await import("node:crypto");
        const artifact = await prisma.artifact.create({
          data: {
            userId,
            spaceId,
            groupId: f.thread.groupId,
            name: "independently named.csv",
            mimeType: "text/csv",
            hash: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
            storageKey: "synthetic/" + suffix,
          },
        });
        const effects = createEffectLedger(prisma);
        const tool = researchTool({
          prisma,
          artifacts: { get: async () => bytes } as never,
          events: {} as never,
        });
        const call = {
          scope,
          operationId: f.run.id,
          invocationId: "register-" + suffix,
          signal: new AbortController().signal,
          services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
          memo: { getMemo: async () => undefined, setMemo: async () => {} },
          progress: () => {},
        };
        const registration = await tool.run(
          {
            operation: "set_exclusion_sources",
            sourceMessageId: f.message.id,
            sources: [{ artifactId: artifact.id, linkedinColumn: "Profile" }],
          },
          call,
        );
        expect(registration).toMatchObject({
          excludedProfiles: 1,
          sources: [{ rows: 2, missingProfiles: 0 }],
        });
        expect(await prisma.recruitingCandidate.count({ where: { roleId: scope.roleId } })).toBe(0);
        const prepared = await prepareAgentRun(
          prisma,
          { spaceId, userId, runId: f.run.id },
          {
            id: route.resourceId,
            revision: route.resourceRevision,
            transport: "streamable_http",
            endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
          },
          "agent_run",
          { query: "Find new engineers", effort: "low" },
          {
            creationKey,
            bind: (b) => {
              sourceExclusionEffectId = b.sourceExclusionEffectId;
            },
          },
        );
        expect(prepared.input).toEqual({
          exclusion: [{ linkedin_url: "https://www.linkedin.com/in/observed-reference" }],
        });
        expect(sourceExclusionEffectId).toBeTruthy();
        // An in-flight run keeps the exact roster it sent, even after the recruiter clears it.
        const clear = await createThreadMessage(prisma, {
          threadId: f.thread.id,
          role: "user",
          blocks: [{ kind: "text", text: "Use no historical exclusions for future searches." }],
        });
        const cleared = await tool.run(
          {
            operation: "set_exclusion_sources",
            sourceMessageId: clear.id,
            sources: [],
          },
          { ...call, invocationId: "clear-" + suffix },
        );
        expect(cleared).toMatchObject({ excludedProfiles: 0 });
      }
      const binding = {
        roleId: scope.roleId,
        requestId: f.message.id,
        creationKey,
        runId: providerId,
        createdAt: new Date().toISOString(),
        requirementsRevision: 1,
        candidateKeys: [],
        ...(sourceExclusionEffectId ? {sourceExclusionEffectId} : {}),
        hardCriteria: [{ id: "experience", statement: "At least seven years" }],
      };
      const native = (
        key: string,
        runId: string,
        args: Record<string, unknown>,
        body: unknown,
        authority = binding,
      ) =>
        prisma.externalEffect.create({
          data: {
            runId,
            spaceId,
            kind: "mcp",
            status: "completed",
            idempotencyKey: key,
            request: (race && key === creationKey
              ? catalogApprovalRequest(
                  "mcp_execute_tool",
                  { arguments: args },
                  "__rakazoCatalogTool",
                  route,
                )
              : boundDirectApprovalRequest(
                  route,
                  args,
                  "__rakazoCatalogTool",
                )) as Prisma.InputJsonValue,
            result: {
              content: [{ type: "text", text: JSON.stringify(body) }],
              recruitingSearchBinding: authority,
            },
          },
        });
      const created = await native(
        creationKey,
        f.run.id,
        {
          query: "Software engineers",
          input: {
            exclusion: race ? [] : [
              { linkedin_url: "https://uk.linkedin.com/in/OBSERVED-reference/?trk=synthetic" },
              { name: "Synthetic Person" },
            ],
          },
        },
        { id: providerId, status: "running" },
      );
      const body = {
        id: providerId,
        status: "completed",
        output: {
          structured: {
            people: [
              {
                name: "Synthetic Person",
                linkedin_url: "https://www.linkedin.com/in/observed-reference",
                hard_criteria: [],
                match_tier: "Strong",
                match_score: 99,
              },
              {
                name: "Synthetic Person",
                linkedin_url: "https://www.linkedin.com/in/observed-test",
                match_score: 94,
                match_tier: "Strong",
                fit_reasons: "Provider finding",
                hard_criteria: [
                  {
                    id: "experience",
                    status: "confirmed",
                    evidence: "The profile describes eight years of work.",
                  },
                ],
              },
            ],
          },
          grounding: [
            {
              field: "structured.people[1]",
              citations: [{ url: "https://example.test/experience" }],
            },
          ],
        },
      };
      await prisma.run.update({
        where: { id: f.run.id },
        data: { status: "completed", completedAt: new Date() },
      });
      const read = await native("observed-read-" + suffix, f.run.id, { runId: providerId }, body);
      const ownFiles = new Set<string>();
      const put = vi.fn(async () => {
        const id = crypto.randomUUID();
        ownFiles.add(id);
        return { id };
      });
      const artifacts = {
        put,
        remove: async (id: string) => {
          ownFiles.delete(id);
        },
      } as never;
      const collect = (id: string) => collectRecruitingTerminalPeople({ prisma, artifacts }, id);
      await expect(collect(created.id)).rejects.toThrow();
      const wrong = await native(
        "observed-wrong-" + suffix,
        f.run.id,
        { runId: providerId },
        body,
        {
          ...binding,
          requestId: "another-request",
        },
      );
      await expect(collect(wrong.id)).rejects.toThrow();
      const other = await roleRunFixture();
      const cross = await native(
        "observed-cross-" + suffix,
        other.run.id,
        { runId: providerId },
        body,
      );
      await expect(collect(cross.id)).rejects.toThrow();
      await prisma.recruitingSearchRequest.update({
        where: { roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: f.message.id } },
        data: { stoppedAt: new Date() },
      });
      expect(await collect(read.id)).toBe("obsolete");
      expect(await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } })).toBe(
        0,
      );
      await prisma.recruitingSearchRequest.update({
        where: { roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: f.message.id } },
        data: { stoppedAt: null },
      });
      const superseding = await prisma.recruitingSearchRequest.create({
        data: {
          roleId: scope.roleId,
          sourceMessageId: "new-" + suffix,
          sourceSeq: f.message.seq + 1,
          target: 1,
          afterRound: 0,
        },
      });
      expect(await collect(read.id)).toBe("obsolete");
      await prisma.recruitingSearchRequest.delete({
        where: {
          roleId_sourceMessageId: {
            roleId: scope.roleId,
            sourceMessageId: superseding.sourceMessageId,
          },
        },
      });
      put.mockRejectedValueOnce(new Error("Isolated storage unavailable"));
      await expect(collect(read.id)).rejects.toThrow("Isolated storage unavailable");
      expect(await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } })).toBe(
        0,
      );
      expect(await recruiting.uncollectedRecruitingSearches(prisma, 1, creationKey)).toHaveLength(
        1,
      );
      if (!race) {
        expect(await Promise.all([collect(read.id), collect(read.id)])).toEqual(["saved", "saved"]);
        expect(await recruiting.uncollectedRecruitingSearches(prisma, 1, creationKey)).toHaveLength(
          1,
        );
        expect(
          (await recruiting.roleRequestFacts(prisma, scope, [scope.roleId])).get(scope.roleId),
        ).toMatchObject({
          readyToShow: 1,
          progress: { counted: 0, remaining: 0, verifiedAwaitingPresentation: 1 },
        });
        expect(
          await prisma.recruitingCalibrationRound.count({ where: { roleId: scope.roleId } }),
        ).toBe(0);
      }
      const later = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId: f.thread.id,
          status: "running",
          trigger: "user",
          sourceMessageId: f.message.id,
        },
      });
      const reread = await native(
        "observed-later-" + suffix,
        later.id,
        { runId: providerId },
        body,
      );
      const effects = createEffectLedger(prisma);
      const normal = peopleSearchReturned({ prisma, artifacts, events: {} as never });
      const call = {
        scope,
        operationId: later.id,
        invocationId: "later",
        signal: new AbortController().signal,
        services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
        memo: { getMemo: async () => undefined, setMemo: async () => {} },
        progress: () => {},
      };
      const [answer, concurrent] = await Promise.all([
        normal(call, { route }, PLATFORM_PEOPLE_SEARCH_ENDPOINT, reread.id, reread.result),
        collect(read.id),
      ]);
      expect(concurrent).toBe("saved");
      expect(
        await prisma.recruitingCandidate.findMany({
          where: { roleId: scope.roleId },
          select: { candidateKey: true },
        }),
      ).toEqual([{ candidateKey: "linkedin:/in/observed-test" }]);
      expect(answer).toMatchObject({
        savedToResults: true,
        people: [{ name: "Synthetic Person" }],
      });
      expect(await recruiting.uncollectedRecruitingSearches(prisma, 1, creationKey)).toEqual([]);
      expect(await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } })).toBe(
        1,
      );
      expect(
        await prisma.recruitingCandidateOccurrence.count({ where: { roleId: scope.roleId } }),
      ).toBe(1);
      const explicit = await researchTool({ prisma, artifacts, events: {} as never }).run(
        { operation: "save_search", expectedRoleRevision: 1 },
        { ...call, invocationId: "explicit-" + suffix },
      );
      expect(explicit).toMatchObject({ candidateRows: [{ name: "Synthetic Person" }] });
      if (race) {
        expect(await roleRequestProgress(prisma, scope)).toMatchObject({ remaining: 1 });
        const continuations = await prisma.sessionInput.count({
          where: {
            session: { threadId: f.thread.id, botId },
            payload: {
              path: ["wakeKey"],
              equals: `recruiting-request:${scope.roleId}:${f.message.id}:collected:${creationKey}`,
            },
          },
        });
        expect(continuations).toBe(1);
        // The next authorized wave returns only the excluded reference. Keep the original
        // receipt, release the reservation and continue seeking the outstanding person.
        const key = `all-excluded-${suffix}`;
        await recruiting.reserveRecruitingDiscovery(prisma, scope, later.id, key);
        const onlyReference = {
          ...body,
          id: `agent_run_only_reference_${suffix}`,
          output: { structured: { people: [body.output.structured.people[0]] }, grounding: [] },
        };
        const isolated = await native(
          key,
          later.id,
          {
            query: "Find another person",
            input: {
              exclusion: [
                { linkedin_url: onlyReference.output.structured.people[0]!.linkedin_url },
              ],
            },
          },
          onlyReference,
          { ...binding, creationKey: key, runId: onlyReference.id },
        );
        const output = await normal(
          call,
          { route },
          PLATFORM_PEOPLE_SEARCH_ENDPOINT,
          isolated.id,
          isolated.result,
        );
        expect(output).toMatchObject({
          people: [],
          note: expect.stringContaining("only profiles excluded"),
        });
        expect(
          await prisma.recruitingSearchRequest.findUniqueOrThrow({
            where: {
              roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: f.message.id },
            },
          }),
        ).toMatchObject({ activeSearchKey: null });
        expect(
          await prisma.sessionInput.count({
            where: {
              session: { threadId: f.thread.id, botId },
              payload: {
                path: ["wakeKey"],
                equals: `recruiting-request:${scope.roleId}:${f.message.id}:collected:${key}`,
              },
            },
          }),
        ).toBe(1);
        expect(
          (await prisma.externalEffect.findUniqueOrThrow({ where: { id: isolated.id } })).result,
        ).toMatchObject({
          content: [{ type: "text", text: JSON.stringify(onlyReference) }],
        });
      }
      expect(await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } })).toBe(
        1,
      );
      expect(ownFiles.size).toBe(1);
      expect((await roleRequestProgress(prisma, scope)).counted).toBe(0);
    },
  );

  it("binds Exa evidence to a native create and collects the paid result into the original revision", async () => {
    const hard = {
      id: "stanford-professorship",
      statement: "The person holds a professorship at Stanford University.",
    };
    const f = await roleRunFixture(
      "Find people holding a Stanford University professorship.",
      hard,
    );
    const roleId = f.role.role.id;
    const scope = { spaceId, userId, roleId };
    const live = process.env.EXA_REPLAY_RECEIPT;
    const original = live ? JSON.parse(await readFile(live, "utf8")) : null;
    const query = original
      ? String(original.request.query).split(
          "\nExplicit hard requirements for the individual judgments:",
        )[0]!
      : "Qualified professors";
    await prisma.recruitingSearchRequest.create({
      data: {
        roleId,
        sourceMessageId: f.message.id,
        sourceSeq: f.message.seq,
        target: 10,
        afterRound: 0,
      },
    });
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Scoped search",
        slug: `exa-proof-${suffix}`,
        transport: "streamable_http",
        endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
      },
    });
    const route = {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: "agent_run",
    };
    const context = {
      userId,
      spaceId,
      botId,
      runId: f.run.id,
      operationId: f.run.id,
      traceId: f.run.id,
      signal: new AbortController().signal,
    };
    let binding!: Omit<ExaRunBinding, "runId">;
    const batch = original?.request?.outputSchema?.properties?.people?.maxItems ?? 1;
    const create = async (key: string) => {
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "mcp",
          status: "executing",
          idempotencyKey: key,
          request: boundDirectApprovalRequest(
            route,
            { query, effort: "low", requestedPeople: batch },
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
        },
      });
      return prepareAgentRun(
        prisma,
        context,
        server,
        "agent_run",
        { query, effort: "low", requestedPeople: batch },
        {
          creationKey: key,
          dispatch: { createdAt: new Date().toISOString(), token: `token-${key}` },
          bind: (value) => {
            binding = value;
          },
        },
      );
    };
    const started = await Promise.allSettled([
      create(`create-a-${suffix}`),
      create(`create-b-${suffix}`),
    ]);
    // Both run: a search already running never blocks another (maintainer 12-20).
    expect(started.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const admitted = started.find((result) => result.status === "fulfilled")!;
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "agent_run_local", status: "running" }));
    await callPeopleSearchRun(admitted.value, { fetch: transport, apiKey: "local-test" });
    const outbound = JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
    expect(outbound.outputSchema.properties.people.maxItems).toBe(batch);
    expect(binding).toMatchObject({
      roleId,
      requestId: f.message.id,
      requirementsRevision: 1,
      maxPeople: batch,
    });
    const pending = await prisma.externalEffect.findUniqueOrThrow({
      where: { idempotencyKey: binding.creationKey },
    });
    expect(pending.result).toMatchObject({
      pendingRecruitingSearch: { binding: { maxPeople: batch } },
    });
    if (original)
      expect(started.find((r) => r.status === "fulfilled")).toMatchObject({
        value: { query: original.request.query, effort: original.request.effort },
      });
    const body = original ?? {
      id: `agent_run_fixture_${suffix}`,
      status: "completed",
      output: {
        structured: {
          people: [
            {
              name: "Synthetic Professor",
              linkedin_url: "https://www.linkedin.com/in/test-professor",
              match_score: 95,
              fit_reasons: "The university lists this person as a professor.",
              match_tier: "Strong",
              hard_criteria: [{ id: hard.id, status: "confirmed", evidence: "Stanford Professor" }],
            },
          ],
        },
        grounding: [
          {
            field: "structured.people[0].hard_criteria[0].evidence",
            citations: [{ url: "https://example.test/university-directory" }],
          },
        ],
      },
    };
    const native = async (key: string, args: Record<string, unknown>, result: unknown) =>
      prisma.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "mcp",
          status: "completed",
          idempotencyKey: key,
          request: boundDirectApprovalRequest(
            route,
            args,
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
          result: result as Prisma.InputJsonValue,
        },
      });
    const envelope = (raw: { id: string }, bound: Omit<ExaRunBinding, "runId">) => ({
      content: [{ type: "text", text: JSON.stringify(raw) }],
      recruitingSearchBinding: { ...bound, runId: raw.id },
    });
    const originalCreate = process.env.EXA_REPLAY_CREATE
      ? JSON.parse(await readFile(process.env.EXA_REPLAY_CREATE, "utf8"))
      : { id: body.id, status: "running" };
    const storedDispatch = await prisma.externalEffect.update({
      where: { idempotencyKey: binding.creationKey },
      data: { updatedAt: new Date(Date.now() - 180_000) },
    });
    const token = `token-${binding.creationKey}`;
    expect(storedDispatch.result).toMatchObject({ pendingRecruitingSearch: { token, binding } });
    const unidentified = `lost-${suffix}`;
    const { id } = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "mcp",
        status: "executing",
        idempotencyKey: unidentified,
        request: boundDirectApprovalRequest(
          route,
          { query },
          "__rakazoCatalogTool",
        ) as Prisma.InputJsonValue,
      },
    });
    const retry = { ...binding, creationKey: unidentified };
    await recruiting.recordPendingRecruitingSearch(prisma, f.run.id, spaceId, "old-token", retry);
    // Two scans read the same token before a 429. One resumes after release, one after readmission.
    const staleDispatch = {
      id, status: "executing", updatedAt: storedDispatch.updatedAt, token: "old-token", binding: retry,
    };
    await recruiting.releaseRefusedRecruitingSearch(prisma, retry, staleDispatch.token, {
      userId, spaceId, reason: "HTTP 429", retryable: true,
    });
    const scan = vi.spyOn(prisma, "$queryRaw");
    scan.mockResolvedValueOnce([staleDispatch, { ...storedDispatch, token, binding }]);
    // Simulate a crash after Exa accepted the POST, before the native create result was written.
    const lookup = vi.fn(async () => new Map([[token, originalCreate]]));
    await reconcileRecruitingSearchDispatches(prisma, new Date(), 50, lookup);
    expect(lookup).toHaveBeenCalledExactlyOnceWith([token], expect.any(Date));
    await reconcileRecruitingSearchDispatches(prisma, new Date(), 50, lookup);
    expect(await prisma.externalEffect.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "executing", result: { retryableRecruitingDiscovery: retry },
    });
    await recruiting.failRecruitingSearch(prisma, storedDispatch.id, { error: "late timeout" });
    await recruiting.recordPendingRecruitingSearch(prisma, f.run.id, spaceId, "unmatched-token", retry);
    await prisma.externalEffect.update({
      where: { idempotencyKey: unidentified },
      data: { updatedAt: storedDispatch.updatedAt },
    });
    scan.mockResolvedValueOnce([staleDispatch]);
    await reconcileRecruitingSearchDispatches(prisma, new Date(), 50, lookup);
    scan.mockRestore();
    expect(lookup).toHaveBeenCalledOnce();
    expect((await prisma.externalEffect.findUniqueOrThrow({ where: { id } })).status).toBe("executing");
    const missing = vi.fn(async () => new Map());
    await reconcileRecruitingSearchDispatches(prisma, new Date(), 50, missing);
    await reconcileRecruitingSearchDispatches(prisma, new Date(), 50, missing);
    expect(missing).toHaveBeenCalledOnce();
    expect(
      await prisma.externalEffect.findUniqueOrThrow({ where: { idempotencyKey: unidentified } }),
    ).toMatchObject({
      status: "uncertain",
      result: {
        pendingRecruitingSearch: { token: "unmatched-token" },
        recruitingDispatchCheckedAt: expect.any(String),
      },
    });
    const waiting = () => recruiting.uncollectedRecruitingSearches(prisma, 1, binding.creationKey);
    expect(await waiting()).toEqual([{ threadId: f.thread.id, botId, agentRunId: body.id }]);
    const revised = await prisma.recruitingRoleRevision.create({
      data: {
        roleId,
        revision: 2,
        criteria: [],
        preferences: [],
        definitionQuestions: [],
        sourceRefs: [source(f.message.id)],
      },
    });
    await prisma.recruitingRole.update({
      where: { id: roleId },
      data: { revision: 2, currentRevisionId: revised.id },
    });
    let recovered!: Omit<ExaRunBinding, "runId">;
    await prepareAgentRun(
      prisma,
      context,
      server,
      "agent_run",
      { runId: body.id },
      {
        creationKey: "read",
        bind: (value) => {
          recovered = value;
        },
      },
    );
    expect(recovered).toMatchObject(binding);
    const read = await native(`read-${suffix}`, { runId: body.id }, envelope(body, recovered));
    const save = async (sourceEffectId: string, revision: number, key: string) => {
      const input = { operation: "save_search" as const, expectedRoleRevision: revision };
      const saving = await prisma.externalEffect.upsert({
        where: { idempotencyKey: key },
        create: {
          runId: f.run.id,
          spaceId,
          kind: "recruiting_research",
          request: input,
          status: "executing",
          idempotencyKey: key,
        },
        update: {},
      });
      return saveRecruitingPeopleSearch(
        { prisma, artifacts: { put: async () => ({ id: `artifact-${key}` }) } } as never,
        {
          actor,
          sourceMessageId: f.message.id,
          runId: f.run.id,
          effectId: saving.id,
          effectRequest: input,
        },
        input,
        context,
        sourceEffectId,
      );
    };
    const providerPerson = body.output.structured.people[0];
    const originalKey =
      "linkedin:" + new URL(providerPerson.linkedin_url).pathname.toLowerCase().replace(/\/$/, "");
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey: originalKey, grade: "Partial" },
    });
    expect(
      (await recruiting.listRecruitingCandidates(prisma, actor, { roleId, sort: "ranking" }))
        .items[0]?.ranking,
    ).toMatchObject({ source: "none", grade: null, score: null });
    await save(read.id, 2, `save-exa-${suffix}`);
    await save(read.id, 2, `save-exa-${suffix}`);
    const exact = { ...binding, runId: body.id };
    await recruiting.markRecruitingSearchCollected(
      prisma,
      { ...exact, runId: "agent_run_another" },
      read.id,
    );
    expect(await waiting()).toHaveLength(1);
    await recruiting.markRecruitingSearchCollected(prisma, exact, read.id);
    await recruiting.markRecruitingSearchCollected(prisma, exact, "duplicate");
    expect(await waiting()).toEqual([]);
    expect(
      (
        await prisma.externalEffect.findUniqueOrThrow({
          where: { idempotencyKey: binding.creationKey },
        })
      ).result,
    ).toMatchObject({ recruitingCollectionEffectId: read.id });
    const resultPerson = (
      await recruiting.listRecruitingCandidates(prisma, actor, { roleId, sort: "ranking" })
    ).items[0]!;
    const sources = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId,
      candidateKey: originalKey,
      limit: 1,
    });
    const inResults = resultPerson.latestSource?.report?.fields.find(
      (field) => field.label === "Requirements assessment",
    );
    expect(inResults?.structuredValue).toMatchObject({ assessmentChecked: false });
    expect(sources.roleAssessment).toContainEqual(inResults);
    expect(sources.items).toHaveLength(1);
    const firstGrade = resultPerson.ranking;
    expect(firstGrade).toMatchObject({
      source: "exa",
      grade: providerPerson.match_tier,
      score: providerPerson.match_score,
      reason: providerPerson.fit_reasons,
      providerEffectId: read.id,
    });
    const gradeOccurrence = await prisma.recruitingCandidateOccurrence.findFirstOrThrow({
      where: { roleId, candidateKey: originalKey, profileSourceEffectId: read.id },
    });
    expect(gradeOccurrence.shown).toMatchObject({
      grade: providerPerson.match_tier,
      score: providerPerson.match_score,
      gradeReason: providerPerson.fit_reasons,
      gradeSource: "exa",
      gradeSourceEffectId: read.id,
    });
    const assessments = await prisma.recruitingAssessment.findMany({ where: { roleId } });
    expect(assessments).toHaveLength(1);
    expect(assessments[0]).toMatchObject({
      requirementsRevision: 1,
      exaEvidence: {
        runId: body.id,
        sourceEffectId: read.id,
        hardCriteria: [
          { id: hard.id, status: "confirmed", sourceUrls: [expect.stringMatching(/^https:/)] },
        ],
      },
    });
    // The collected search frees the slot; the other search started beside it may still hold it.
    expect([null, `create-a-${suffix}`, `create-b-${suffix}`].filter((k) => k !== binding.creationKey)).toContain(
      (await prisma.recruitingSearchRequest.findFirstOrThrow({ where: { roleId } })).activeSearchKey,
    );
    expect((await roleRequestProgress(prisma, scope)).counted).toBe(0);
    const candidateKey = assessments[0]!.candidateKey;
    const before = await prisma.recruitingCandidate.findFirstOrThrow({
      where: { roleId, candidateKey },
    });
    // Restoring the earlier hard requirement after its removal starts a new hard version.
    const current = await prisma.recruitingRoleRevision.create({
      data: {
        roleId,
        revision: 3,
        criteria: f.role.revision.criteria as Prisma.InputJsonValue,
        preferences: [],
        definitionQuestions: [],
        sourceRefs: [source(f.message.id)],
      },
    });
    await prisma.recruitingRole.update({
      where: { id: roleId },
      data: { revision: 3, currentRevisionId: current.id },
    });
    const recheckFile = process.env.EXA_REPLAY_RECHECK;
    const second = recheckFile
      ? JSON.parse(await readFile(recheckFile, "utf8"))
      : {
          ...body,
          id: `${body.id}_recheck`,
          output: {
            structured: {
              // The search grades the people it rechecks under the new requirements.
              people: body.output.structured.people.map(
                ({ name, linkedin_url, hard_criteria }: Record<string, unknown>) => ({
                  name,
                  linkedin_url,
                  hard_criteria,
                  match_tier: "Strong",
                  match_score: 91,
                  fit_reasons: "Rechecked under the restored requirement.",
                }),
              ),
            },
            grounding: [
              {
                field: "structured.people[0].hard_criteria[0]",
                citations: [{ url: "https://example.test/cited" }],
              },
            ],
          },
        };
    const recheckQuery = second.request
      ? String(second.request.query).split("\nExplicit hard requirements")[0]!
      : "Recheck this profile.";
    const args = {
      query: recheckQuery,
      effort: "low",
      recheckCandidateKeys: [candidateKey],
      input: {
        exclusion: [
          { linkedin_url: `https://www.linkedin.com${candidateKey.slice("linkedin:".length)}` },
        ],
      },
    };
    let recheck!: Omit<ExaRunBinding, "runId">;
    const beginNamed = async (key: string) => {
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "mcp",
          status: "executing",
          idempotencyKey: key,
          request: boundDirectApprovalRequest(
            route,
            args,
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
        },
      });
      return prepareAgentRun(prisma, context, server, "agent_run", args, {
        creationKey: key,
        dispatch: { token: `token-${key}`, createdAt: new Date().toISOString() },
        bind: (v) => {
          recheck = v;
        },
      });
    };
    const prepared = await beginNamed(`named-${suffix}`);
    await expect(beginNamed(`second-named-${suffix}`)).rejects.toThrow(/already being rechecked/);
    expect(recheck).toMatchObject({ candidateKeys: [candidateKey], requirementsRevision: 3 });
    expect(prepared.input).toEqual({
      data: [{ linkedin_url: `https://www.linkedin.com${candidateKey.slice("linkedin:".length)}` }],
    });
    if (second.request)
      expect(prepared).toMatchObject({
        query: second.request.query,
        input: second.request.input,
        effort: second.request.effort,
      });
    await prisma.externalEffect.update({
      where: { idempotencyKey: recheck.creationKey },
      data: {
        status: "completed",
        result: envelope({ id: second.id, status: "running" } as { id: string }, recheck),
      },
    });
    const targeted = await native(
      `named-read-${suffix}`,
      { runId: second.id },
      envelope(second, recheck),
    );
    await save(targeted.id, 3, `named-save-${suffix}`);
    const after = await prisma.recruitingCandidate.findFirstOrThrow({
      where: { roleId, candidateKey },
    });
    expect(after.grade).toEqual(before.grade);
    // Maintainer's card 12-14: a recheck under changed requirements replaces the person's grade,
    // so ranking, the count and the card follow it (PM review: 3 of 4 confirmed, still ranked 0).
    const rechecked = (
      await recruiting.listRecruitingCandidates(prisma, actor, { roleId, sort: "ranking" })
    ).items[0]?.ranking;
    // The search's grade from here on: the recheck's when it gave one, else the first.
    const gradedBy = rechecked!.providerEffectId!;
    if (recheckFile) expect([read.id, targeted.id]).toContain(gradedBy);
    else
      expect(rechecked).toMatchObject({
        source: "exa",
        grade: "Strong",
        score: 91,
        reason: "Rechecked under the restored requirement.",
        providerEffectId: targeted.id,
      });
    expect(after.grade).toBe("Partial");
    expect(after.gradedPageId).toEqual(before.gradedPageId);
    const active = await prisma.recruitingAssessment.findFirstOrThrow({
      where: { roleId, candidateKey, requirementsRevision: 3 },
    });
    expect(active.exaEvidence).toMatchObject({
      runId: second.id,
      sourceEffectId: targeted.id,
      hardCriteria: [
        { id: hard.id, status: "confirmed", sourceUrls: [expect.stringMatching(/^https:/)] },
      ],
    });
    await save(read.id, 3, `late-exa-${suffix}`);
    expect(await prisma.recruitingAssessment.count({ where: { roleId, candidateKey } })).toBe(2);
    expect(
      (
        await prisma.recruitingAssessment.findFirstOrThrow({
          where: { roleId, candidateKey, requirementsRevision: 3 },
        })
      ).exaEvidence,
    ).toEqual(active.exaEvidence);
    // Exercise a pre-binding receipt and the original registered route. An unrelated endpoint
    // returning the exact same bytes and provider ID must not inherit that origin after rotation.
    const fakeId = await prisma.$transaction(async (tx) => {
      const discovery = original ?? { ...body, request: { query, effort: "low" } };
      const unbound = { content: [{ type: "text", text: JSON.stringify(discovery) }] };
      await tx.externalEffect.update({ where: { id: read.id }, data: { result: unbound } });
      const lookup = async () =>
        (await recruiting.readOriginalExaGrades(tx, roleId, [originalKey])).get(originalKey);
      const older = await lookup();
      expect(older).toMatchObject({ providerEffectId: gradedBy });
      await tx.mcpServer.update({
        where: { id: server.id },
        data: { name: "Renamed connector", revision: { increment: 1 } },
      });
      expect(await lookup()).toEqual(older);
      const replacement = await tx.mcpServer.update({
        where: { id: server.id },
        data: { endpoint: "https://other.example.test/mcp", revision: { increment: 1 } },
      });
      expect(await lookup()).toEqual(older);
      const imitation = await tx.externalEffect.create({
        data: {
          spaceId,
          runId: f.run.id,
          kind: "mcp",
          status: "completed",
          idempotencyKey: `unrelated-source-${suffix}`,
          request: boundDirectApprovalRequest(
            { ...route, resourceRevision: replacement.revision },
            { runId: body.id },
            "__rakazoCatalogTool",
          ) as Prisma.InputJsonValue,
          result: unbound,
        },
      });
      await tx.recruitingCandidateOccurrence.updateMany({
        where: { roleId, profileSourceEffectId: read.id },
        data: { profileSourceEffectId: imitation.id },
      });
      await tx.mcpServer.update({
        where: { id: server.id },
        data: { endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT, revision: { increment: 1 } },
      });
      // The grade was saved when its page completed; rewriting receipts afterwards changes nothing.
      expect(await lookup()).toEqual(older);
      await tx.externalEffect.update({
        where: { id: imitation.id },
        data: { result: envelope(body, recovered) },
      });
      expect(await lookup()).toEqual(older);
      return imitation.id;
    });
    const fakeSaveKey = `save-unrelated-${suffix}`;
    await save(fakeId, 3, fakeSaveKey);
    const fakeSave = await prisma.externalEffect.findUniqueOrThrow({
      where: { idempotencyKey: fakeSaveKey },
    });
    const savedFake = await prisma.recruitingCandidateOccurrence.findFirstOrThrow({
      where: { pageId: fakeSave.id, candidateKey: originalKey },
    });
    // The person keeps the grade their first page gave; the unrelated page adds none of its own.
    expect(savedFake.shown).toMatchObject({ alreadyGraded: true, gradeSourceEffectId: gradedBy });
    // A page saved from the unrelated source never becomes the person's grade.
    const grades = await recruiting.readOriginalExaGrades(prisma, roleId);
    expect(grades.get(originalKey)).toMatchObject({ providerEffectId: gradedBy });
    expect([...grades.values()].filter((g) => g.providerEffectId === fakeId)).toEqual([]);
    if (recheckFile) return;
    // PM fieldbook 12-14: a re-check bound to earlier requirements that returns after the re-check
    // under the current ones never replaces the current one's grade.
    const connector = await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } });
    const staleBody = {
      ...second,
      id: `${body.id}_stale`,
      output: {
        ...second.output,
        structured: {
          people: second.output.structured.people.map((person: Record<string, unknown>) => ({
            ...person,
            match_tier: "Uncertain",
            match_score: 12,
            fit_reasons: "Rechecked under the removed requirement.",
          })),
        },
      },
    };
    const stale = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "mcp",
        status: "completed",
        idempotencyKey: `stale-recheck-read-${suffix}`,
        request: boundDirectApprovalRequest(
          { ...route, resourceRevision: connector.revision },
          { runId: staleBody.id },
          "__rakazoCatalogTool",
        ) as Prisma.InputJsonValue,
        result: envelope(staleBody, {
          ...recheck,
          requirementsRevision: 2,
          creationKey: `stale-recheck-${suffix}`,
        }) as Prisma.InputJsonValue,
      },
    });
    await save(stale.id, 3, `stale-recheck-save-${suffix}`);
    expect(
      (await recruiting.readOriginalExaGrades(prisma, roleId, [candidateKey])).get(candidateKey),
    ).toMatchObject({ providerEffectId: targeted.id, grade: "Strong", score: 91 });
  });
  it("reserves only the genuine shortage while original language checks settle", async () => {
    const hard = {
      id: "language",
      statement: "Professional spoken Spanish",
      verificationMethod: "spoken_language" as const,
    };
    const f = await roleRunFixture("Find two people who speak Spanish", hard);
    const scope = paidScope(f),
      requestId = f.message.id;
    const route = await exaRoute(userId);
    const memberId = crypto.randomUUID(),
      spaceMemberId = crypto.randomUUID();
    await prisma.member.createMany({
      skipDuplicates: true,
      data: {
        id: memberId,
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await prisma.spaceMember.createMany({
      skipDuplicates: true,
      data: {
        id: spaceMemberId,
        organizationId,
        spaceId,
        userId,
        createdAt: new Date(),
      },
    });
    await prisma.recruitingCalibrationRound.create({
      data: {
        roleId: scope.roleId,
        round: 1,
        effectId: crypto.randomUUID(),
        ownerBotId: botId,
        approvedAt: new Date(),
        approvedByUserId: userId,
        candidateKeys: Array.from({ length: 10 }, (_, i) => "prior-" + i),
      },
    });
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, scope, f.message, { asked: 2 }),
    );
    const dir = await mkdtemp(join(tmpdir(), "language-capacity-"));
    try {
      const artifacts = new LocalArtifactStore(dir);
      const saving = await saveLanguageCapacityFixture({
        prisma,
        artifacts,
        actor,
        scope,
        route,
        criterion: hard,
        operationId: f.run.id,
        requestId,
      });
      expect(await prisma.recruitingAssessment.count({ where: { roleId: scope.roleId } })).toBe(3);
      const gate = () => recruiting.roleDiscoveryGate(prisma, scope);
      const next = () =>
        prisma.$transaction((tx) =>
          recruiting.continueRoleDiscovery(tx, scope, "test-collection", requestId),
        );
      // Pending language checks no longer refuse a search the agent starts; they come back as a fact.
      await expect(gate()).resolves.toMatchObject({
        savedFacts: { awaitingLanguageChecks: expect.any(Number) },
      });
      expect(await next()).toBeNull();
      const reserve = () =>
        recruiting.reserveRecruitingDiscovery(prisma, scope, f.run.id, crypto.randomUUID());
      const events = { notify: async () => {}, wakeSessions: vi.fn(async () => {}) };
      const project = (
        language: NonNullable<import("../../adapters/src/recruiting/judge/judge.js").TextJudge["language"]>,
      ) =>
        projectRecruitingCandidateProfiles(
          { prisma, artifacts, events, judge: { resolve: async () => ({ language }) } },
          { pageEffectId: saving.id },
        );
      await expect(
        project(async (_req, rows) => {
          expect(rows).toHaveLength(2);
          await expect(gate()).resolves.toBeDefined();
          return new Map([[rows[0]!.id, { signal: "unknown" as const }]]);
        }),
      ).rejects.toThrow(/awaiting its provider/);
      await expect(gate()).resolves.toMatchObject({ remaining: 2, maxPeople: 1 });
      const wakes = () =>
        prisma.sessionInput.count({
          where: {
            session: { threadId: f.thread.id },
            trigger: "recruiting_research",
            payload: { path: ["recruitingRequestId"], equals: requestId },
          },
        });
      expect(await wakes()).toBe(1);
      await project(async (_req, rows) => {
        expect(rows).toHaveLength(1);
        return new Map([
          [rows[0]!.id, { signal: "confirmed" as const, evidence: rows[0]!.profile }],
        ]);
      });
      await expect(gate()).resolves.toMatchObject({ remaining: 1, maxPeople: 1 });
      // The person the check verified reaches the role, which has not shown them yet (round N
      // 12-09: people verified after the search's notice were counted and never posted).
      expect(await wakes()).toBe(2);
      expect(events.wakeSessions).toHaveBeenCalledOnce();
      await expect(reserve()).resolves.toMatchObject({ maxPeople: 1 });
      await project(async () => {
        throw Error("completed page checked twice");
      });
      expect(await wakes()).toBe(2);
    } finally {
      await prisma.spaceMember.deleteMany({ where: { id: spaceMemberId } });
      await prisma.member.deleteMany({ where: { id: memberId } });
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("recovers an old deployment from its own saved service signature after the endpoint changes", async () => {
    const { run } = await roleRunFixture();
    await prisma.space.update({ where: { id: spaceId }, data: { createdByUserId: userId } });
    await prisma.member.create({
      data: {
        id: `member-${suffix}`,
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await prisma.spaceMember.create({
      data: {
        id: `membership-${suffix}`,
        organizationId,
        spaceId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await recruiting.ensureRecruitingWorkspace(prisma, actor, { sandboxKind: "fake" });
    const service = await prisma.mcpServer.findFirstOrThrow({
      where: { userId, spaceId, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT, slug: "people-search" },
    });
    await prisma.mcpServer.update({
      where: { id: service.id },
      data: { endpoint: "https://unrelated.example.test/mcp", revision: { increment: 1 } },
    });
    const origin = async (resourceRevision: number) => {
      const route = {
        connectorId: "mcp",
        toolName: "agent_run",
        resourceId: service.id,
        resourceRevision,
      };
      const [match] = await prisma.$queryRaw<
        { proven: boolean }[]
      >`SELECT rakazo_recruiting_exa_origin(${spaceId},${run.id},${JSON.stringify(route)}::jsonb) AS proven`;
      return match?.proven;
    };
    expect(await origin(service.revision)).toBe(true);
    expect(await origin(service.revision + 1)).toBe(false);
    const preset = await prisma.capabilityInstall.findUniqueOrThrow({
      where: { id: recruiting.recruitingPresetId(actor) },
    });
    // A normal plugin can supply the very same config, source and name but does not own the
    // server-issued recruiting preset identity.
    await prisma.capabilityInstall.update({
      where: { id: preset.id },
      data: { id: `user-plugin-${suffix}` },
    });
    expect(await origin(service.revision)).toBe(false);
  });
});

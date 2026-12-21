import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { MemoryCommitRequest } from "../ports/index.js";
import type {
  Actor,
  CreateRecruitingRoleInput,
  MessageBlock,
  NativeAskAnswerPayload,
  RecruitingRoleToolInput,
  RecruitingSourceRef,
} from "@rakazo/contracts";
import { RECRUITING_CANDIDATE_OUTPUT_SCHEMA } from "@rakazo/contracts";
import {
  boundDirectApprovalRequest,
  projectRecruitingCandidateReport,
} from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { projectRecruitingCandidateProfiles } from "../../adapters/src/recruiting/candidates/profiles.js";
import { saveRecruitingPeopleSearch } from "../../adapters/src/recruiting-tools.js";
import type { Prisma, PrismaClient } from "../../db/src/client.js";
import { createDb, Prisma as PrismaSql } from "../../db/src/client.js";
import * as recruiting from "../index.js";
import { createThreadMessage } from "../../db/src/messages.js";
import { recordLegacyResearchPage } from "../search/recruiting-legacy-research.test-support.js";
import { IsolationError } from "../../db/src/scope.js";

/** Contacts reads the account's read model; in production the job queue rebuilds it. */
async function listBuilt(
  prisma: Parameters<typeof recruiting.buildRecruitingContactPeople>[0],
  actor: Parameters<typeof recruiting.buildRecruitingContactPeople>[1],
  input: Parameters<typeof recruiting.listRecruitingContacts>[2],
) {
  await recruiting.buildRecruitingContactPeople(prisma, actor);
  return recruiting.listRecruitingContacts(prisma, actor, input);
}

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("recruiting domain (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `recruiting-owner-${suffix}`;
  const otherUserId = `recruiting-other-${suffix}`;
  const organizationId = `recruiting-org-${suffix}`;
  const spaceId = `recruiting-space-${suffix}`;
  const otherSpaceId = `recruiting-other-space-${suffix}`;
  const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let sourceQueries: string[] | undefined;
  let threadId: string;
  let otherThreadId: string;
  let wrongSpaceThreadId: string;
  let wrongGroupThreadId: string;
  let messageId: string;
  let otherMessageId: string;
  let botId: string;
  let runId: string;
  let wrongRunId: string;
  let artifactId: string;
  let otherArtifactId: string;
  let unrelatedArtifactId: string;
  let wrongChatArtifactId: string;
  const hash = "a".repeat(64);
  let firstRoleId: string;
  let firstRevisionId: string;
  const source = (id = messageId): RecruitingSourceRef => ({
    id: `source-${id}`,
    kind: "original_material",
    anchor: { kind: "message", messageId: id, locator: "text:0" },
    readState: "read",
    readAt: "2026-10-15T00:00:00.000Z",
  });
  const roleInput = (sourceRef = source()): CreateRecruitingRoleInput => ({
    sourceThreadId: threadId,
    expectedRevision: 0,
    title: "Software engineer",
    sourceRefs: [sourceRef],
    preferences: [],
    definitionQuestions: [],
    criteria: [
      {
        id: "experience",
        priority: "hard",
        expression: { kind: "atom", id: "years", statement: "At least seven years" },
        sourceRefs: [sourceRef],
        definitionQuestions: [],
      },
    ],
  });
  async function runAdmission(input: { roleId: string }, scope = { runId, threadId }) {
    const run = await prisma.run.update({
      where: { id: scope.runId },
      data: {
        status: "running",
      },
    });
    const effectRequest = { operation: "save", ...input };
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "recruiting_role",
        idempotencyKey: `role:${suffix}:${crypto.randomUUID()}`,
        status: "executing",
        request: effectRequest as Prisma.InputJsonValue,
      },
    });
    return {
      context: {
        runId: run.id,
        threadId: scope.threadId,
        botId: run.botId,
        effectId: effect.id,
        effectRequest,
      },
    };
  }
  async function roleRunFixture(text = "Candidate personally implemented geometry transforms") {
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Role run fixture", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const message = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      ...roleInput(source(message.id)),
      sourceThreadId: thread.id,
    });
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
    return {
      group,
      thread,
      message,
      role,
      run,
      ...(await runAdmission({ roleId: role.role.id }, { runId: run.id, threadId: thread.id })),
    };
  }
  it("resolves selected namesakes only in the active role owned by the actor", async () => {
    const { thread, role } = await roleRunFixture("Compare the selected candidates");
    const roleId = role.role.id;
    const keys = ["linkedin:/in/b", "linkedin:/in/a"];
    await prisma.recruitingCandidate.createMany({
      data: keys.map(candidateKey => ({ roleId, candidateKey, contactName: "Avery" })),
    });
    const check = (candidateKeys: string[], owner = actor, roleScope = roleId) =>
      prisma.$transaction(tx => recruiting.authorizeRecruitingCandidateSelection(
        tx, owner, thread.id, { roleId: roleScope, candidateKeys },
      ));
    await check(keys);
    await check(keys.slice(0, 1));
    await expect(check([...keys, "unknown"])).rejects.toThrow(IsolationError);
    await expect(check([keys[0]!, "sourced:" + keys[0]])).rejects.toThrow(IsolationError);
    await expect(check(keys, { ...actor, userId: otherUserId })).rejects.toThrow(IsolationError);
    await expect(check(keys, actor, "other-role")).rejects.toThrow(IsolationError);
  });

  it("shares shortlist revisions and receipts between page and agent without undoing later choices", async () => {
    const { recordTools } = await import("../../agent/src/tools/recruiting/records.js");
    const { createEffectLedger } = await import("../approvals/index.js");
    const { thread, role, run } = await roleRunFixture("Shortlist Ada");
    const roleId = role.role.id;
    const candidateKey = "linkedin:/in/ada";
    const threadId = thread.id;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey, contactName: "Ada" } });
    const tool = recordTools({ prisma } as never, new Set()).find((t) => t.name === "recruiting_shortlist")!;
    const agent = (expectedRevision: number | "batch", shortlisted: boolean, key = candidateKey, targetRole = roleId) => {
      const call = {
        scope: { spaceId, userId, threadId, botId }, operationId: run.id, invocationId: crypto.randomUUID(),
        signal: new AbortController().signal, services: { effects: createEffectLedger(prisma) },
      } as never;
      const selection = expectedRevision === "batch" ? { candidateKeys: [key] } : { candidateKey: key, expectedRevision };
      return () => tool.run({ roleId: targetRole, ...selection, expectedRoleRevision: role.role.revision, shortlisted }, call);
    };
    const page = (expectedRevision: number, shortlisted: boolean) =>
      recruiting.setRecruitingCandidateShortlist(prisma, actor, { threadId, roleId, candidateKey, expectedRevision, shortlisted });
    const check = async (revision: number, shortlisted: boolean) => {
      const total = Number(shortlisted);
      const list = await recruiting.listRecruitingCandidates(prisma, actor, { roleId, shortlisted: true });
      expect(list.total).toBe(total);
      expect(list.counts.shortlisted).toBe(total);
      expect(list.items.map((row) => row.candidateKey)).toEqual(shortlisted ? [candidateKey] : []);
      expect((await recruiting.listRecruitingShortlistDates(prisma, actor, roleId)).total).toBe(total);
      expect(await prisma.recruitingCandidate.findFirst({ where: { roleId, candidateKey } })).toMatchObject({
        revision, shortlisted, shortlistedAt: shortlisted ? expect.any(Date) : null,
      });
    };
    const stale = agent(0, true);
    expect(await page(0, true)).toMatchObject({ revision: 1, shortlisted: true });
    await check(1, true);
    const remove = agent(1, false);
    const receipt = await remove();
    expect(receipt).toMatchObject({ kind: "saved", revision: 2, shortlisted: false });
    await check(2, false);
    await expect(stale()).rejects.toThrow("Recruiting revision changed");
    await expect(page(1, true)).rejects.toThrow(recruiting.RecruitingConflictError);
    // The directory qualifies sourced keys. The same person must resolve for a batch.
    const add = agent("batch", true, "sourced:" + candidateKey);
    const added = await add();
    expect(added).toMatchObject({ results: [{ candidateKey, revision: 3, shortlisted: true }], notChanged: [] });
    expect(await remove()).toEqual(receipt);
    await check(3, true);
    await page(3, false);
    expect(await add()).toEqual(added);
    await check(4, false);
    await expect(agent("batch", true, candidateKey, "another-role")()).rejects.toThrow(/role/i);
    expect(await prisma.message.count({ where: { threadId, clientNonce: { startsWith: "recruiting-shortlist:" } } })).toBe(2);
    expect(await prisma.externalEffect.count({ where: { runId: run.id, kind: "recruiting_shortlist", status: "completed" } })).toBe(2);
    const quote = "Remove Ada from this role";
    const human = await createThreadMessage(prisma, { threadId, role: "user", blocks: [{ kind: "text", text: quote }] });
    await prisma.$transaction((tx) => recruiting.setCandidateDecisionInTransaction(
      tx, actor, roleId, [candidateKey], [{ candidateKey, expectedRevision: 4 }], "pass",
      { ...human, externalTranscriptFor: null }, quote, false, true,
    ));
    expect(await agent("batch", true)()).toMatchObject({ results: [], notChanged: [{ candidateKey }] });
    await expect(page(5, true)).rejects.toThrow(recruiting.RecruitingConflictError);
    await check(5, false);
  });

  it.each(["direct", "upgrade"])("removes and restores a merged contact by its decision owner (%s)", async (mode) => {
    const { role, message, thread, run } = await roleRunFixture("Remove Ada");
    const roleId = role.role.id;
    const other = (await roleRunFixture()).role.role.id;
    const email = "ada@example.test";
    const alias = `contact:${email}`;
    const key = "linkedin:/in/ada";
    await prisma.recruitingCandidate.createMany({ data: [
      ...[roleId, other].map(id => ({
        roleId: id, candidateKey: alias, contactName: "Ada", contactEmail: email,
        revision: 1, shortlisted: true, shortlistedAt: new Date(),
      })),
      { roleId, candidateKey: key },
    ] });
    const { id: effectId } = await prisma.externalEffect.create({ data: {
      runId: run.id, spaceId, kind: "recruiting_research", status: "completed",
      idempotencyKey: crypto.randomUUID(), request: { operation: "save_search", expectedRoleRevision: 1 },
    } });
    await prisma.recruitingCandidatePage.create({ data: {
      effectId, roleId, roleRevisionId: role.revision.id, observedAt: new Date(),
      artifactId, artifactHash: hash, rowCount: 1,
    } });
    await prisma.recruitingCandidateOccurrence.create({ data: {
      roleId, candidateKey: key, pageId: effectId, rowIndex: 0, issues: [], name: "Ada", email,
    } });
    const decide = (candidateKey: string, expectedRevision: number, remove: boolean, restore?: typeof message) =>
      prisma.$transaction(tx => recruiting.setCandidateDecisionInTransaction(
        tx, actor, roleId, [candidateKey], [{ candidateKey, expectedRevision }], restore ? "resume" : "pass",
        { ...(restore ?? message), externalTranscriptFor: null }, restore ? "Restore Ada" : "Remove Ada", true, remove,
      ));
    const list = () => recruiting.listRecruitingCandidates(prisma, actor, { roleId });
    expect(await list()).toMatchObject({ total: 1, counts: { shortlisted: 1 } });
    if (mode === "upgrade") {
      expect(await decide(alias, 1, false)).toBe("recorded");
      expect(await list()).toMatchObject({ total: 1, counts: { shortlisted: 1 } });
      await expect(decide(key, 1, true)).rejects.toThrow(recruiting.RecruitingConflictError);
    }
    const revision = mode === "upgrade" ? 2 : 1;
    expect(await decide("sourced:" + key, revision, true)).toBe("recorded");
    expect(await decide(alias, revision, true)).toBe("already_recorded");
    expect(await list()).toMatchObject({ items: [], total: 0, counts: { shortlisted: 0 } });
    expect(await prisma.recruitingCandidate.findFirst({ where: { roleId, candidateKey: alias } }))
      .toMatchObject({ revision: revision + 1, removedAt: expect.any(Date), shortlisted: false, shortlistedAt: null });
    expect(await recruiting.listRecruitingCandidates(prisma, actor, { roleId: other }))
      .toMatchObject({ total: 1, counts: { shortlisted: 1 } });
    const restore = await createThreadMessage(prisma, {
      threadId: thread.id, role: "user", blocks: [{ kind: "text", text: "Restore Ada" }],
    });
    expect(await decide(key, revision + 1, false, restore)).toBe("recorded");
    expect(await list()).toMatchObject({ items: [{ candidateKey: key }], total: 1, counts: { shortlisted: 0 } });
    await expect(decide(alias, revision + 2, true)).rejects.toThrow(recruiting.RecruitingConflictError);
  });

  it("keeps automatic roster batches in Results after the first calibration sample", async () => {
    const { thread, run, role, message } = await roleRunFixture("Find 410 engineers");
    const roleId = role.role.id;
    await prisma.thread.update({ where: { id: thread.id }, data: { activeRecruitingRoleId: roleId } });
    await prisma.run.update({ where: { id: run.id }, data: { trigger: "recruiting_research", sourceMessageId: null } });
    await prisma.$transaction((tx) =>
      recruiting.setRoleSearchTarget(tx, { ...actor, roleId }, message, { asked: 410 }),
    );
    const keys = Array.from({ length: 410 }, (_, i) => `linkedin:/in/test-${i}`);
    await prisma.recruitingCandidate.createMany({ data: keys.map((candidateKey) => ({ roleId, candidateKey })) });
    const artifact = await prisma.artifact.create({ data: {
      spaceId, userId, name: "page.json", mimeType: "application/json", size: 2,
      hash: "a".repeat(64), storageKey: crypto.randomUUID(),
    } });
    const page = await prisma.externalEffect.create({ data: {
      runId: run.id, spaceId, kind: "recruiting_research", request: {},
      status: "completed", idempotencyKey: crypto.randomUUID(),
    } });
    await prisma.recruitingCandidatePage.create({ data: {
      effectId: page.id, roleId, roleRevisionId: role.revision.id, observedAt: new Date(),
      artifactId: artifact.id, artifactHash: artifact.hash, rowCount: keys.length,
    } });
    await prisma.recruitingCandidateOccurrence.createMany({
      data: keys.map((candidateKey, rowIndex) => ({
        roleId, candidateKey, pageId: page.id, rowIndex, issues: [], name: `Engineer ${rowIndex}`,
        linkedinUrl: `https://linkedin.com/in/test-${rowIndex}`,
      })),
    });
    const { researchTool } = await import("../../agent/src/tools/recruiting/research.js");
    const { candidatesTool } = await import("../../agent/src/tools/recruiting/candidates.js");
    const { createEffectLedger } = await import("../approvals/index.js");
    const notify = vi.fn(async () => {});
    const deps = { prisma, artifacts: {}, events: { notify } } as never;
    const call = () => ({
      scope: { spaceId, userId, threadId: thread.id, botId }, operationId: run.id,
      invocationId: crypto.randomUUID(), signal: new AbortController().signal, services: { effects: createEffectLedger(prisma) },
    }) as never;
    const tool = researchTool(deps);
    const offer = async (candidateKeys: string[]) => {
      const request = { operation: "calibration_round", requestId: message.id, replyLanguage: "en",
        expectedRoleRevision: role.role.revision, candidateKeys };
      const invocation = call();
      const receipt = await tool.run(request, invocation);
      expect(await tool.run(request, invocation)).toEqual(receipt);
      return receipt;
    };
    expect(await offer(keys.slice(0, 4))).toMatchObject({ shownToRecruiter: { listed: 4 } });
    expect(await offer(keys.slice(4, 54))).toMatchObject({ shownToRecruiter: { listed: 6 } });
    expect(await offer(keys.slice(10, 60))).toMatchObject({ status: "results_only" });
    await recruiting.approveRecruitingCalibrationRound(prisma, actor, { threadId: thread.id, round: 2 });
    const before = await recruiting.roleRequestProgress(prisma, { ...actor, roleId });
    for (let i = 10; i < keys.length; i += 50)
      expect(await offer(keys.slice(i, i + 50))).toMatchObject({ status: "results_only" });
    expect(await recruiting.roleRequestProgress(prisma, { ...actor, roleId })).toEqual(before);
    expect(await prisma.recruitingCandidate.count({ where: { roleId } })).toBe(410);
    expect(await prisma.recruitingCalibrationRound.count({ where: { roleId } })).toBe(2);
    expect(await prisma.message.count({ where: { threadId: thread.id, role: "bot" } })).toBe(2);
    expect(notify).toHaveBeenCalledTimes(2);

    const requested = await createThreadMessage(prisma, {
      threadId: thread.id, role: "user", blocks: [{ kind: "text", text: "Show the selected engineers." }],
    });
    await prisma.run.update({ where: { id: run.id }, data: { trigger: "user", sourceMessageId: requested.id } });
    const selection = { operation: "subset", show: true, roleId, roleRevisionId: role.revision.id,
      criterion: "Selected engineers", matchedKeys: keys.slice(10, 12), otherKeys: [...keys.slice(0, 10), ...keys.slice(12)] };
    const requestedList = await candidatesTool(deps).run(selection, call());
    expect(requestedList).toMatchObject({ details: { count: 2 } });
    expect(await prisma.message.count({ where: { threadId: thread.id, role: "bot" } })).toBe(3);
  });

  async function endLiveRuns(thread: string) {
    await prisma.run.updateMany({
      where: {
        threadId: thread,
        botId,
        status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
      },
      data: { status: "completed" },
    });
  }
  async function mutateRole(
    db: PrismaClient,
    owner: Actor,
    context: { runId: string; sourceMessageId: string | null },
    input: recruiting.RecruitingRoleMutationInput,
  ) {
    const run = await prisma.run.update({
      where: { id: context.runId },
      data: {},
    });
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "recruiting_role",
        idempotencyKey: `role:${crypto.randomUUID()}`,
        status: "executing",
        request: input as Prisma.InputJsonValue,
      },
    });
    return recruiting.executeRecruitingRoleMutation(
      db,
      owner,
      {
        ...context,
        threadId: run.threadId,
        botId: run.botId,
        effectId: effect.id,
        effectRequest: input,
      },
      input,
    );
  }

  /** A completed role save keeps its outcome and the saved revision's ids, not a role copy. */
  function roleSaveReceipt(saved: recruiting.RecruitingRoleToolResult) {
    return {
      status: saved.status,
      changed: saved.changed,
      source: saved.source,
      roleId: saved.workspace?.role.id ?? null,
      roleRevisionId: saved.workspace?.revision.id ?? null,
    };
  }

  async function roleMutationFixture() {
    const f = await roleRunFixture("Create and revise this supplied role");
    const bytes = Buffer.from(
      JSON.stringify({ text: "At least seven years of software experience" }),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const readAt = "2026-10-16T00:00:00Z";
    const material = await recruiting.recordRecruitingWebMaterial(prisma, actor, f.context, {
      artifact: {
        name: "native-role-proof.json",
        mimeType: "application/json",
        size: bytes.length,
        hash,
        storageKey: `native-role-${f.run.id}`,
        clientNonce: `native-role-${f.run.id}`,
      },
      reader: "web_fetch",
      url: "https://example.test/role",
      readAt,
    });
    const ref: RecruitingSourceRef = {
      id: "role-material",
      kind: "original_material",
      readState: "read",
      readAt,
      quote: "At least seven years of software experience",
      url: "https://example.test/role",
      anchor: {
        kind: "artifact",
        artifact: { artifactId: material.artifact.id, sha256: hash },
        locator: "text",
      },
    };
    const input = {
      operation: "revise",
      roleId: f.role.role.id,
      expectedRevision: 1,
      title: "Atomic native role",
      sourceRefs: [ref],
      criteria: [{ ...roleInput().criteria[0]!, sourceRefs: [ref] }],
      preferences: [],
      definitionQuestions: [],
      intent: { basis: "direct" as const, quote: "Create and revise this supplied role" },
    } as recruiting.RecruitingRoleMutationInput;
    await prisma.externalEffect.update({
      where: { id: f.context.effectId },
      data: { kind: "recruiting_role", request: input as Prisma.InputJsonValue },
    });
    const context = { ...f.context, sourceMessageId: f.message.id, effectRequest: input };
    return { ...f, input, context };
  }

  // Staging 11-10: the recruiter wrote "must speak Mandarin" while the round was still running; the
  // brief update citing it was refused three times because that message belonged to the next run.
  it("reads the original role message and structured grouping in the selected first brief page", async () => {
    const f = await roleRunFixture();
    const roleId = f.role.role.id;
    await prisma.thread.update({ where: { id: f.thread.id }, data: { activeRecruitingRoleId: roleId } });
    const result = {
      operation: "subset" as const, roleId, roleRevisionId: f.role.revision.id, criterion: "Restore rehearsal",
      members: [{ candidateKey: "one", name: "One" }], otherReviewed: [], unresolvedKeys: [],
      count: 1, populationCount: 1, complete: true,
    };
    const message = await createThreadMessage(prisma, {
      threadId: f.thread.id, role: "bot", botId, runId: f.run.id, blocks: [{ kind: "candidate_subset", result }],
    });
    const read = () => recruiting.listRecruitingCandidates(prisma, actor, { roleId }, undefined, true);
    expect((await read()).originalRoleReport).toMatchObject({
      references: { roleRevisionId: f.role.revision.id, publishedMessageId: message.id,
        roleChatLinks: { publishedReport: `/app/g/${f.group.id}?m=${message.id}` } },
      latestPublishedReport: { messageId: message.id, result },
    });
    expect((await recruiting.listRecruitingCandidates(prisma, actor, { roleId })).originalRoleReport).toBeUndefined();
    expect((await recruiting.listRecruitingCandidates(prisma, actor, { roleId, offset: 10 }, undefined, true))
      .originalRoleReport).toBeUndefined();
    await prisma.message.delete({ where: { id: message.id } });
    expect((await read()).originalRoleReport).toBeUndefined();
  });

  it("updates a saved role when the words it notes are in a message for the next run", async () => {
    const f = await roleMutationFixture();
    const quote = "Must speak Mandarin";
    await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "user",
      blocks: [{ kind: "text", text: `${quote}. The first two are not a fit.` }],
    });
    const input = {
      operation: "update",
      roleId: f.role.role.id,
      expectedRevision: 1,
      intent: { basis: "direct", quote },
      preferences: [quote],
      ideals: { people: [], companies: ["Ramp"], industries: [], backgrounds: [] },
    } as recruiting.RecruitingRoleMutationInput;
    await prisma.externalEffect.update({
      where: { id: f.context.effectId },
      data: { request: input as Prisma.InputJsonValue },
    });
    const result = await recruiting.executeRecruitingRoleMutation(
      prisma,
      actor,
      { ...f.context, effectRequest: input },
      input,
    );
    expect(result).toMatchObject({
      status: "saved",
      source: { anchor: { kind: "message", messageId: f.message.id } },
      // R5 (E30): the result says what the change does to the people already found.
      alreadyFound: recruiting.REQUIREMENT_CHANGE_PEOPLE_FACT,
      // Branch play 12-15: the agent's update saved preferences but dropped its ideals.
      workspace: { revision: { ideals: { companies: ["Ramp"] } } },
    });
  });

  // Staging 11-28: a role opened from the main chat shows the recruiter's message copied into its
  // conversation, then the request; the role's brief cited the copy, which is newer than the
  // main-chat message the run acts for, so every later update of that run was refused.
  it("updates a role opened from the main chat whose brief cites the recruiter's copied message", async () => {
    const globalGroup = await prisma.chatGroup.create({
      data: {
        id: `recruiting-global-${crypto.randomUUID()}`,
        spaceId,
        userId,
        name: "Kruit",
        members: { create: { botId } },
      },
    });
    const globalThread = await prisma.thread.create({
      data: { spaceId, userId, groupId: globalGroup.id },
    });
    const words = "Find a senior data engineer in Seattle with seven years";
    const asked = await createThreadMessage(prisma, {
      threadId: globalThread.id,
      role: "user",
      blocks: [{ kind: "text", text: words }],
    });
    const mainRun = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: globalThread.id,
        sourceMessageId: asked.id,
        trigger: "user",
        status: "completed",
      },
    });
    const roleGroup = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Senior Data Engineer", members: { create: { botId } } },
    });
    const roleThread = await prisma.thread.create({
      data: { spaceId, userId, groupId: roleGroup.id },
    });
    // The role opens with its conversation, citing the recruiter's message in the main chat.
    const opened = await prisma.$transaction((tx) =>
      recruiting.openRecruitingRoleInTransaction(tx, actor, {
        threadId: roleThread.id,
        title: "Senior Data Engineer",
        messageId: asked.id,
      }),
    );
    expect(opened.revision.sourceRefs).toMatchObject([
      { anchor: { kind: "message", messageId: asked.id } },
    ]);
    const copy = await createThreadMessage(prisma, {
      threadId: roleThread.id,
      role: "user",
      blocks: [{ kind: "text", text: words }],
      clientNonce: `role-start:${asked.id}`,
    });
    const request = "New role: Senior Data Engineer. The recruiter's message above is the request.";
    const echo = await createThreadMessage(prisma, {
      threadId: globalThread.id,
      role: "bot",
      botId,
      runId: mainRun.id,
      blocks: [{ kind: "bot_message_sent", toBotId: botId, toBotName: "Team", text: request }],
    });
    const delivery = await createThreadMessage(prisma, {
      threadId: roleThread.id,
      role: "user",
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: botId,
          fromBotName: "Kruit",
          text: request,
          intent: "request",
          returnToMessageId: echo.id,
          returnThreadId: globalThread.id,
        },
      ],
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: roleThread.id,
        sourceMessageId: delivery.id,
        trigger: "bot_message",
        status: "running",
      },
    });
    const context = { runId: run.id, sourceMessageId: delivery.id };
    const created = await mutateRole(prisma, actor, context, {
      operation: "revise",
      roleId: opened.role.id,
      expectedRevision: 1,
      title: "Senior Data Engineer",
      sourceRefs: [source(copy.id)],
      criteria: [{ ...roleInput().criteria[0]!, sourceRefs: [source(copy.id)] }],
      preferences: [],
      definitionQuestions: [],
      intent: { basis: "direct", quote: words },
    });
    // Provenance is the message this run acts for, as a structured fact.
    expect(created.source?.anchor).toMatchObject({ messageId: delivery.id });
    const updated = await mutateRole(prisma, actor, context, {
      operation: "update",
      roleId: created.workspace!.role.id,
      expectedRevision: 2,
      intent: { basis: "direct", quote: words },
      preferences: ["Seattle"],
    } as recruiting.RecruitingRoleMutationInput);
    expect(updated).toMatchObject({ status: "saved", workspace: { role: { revision: 3 } } });
    // A newer recruiter message saved by another run does not refuse this run's update.
    const later = await createThreadMessage(prisma, {
      threadId: roleThread.id,
      role: "user",
      blocks: [{ kind: "text", text: "Remote is fine" }],
    });
    // One live run per agent and conversation: the role's run steps aside while the later saves.
    await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
    const laterRun = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: roleThread.id,
        sourceMessageId: later.id,
        trigger: "user",
        status: "running",
      },
    });
    await mutateRole(prisma, actor, { runId: laterRun.id, sourceMessageId: later.id }, {
      operation: "update",
      roleId: created.workspace!.role.id,
      expectedRevision: 3,
      intent: { basis: "direct", quote: "Remote is fine" },
      preferences: ["Remote is fine"],
    } as recruiting.RecruitingRoleMutationInput);
    await prisma.run.update({ where: { id: laterRun.id }, data: { status: "completed" } });
    await prisma.run.update({ where: { id: run.id }, data: { status: "running" } });
    const accepted = await mutateRole(prisma, actor, context, {
      operation: "update",
      roleId: created.workspace!.role.id,
      expectedRevision: 4,
      intent: { basis: "direct", quote: words },
      preferences: ["Seattle"],
    } as recruiting.RecruitingRoleMutationInput);
    expect(accepted).toMatchObject({ status: "saved", workspace: { role: { revision: 5 } } });
    expect(accepted.workspace?.revision.preferences).toEqual(["Seattle"]);
    // A stale revision is a conflict that states the current one; nothing is overwritten.
    const stale = mutateRole(prisma, actor, context, {
      operation: "update",
      roleId: created.workspace!.role.id,
      expectedRevision: 2,
      intent: { basis: "direct", quote: words },
      preferences: ["Anywhere"],
    } as recruiting.RecruitingRoleMutationInput);
    await expect(stale).rejects.toThrow(recruiting.RecruitingConflictError);
    await expect(stale).rejects.toMatchObject({
      currentRevision: 5,
      message: "The role is at revision 5; this call named revision 2.",
    });
    const role = await prisma.recruitingRole.findUniqueOrThrow({
      where: { id: created.workspace!.role.id },
      include: { currentRevision: true },
    });
    expect(role.revision).toBe(5);
    expect(role.currentRevision.preferences).toEqual(["Seattle"]);
    expect(await prisma.recruitingRoleRevision.count({ where: { roleId: role.id } })).toBe(5);
  });

  it("admits group notes only for the run's own group conversation", async () => {
    const f = await roleRunFixture("Group notes fixture");
    await prisma.thread.update({
      where: { id: f.thread.id },
      data: { activeRecruitingRoleId: f.role.role.id },
    });
    const other = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Other room", members: { create: { botId } } },
    });
    const authorize = (groupId: string, extra: Partial<MemoryCommitRequest> = {}) =>
      prisma.$transaction((tx) =>
        recruiting.authorizeRunMemoryCommit(
          tx,
          {
            scope: "group",
            groupId,
            path: "NOTES.md",
            content: "Sourcer owns outreach",
            expectedRevision: 0,
            sourceRunId: f.run.id,
            sourceThreadId: f.thread.id,
            ...extra,
          },
          {
            operationId: "group-notes",
            traceId: "group-notes",
            spaceId,
            userId,
            botId,
            runId: f.run.id,
            signal: new AbortController().signal,
          },
        ),
      );
    await expect(authorize(f.group.id)).resolves.toBeUndefined();
    await expect(authorize(other.id)).rejects.toThrow(IsolationError);
    await expect(authorize(f.group.id, { botId })).rejects.toThrow(IsolationError);
  });

  it.each(["revise"] as const)(
    "atomically recovers native role %s after commit ACK loss without overriding newer human state",
    async () => {
      const f = await roleMutationFixture();
      const steering = await createThreadMessage(prisma, {
        threadId: f.thread.id,
        role: "user",
        blocks: [{ kind: "text", text: f.input.intent.quote }],
      });
      await prisma.run.update({ where: { id: f.run.id }, data: { sourceMessageId: steering.id } });
      f.context.sourceMessageId = steering.id;
      const lostAck = {
        $transaction: async (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          const result = await prisma.$transaction(callback);
          if (result && typeof result === "object" && "status" in result)
            throw new Error("simulated role commit ACK loss");
          return result;
        },
      } as unknown as PrismaClient;
      await expect(
        recruiting.executeRecruitingRoleMutation(lostAck, actor, f.context, f.input),
      ).rejects.toThrow("commit ACK loss");
      const effect = await prisma.externalEffect.findUniqueOrThrow({
        where: { id: f.context.effectId },
      });
      expect(effect.status).toBe("completed");
      const saved = effect.result as {
        status: string;
        roleId: string;
        roleRevisionId: string;
      };
      expect(Object.keys(saved).sort()).toEqual([
        "changed",
        "roleId",
        "roleRevisionId",
        "source",
        "status",
      ]);
      const savedRevision = await prisma.recruitingRoleRevision.findUniqueOrThrow({
        where: { id: saved.roleRevisionId },
      });
      const revisionCount = await prisma.recruitingRoleRevision.count({
        where: { roleId: saved.roleId },
      });
      const { sourceThreadId: _sourceThreadId, ...newDefinition } = roleInput(source(steering.id));
      const humanRevision = await recruiting.reviseRecruitingRole(prisma, actor, {
        ...newDefinition,
        roleId: saved.roleId,
        expectedRevision: savedRevision.revision,
        title: "New human revision",
      });
      const newer = await recruiting.createRecruitingRole(prisma, actor, {
        ...roleInput(source(f.message.id)),
        title: "New human choice",
        sourceThreadId: f.thread.id,
      });
      await prisma.run.update({
        where: { id: f.run.id },
        data: { status: "completed" },
      });
      const roleCount = await prisma.recruitingRole.count({
        where: { sourceThreadId: f.thread.id },
      });
      const restored = createDb(databaseUrl!);
      try {
        // The repeat answers from the role's own record, so it shows the recruiter's later edit.
        expect(
          await recruiting.executeRecruitingRoleMutation(
            restored.prisma,
            actor,
            f.context,
            f.input,
          ),
        ).toMatchObject({ status: "saved", workspace: humanRevision });
        expect(
          (
            await recruiting.getRecruitingWorkspace(restored.prisma, actor, {
              threadId: f.thread.id,
            })
          )?.role.id,
        ).toBe(newer.role.id);
        expect(
          await restored.prisma.recruitingRoleRevision.count({
            where: { roleId: saved.roleId },
          }),
        ).toBe(revisionCount + 1);
        expect(
          (
            await restored.prisma.recruitingRole.findUniqueOrThrow({
              where: { id: saved.roleId },
            })
          ).currentRevisionId,
        ).toBe(humanRevision.revision.id);
        expect(
          await restored.prisma.recruitingRole.count({ where: { sourceThreadId: f.thread.id } }),
        ).toBe(roleCount);
        expect(
          await restored.prisma.event.count({
            where: {
              runId: f.run.id,
              type: "effect.recorded",
              payload: { path: ["effectId"], equals: f.context.effectId },
            },
          }),
        ).toBe(1);
        expect(
          (
            await restored.prisma.externalEffect.findUniqueOrThrow({
              where: { id: f.context.effectId },
            })
          ).result,
        ).toEqual(saved);
      } finally {
        await restored.prisma.$disconnect();
        await restored.pool.end();
      }
    },
  );

  it("leaves the role archived when a stopped restore already read its revision", async () => {
    const { role, group } = await roleRunFixture("Archive this role");
    const { run } = await roleRunFixture("Restore the archived role");
    const { id: roleId, revision } = role.role;
    const archived = await recruiting.setRecruitingRoleArchived(prisma, actor, {
      operation: "archive", roleId, expectedRevision: revision,
    });
    const restore = (runId: string) => recruiting.setRecruitingRoleArchived(prisma, actor, {
      operation: "unarchive", roleId, expectedRevision: archived.role.revision,
    }, { runId, threadId: run.threadId, botId: run.botId });
    await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
    await expect(restore(run.id)).rejects.toBeInstanceOf(IsolationError);
    expect((await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } })).archivedAt).not.toBeNull();
    const chat = () => prisma.chatGroup.findUniqueOrThrow({ where: { id: group.id } });
    expect((await chat()).archivedAt).not.toBeNull();
    const next = await prisma.run.create({
      data: { spaceId, userId, botId, threadId: run.threadId, status: "running", trigger: "user" },
    });
    await restore(next.id);
    expect((await chat()).archivedAt).toBeNull();
  });

  it("records whether each archive and unarchive actually changed the role", async () => {
    const quote = "Archive this role, then restore it.";
    const f = await roleRunFixture(quote);
    for (const operation of ["archive", "unarchive"] as const) {
      for (const expected of [true, false]) {
        const result = await mutateRole(
          prisma,
          actor,
          { runId: f.run.id, sourceMessageId: f.message.id },
          {
            operation,
            roleId: f.role.role.id,
            expectedRevision: f.role.role.revision,
            intent: { basis: "direct", quote },
          },
        );
        expect(result).toMatchObject({ status: "saved", changed: expected });
      }
    }
    const events = await prisma.event.findMany({
      where: {
        runId: f.run.id,
        type: "effect.recorded",
        payload: { path: ["tool"], equals: "recruiting_role" },
      },
      orderBy: { seq: "asc" },
      select: { payload: true },
    });
    expect(events.map((e) => (e.payload as { changed: boolean }).changed)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    for (const event of events) {
      const { effectId, changed } = event.payload as { effectId: string; changed: boolean };
      const effect = await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } });
      expect(effect.result).toMatchObject({ changed });
    }
  });

  it.each(["bind", "clear", "inferred"] as const)(
    "replays a completed native %s without changing a later human binding",
    async (kind) => {
      const f = await roleMutationFixture();
      const input: recruiting.RecruitingRoleMutationInput =
        kind === "inferred"
          ? { ...f.input, intent: { ...f.input.intent, basis: "inferred" } }
          : {
              operation: "bind",
              roleId: kind === "clear" ? null : f.role.role.id,
              intent: f.input.intent,
            };
      const context = { ...f.context, effectRequest: input };
      await prisma.externalEffect.update({
        where: { id: context.effectId },
        data: { request: input as Prisma.InputJsonValue },
      });
      const saved = await recruiting.executeRecruitingRoleMutation(prisma, actor, context, input);
      expect(saved).toMatchObject(
        kind === "inferred"
          ? { status: "needs_clarification", changed: false }
          : { status: "saved", changed: kind === "clear" },
      );
      const newer = await recruiting.createRecruitingRole(prisma, actor, {
        ...roleInput(source(f.message.id)),
        sourceThreadId: f.thread.id,
        title: "Later human role",
      });
      await prisma.run.update({
        where: { id: f.run.id },
        data: { status: "completed" },
      });
      expect(await recruiting.executeRecruitingRoleMutation(prisma, actor, context, input)).toEqual(
        saved,
      );
      expect(
        (await recruiting.getRecruitingWorkspace(prisma, actor, { threadId: f.thread.id }))?.role
          .id,
      ).toBe(newer.role.id);
      expect(
        (await prisma.externalEffect.findUniqueOrThrow({ where: { id: context.effectId } })).result,
      ).toEqual(roleSaveReceipt(saved));
      expect(
        await prisma.event.count({
          where: {
            runId: f.run.id,
            type: "effect.recorded",
            payload: { path: ["effectId"], equals: context.effectId },
          },
        }),
      ).toBe(1);
    },
  );

  it.each(["receipt", "event"] as const)(
    "rolls back the role domain when native %s persistence fails",
    async (boundary) => {
      const f = await roleMutationFixture();
      const before = await prisma.recruitingRole.count();
      const failing = {
        $transaction: (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          prisma.$transaction((tx) =>
            callback(
              new Proxy(tx, {
                get(target, key) {
                  if (key === "externalEffect" && boundary === "receipt")
                    return { ...target.externalEffect, updateMany: async () => ({ count: 0 }) };
                  if (key === "event" && boundary === "event")
                    return {
                      ...target.event,
                      create: async () => {
                        throw new Error("role receipt event failed");
                      },
                    };
                  return Reflect.get(target, key);
                },
              }),
            ),
          ),
      } as unknown as PrismaClient;
      await expect(
        recruiting.executeRecruitingRoleMutation(failing, actor, f.context, f.input),
      ).rejects.toThrow();
      expect(await prisma.recruitingRole.count()).toBe(before);
      expect(
        (await recruiting.getRecruitingWorkspace(prisma, actor, { threadId: f.thread.id }))?.role
          .id,
      ).toBe(f.role.role.id);
      expect(
        (await prisma.externalEffect.findUniqueOrThrow({ where: { id: f.context.effectId } }))
          .status,
      ).toBe("executing");
    },
  );

  it("rejects native role identity and request mismatches and revalidates completed source ACL", async () => {
    const f = await roleMutationFixture();
    for (const change of [
      { effectId: "missing-effect" },
      { threadId: "other-thread" },
      { botId: "other-bot" },
      { effectRequest: { ...f.input, title: "Changed request" } },
    ])
      await expect(
        recruiting.executeRecruitingRoleMutation(
          prisma,
          actor,
          { ...f.context, ...change },
          f.input,
        ),
      ).rejects.toThrow(IsolationError);
    await expect(
      recruiting.executeRecruitingRoleMutation(
        prisma,
        { ...actor, userId: otherUserId },
        f.context,
        f.input,
      ),
    ).rejects.toThrow(IsolationError);
    await prisma.run.update({ where: { id: f.run.id }, data: { status: "cancelled" } });
    await expect(
      recruiting.executeRecruitingRoleMutation(prisma, actor, f.context, f.input),
    ).rejects.toThrow(IsolationError);
    await prisma.run.update({
      where: { id: f.run.id },
      data: { status: "running" },
    });
    const saved = await recruiting.executeRecruitingRoleMutation(prisma, actor, f.context, f.input);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: f.context.effectId } })).result,
    ).toEqual(roleSaveReceipt(saved));
  });

  async function pauseFixture() {
    const f = await roleRunFixture();
    const actions = ["Employment history", "Personal code"].map((label, index) => ({
      id: `choice-${index + 1}`,
      label,
    }));
    const pause: recruiting.PauseRunForInput = {
      spaceId,
      threadId: f.thread.id,
      botId,
      runId: f.run.id,
      blocks: [
        { kind: "ask", text: "Which evidence should be verified?", actions, status: "pending" },
      ],
      offeredActions: actions,
    };
    return { ...f, pause };
  }
  it("returns new-role supplied facts before background photo work and eventually projects Contacts", async () => {
    await prisma.member.create({
      data: {
        id: `media-member-${suffix}`,
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await prisma.spaceMember.create({
      data: {
        id: `media-space-member-${suffix}`,
        organizationId,
        spaceId,
        userId,
        createdAt: new Date(),
      },
    });
    const sourceBot = await prisma.bot.create({
      data: { spaceId, userId, name: "New role assistant", color: "blue" },
    });
    const botId = sourceBot.id;
    const thread = await prisma.thread.create({ data: { spaceId, userId, botId } });
    const message = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [
        { kind: "text", text: "Find engineers for a new role using supplied profile facts." },
      ],
    });
    const ref = { ...source(message.id), readAt: new Date().toISOString() };
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      ...roleInput(ref),
      sourceThreadId: thread.id,
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: thread.id,
        sourceMessageId: message.id,
        status: "running",
        trigger: "user",
        initialRecruitingRoleRevisionId: role.revision.id,
      },
    });
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "People search",
        transport: "http",
        slug: `ingest-${suffix}`,
        endpoint: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa",
      },
    });
    const slug = `new-media-${suffix}`;
    const photo = "https://media.licdn.com/dms/image/v2/A/profile-displayphoto-shrink_200_200/0/1";
    const original = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            results: [
              {
                url: `https://www.linkedin.com/in/${slug}`,
                image: photo,
                entities: [
                  {
                    properties: {
                      name: "New supplied person",
                      email: "supplied@example.test",
                      github_url: "https://github.com/supplied-person",
                      website_url: "https://portfolio.example.test/",
                      stackoverflow_url: "https://stackoverflow.com/users/123/supplied",
                      workHistory: [
                        {
                          title: "Engineer",
                          company: {
                            name: "Supplied Employer",
                            website: "https://employer.example.test/",
                            logo_url: "https://images.example.test/employer.png",
                          },
                          dates: { from: "2021-02" },
                        },
                      ],
                      educationHistory: [
                        {
                          degree: "BSc",
                          institution: {
                            name: "Supplied School",
                            website: "https://school.example.test/",
                            logo_url: "https://images.example.test/school.png",
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              {
                url: `https://www.linkedin.com/in/${slug}-unknown`,
                entities: [{ properties: { name: "Valid person with absent media" } }],
              },
            ],
          }),
        },
      ],
    };
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "mcp",
        status: "completed",
        idempotencyKey: `source-media-${suffix}`,
        request: boundDirectApprovalRequest(
          {
            connectorId: "mcp",
            resourceId: server.id,
            resourceRevision: server.revision,
            toolName: "web_search_advanced_exa",
          },
          { query: "engineers" },
          "__rakazoCatalogTool",
        ) as Prisma.InputJsonValue,
        result: original,
      },
    });
    const input = { operation: "save_search" as const, expectedRoleRevision: 1 };
    const saving = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "recruiting_research",
        status: "executing",
        idempotencyKey: `save-media-${suffix}`,
        request: input,
      },
    });
    const files: Uint8Array[] = [];
    let releasePhoto!: () => void;
    let photoStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      photoStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releasePhoto = resolve;
    });
    const fetchPhoto = vi.fn(async () => {
      photoStarted();
      await release;
      return Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>',
      );
    });
    sourceQueries = [];
    const response = await saveRecruitingPeopleSearch(
      {
        prisma,
        artifacts: {
          put: async ({ bytes }: { bytes: Uint8Array }) => {
            files.push(bytes);
            return { id: `media-${suffix}` };
          },
        },
      } as never,
      {
        actor,
        sourceMessageId: message.id,
        runId: run.id,
        effectId: saving.id,
        effectRequest: input,
      },
      input,
      {
        userId,
        spaceId,
        botId,
        runId: run.id,
        operationId: run.id,
        traceId: run.id,
        signal: new AbortController().signal,
      },
      effect.id,
    );
    const responseQueries = sourceQueries;
    sourceQueries = undefined;
    expect(responseQueries.join("\n")).not.toContain("recruiting_saved_profiles");
    expect(responseQueries.join("\n")).not.toContain("recruiting_profile_projection");
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(JSON.stringify(response)).not.toContain("_profile");
    expect(
      await prisma.recruitingSavedProfile.count({
        where: { ownerUserId: userId, spaceId, personKey: `linkedin:/in/${slug}` },
      }),
    ).toBe(0);
    const immediate = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: role.role.id,
    });
    expect(
      immediate.items.find((item) => item.candidateKey === `linkedin:/in/${slug}`)?.savedProfile,
    ).toMatchObject({
      profileImageUrl: photo,
      email: "supplied@example.test",
      githubUrl: "https://github.com/supplied-person",
      experience: [{ company_logo_url: "https://images.example.test/employer.png" }],
      education: [{ school_logo_url: "https://images.example.test/school.png" }],
    });
    // The receipt names who it saved; each person's profile facts and reason are on their own row.
    const receipt = (await prisma.externalEffect.findUniqueOrThrow({ where: { id: saving.id } }))
      .result as { candidateRows: Array<Record<string, unknown>> };
    const occurrence = await prisma.recruitingCandidateOccurrence.findFirstOrThrow({
      where: { pageId: saving.id, candidateKey: `linkedin:/in/${slug}` },
    });
    const entry = receipt.candidateRows.find((row) => row.candidateKey === `linkedin:/in/${slug}`)!;
    expect(Object.keys(entry).sort()).toEqual(["alreadyInPool", "candidateKey", "rowIndex"]);
    expect(occurrence.profileFacts).toBeTruthy();
    expect(occurrence.profileSourceEffectId).toBe(effect.id);
    expect(occurrence.shown).toHaveProperty("snippet");
    // A row saved before these columns gets them once from its save's result, which then held
    // the whole row.
    const saved = new Map(
      (await prisma.recruitingCandidateOccurrence.findMany({ where: { pageId: saving.id } })).map(
        (row) => [row.rowIndex, row],
      ),
    );
    await prisma.externalEffect.update({
      where: { id: saving.id },
      data: {
        result: {
          ...receipt,
          candidateRows: receipt.candidateRows.map((row) => {
            const own = saved.get(row.rowIndex as number)!;
            return {
              ...row,
              ...(own.shown as object),
              reason: own.reason,
              email: own.email,
              _profile: own.profileFacts,
              _profileSourceEffectId: own.profileSourceEffectId,
            };
          }),
        } as never,
      },
    });
    await prisma.recruitingCandidateOccurrence.updateMany({
      where: { pageId: saving.id },
      data: {
        profileFacts: PrismaSql.DbNull,
        reason: null,
        profileSourceEffectId: null,
        email: null,
        shown: PrismaSql.DbNull,
      },
    });
    const backfill = await readFile(
      new URL(
        "../../db/prisma/migrations/20261129220000_candidate_occurrence_saved_row_facts/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const shownBackfill = await readFile(
      new URL(
        "../../db/prisma/migrations/20261129230000_candidate_occurrence_shown/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of `${backfill}\n${shownBackfill}`.split(/;\s*$/m))
      if (statement.replace(/^\s*--.*$/gm, "").trim()) await prisma.$executeRawUnsafe(statement);
    expect(
      await prisma.recruitingCandidateOccurrence.findFirstOrThrow({
        where: { pageId: saving.id, candidateKey: `linkedin:/in/${slug}` },
        select: {
          profileFacts: true,
          reason: true,
          profileSourceEffectId: true,
          email: true,
          shown: true,
        },
      }),
    ).toEqual({
      shown: occurrence.shown,
      profileFacts: occurrence.profileFacts,
      reason: occurrence.reason,
      profileSourceEffectId: occurrence.profileSourceEffectId,
      email: occurrence.email,
    });
    const displayed = immediate.items.find((item) => item.candidateKey === `linkedin:/in/${slug}`)!;
    // The list carries the report saved with the row; it never re-reads the saved page.
    const snapshotRows = JSON.parse(Buffer.from(files[0]!).toString("utf8")).rows.map(
      (item: { row: unknown }) => item.row,
    );
    expect(displayed.latestSource?.report).toEqual(
      projectRecruitingCandidateReport(snapshotRows[displayed.latestSource!.rowIndex]),
    );
    expect(displayed.latestSource?.report?.fields.length).toBeGreaterThan(0);
    const notify = vi.fn();
    const projection = projectRecruitingCandidateProfiles(
      { prisma, events: { notify, wakeSessions: vi.fn(async () => {}) } },
      { pageEffectId: saving.id },
      fetchPhoto,
    );
    await Promise.race([
      started,
      projection.then(() => {
        throw new Error("Projection returned without requesting its supplied photo");
      }),
    ]);
    expect(fetchPhoto).toHaveBeenCalledExactlyOnceWith(photo);
    const pending = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: role.role.id,
    });
    expect(
      pending.items.find((item) => item.candidateKey === `linkedin:/in/${slug}`)?.savedProfile
        ?.profileImageUrl,
    ).toBe(photo);
    releasePhoto();
    await projection;
    expect(notify).toHaveBeenCalled();
    const records = await prisma.recruitingSavedProfile.findMany({
      where: { ownerUserId: userId, spaceId, personKey: { startsWith: `linkedin:/in/${slug}` } },
    });
    const full = records.find((item) => item.personKey === `linkedin:/in/${slug}`)!;
    expect(full.sourceEffectId).toBe(effect.id);
    const retained = await recruiting.saveRecruitingSavedProfile(prisma, actor, run.id, {
      personKey: full.personKey,
      provider: "old_lookup",
      sourceEffectId: effect.id,
      fetchedAt: new Date(full.fetchedAt.getTime() - 1000),
      profile: { headline: "Older result", profileImageUrl: null, experience: [], education: [] },
    });
    expect(retained.profileImageUrl).toMatch(/^data:image\/webp;base64,/);
    expect(retained.email).toBe("supplied@example.test");
    // Concurrent lookups add independent source facts without dropping the search history.
    const time = new Date(full.fetchedAt.getTime() + 1000);
    await Promise.all(["first project", "second project"].map(value =>
      recruiting.saveRecruitingSavedProfile(prisma, actor, run.id, {
        personKey: full.personKey, provider: "people_search", sourceEffectId: effect.id,
        fetchedAt: time,
        profile: { headline: "Updated", profileImageUrl: null, experience: [], education: [],
          profileEvidence: [{ section: "projects", value, sourceUrls: ["https://example.test/bio"] }] },
      }),
    ));
    const updated = (await recruiting.listRecruitingSavedProfiles(prisma, actor, [full.personKey])).get(full.personKey);
    expect(updated?.profileEvidence?.map(entry => entry.value).sort()).toEqual(["first project", "second project"]);
    expect(updated?.headline).toBe("Updated");
    expect(updated?.education).toEqual(retained.education);
    expect(updated?.experience).toEqual(retained.experience);
    // A later save without a section read keeps the sections already read.
    for (const [offset, statedSections] of [[2000, ["publications"]], [3000, undefined]] as const)
      await recruiting.saveRecruitingSavedProfile(prisma, actor, run.id, {
        personKey: full.personKey, provider: "people_search", sourceEffectId: effect.id,
        fetchedAt: new Date(full.fetchedAt.getTime() + offset),
        profile: { headline: "Updated", profileImageUrl: null, experience: [], education: [],
          ...(statedSections ? { statedSections: [...statedSections] } : {}) },
      });
    const sources = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: role.role.id,
      candidateKey: full.personKey,
    });
    expect(sources.savedProfile).toMatchObject({
      statedSections: expect.arrayContaining(["publications"]),
      education: retained.education,
      profileEvidence: expect.arrayContaining([expect.objectContaining({ value: "first project" })]),
    });


    expect(full.profile).toMatchObject({
      profileImageUrl: expect.stringMatching(/^data:image\/webp;base64,/),
      email: "supplied@example.test",
      githubUrl: "https://github.com/supplied-person",
      websiteUrl: "https://portfolio.example.test/",
      stackOverflowUrl: "https://stackoverflow.com/users/123/supplied",
      experience: [
        {
          company_name: "Supplied Employer",
          company_logo_url: "https://images.example.test/employer.png",
          company_url: "https://employer.example.test/",
        },
      ],
      education: [
        {
          school_name: "Supplied School",
          school_logo_url: "https://images.example.test/school.png",
          school_url: "https://school.example.test/",
        },
      ],
    });
    // Read for every section, with nothing stated: marked read so it is not read again.
    expect(records.find((item) => item.personKey.endsWith("-unknown"))!.profile).toEqual({
      statedSections: expect.arrayContaining(["publications"]),
      headline: null,
      profileImageUrl: null,
      experience: [],
      education: [],
      email: null,
      githubUrl: null,
      websiteUrl: null,
      stackOverflowUrl: null,
    });
    const contacts = await listBuilt(prisma, actor, {
      filters: { roleIds: [role.role.id] },
    });
    const person = contacts.items.find((item) => item.personKey === full.personKey)!;
    expect(person).toMatchObject({
      email: "supplied@example.test",
      linkedinUrl: `https://www.linkedin.com/in/${slug}`,
      profileImageUrl: expect.stringMatching(/^data:image\/webp;base64,/),
      companyLogoUrl: "https://images.example.test/employer.png",
      schoolLogoUrl: "https://images.example.test/school.png",
      savedProfile: { githubUrl: "https://github.com/supplied-person" },
    });
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).result,
    ).toEqual(original);
    expect(
      JSON.parse(Buffer.from(files[0]!).toString()).rows[0].row._profile_image_source_url,
    ).toBe(photo);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: saving.id } })).status,
    ).toBe("completed");
    // A durable retry may outlive access: no projection or publication after membership is removed.
    const completionKey = `recruiting-profile-project:${saving.id}:${(await prisma.recruitingCandidatePage.findUniqueOrThrow({ where: { effectId: saving.id } })).artifactHash}`;
    await prisma.externalEffect.delete({ where: { idempotencyKey: completionKey } });
    await prisma.spaceMember.delete({ where: { id: `media-space-member-${suffix}` } });
    const beforeRevocationRetry = await prisma.recruitingSavedProfile.findUniqueOrThrow({
      where: { id: full.id },
    });
    const revokedFetch = vi.fn();
    const revokedNotify = vi.fn();
    const revokedWake = vi.fn(async () => {});
    await projectRecruitingCandidateProfiles(
      { prisma, events: { notify: revokedNotify, wakeSessions: revokedWake } },
      { pageEffectId: saving.id },
      revokedFetch,
    );
    expect(revokedFetch).not.toHaveBeenCalled();
    expect(revokedNotify).not.toHaveBeenCalled();
    expect(revokedWake).not.toHaveBeenCalled();
    expect(
      await prisma.recruitingSavedProfile.findUniqueOrThrow({ where: { id: full.id } }),
    ).toEqual(beforeRevocationRetry);
    expect(await prisma.externalEffect.count({ where: { idempotencyKey: completionKey } })).toBe(0);
    await prisma.spaceMember.create({
      data: {
        id: `media-space-member-${suffix}`,
        organizationId,
        spaceId,
        userId,
        createdAt: new Date(),
      },
    });
  });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    db.pool.on("connect", (client) => {
      const query = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const statement = args[0] as string | { text?: string };
        const text = typeof statement === "string" ? statement : statement.text;
        if (text) sourceQueries?.push(text);
        return Reflect.apply(query, client, args);
      }) as typeof client.query;
    });
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Owner", email: `${userId}@example.test` },
        { id: otherUserId, name: "Other", email: `${otherUserId}@example.test` },
      ],
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Synthetic test",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Space" },
        { id: otherSpaceId, organizationId, name: "Other" },
      ],
    });
    const bot = await prisma.bot.create({ data: { spaceId, userId, name: "Main", color: "blue" } });
    botId = bot.id;
    const otherBot = await prisma.bot.create({
      data: { spaceId, userId: otherUserId, name: "Other", color: "blue" },
    });
    const wrongSpaceBot = await prisma.bot.create({
      data: { spaceId: otherSpaceId, userId, name: "Other space", color: "blue" },
    });
    threadId = (await prisma.thread.create({ data: { spaceId, userId, botId } })).id;
    otherThreadId = (
      await prisma.thread.create({ data: { spaceId, userId: otherUserId, botId: otherBot.id } })
    ).id;
    wrongSpaceThreadId = (
      await prisma.thread.create({
        data: { spaceId: otherSpaceId, userId, botId: wrongSpaceBot.id },
      })
    ).id;
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId: otherUserId, name: "Other group" },
    });
    wrongGroupThreadId = (
      await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } })
    ).id;
    messageId = (
      await prisma.message.create({
        data: {
          threadId,
          seq: 0,
          role: "user",
          blocks: [{ kind: "text", text: "At least seven years" }],
        },
      })
    ).id;
    otherMessageId = (
      await prisma.message.create({
        data: {
          threadId: otherThreadId,
          seq: 0,
          role: "user",
          blocks: [{ kind: "text", text: "Private unrelated source" }],
        },
      })
    ).id;
    runId = (
      await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId,
          status: "running",
          trigger: "user",
        },
      })
    ).id;
    wrongRunId = (
      await prisma.run.create({
        data: {
          spaceId,
          userId: otherUserId,
          botId: otherBot.id,
          threadId: otherThreadId,
          status: "running",
          trigger: "user",
        },
      })
    ).id;
    const artifact = {
      name: "Source",
      mimeType: "text/plain",
      hash,
      storageKey: `test-${suffix}`,
      size: 1,
    };
    artifactId = (
      await prisma.artifact.create({ data: { ...artifact, spaceId, userId, botId, runId } })
    ).id;
    wrongChatArtifactId = (
      await prisma.artifact.create({ data: { ...artifact, spaceId, userId, botId: otherBot.id } })
    ).id;
    otherArtifactId = (
      await prisma.artifact.create({
        data: { ...artifact, spaceId, userId: otherUserId, botId: otherBot.id },
      })
    ).id;
    unrelatedArtifactId = (
      await prisma.artifact.create({
        data: { ...artifact, spaceId: otherSpaceId, userId, botId: wrongSpaceBot.id },
      })
    ).id;
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.recruitingReply.deleteMany({
      where: { effect: { spaceId: { in: [spaceId, otherSpaceId] } } },
    });
    await prisma.recruitingCrmImport.deleteMany({
      where: { effect: { spaceId: { in: [spaceId, otherSpaceId] } } },
    });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });
  it("keeps a native interactive transaction open beyond five seconds", async () => {
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_sleep(5.1)`;
      return tx.$queryRaw<{ alive: number }[]>`SELECT 1::int AS alive`;
    });
    expect(rows).toEqual([{ alive: 1 }]);
  }, 15_000);
  it("creates an independent identity, revision one and thread binding atomically", async () => {
    expect(recruiting.createRecruitingRole).toBeTypeOf("function");
    const first = await recruiting.createRecruitingRole(prisma, actor, roleInput());
    firstRoleId = first.role.id;
    firstRevisionId = first.revision.id;
    expect(first.role).toMatchObject({ revision: 1, currentRevisionId: first.revision.id });
    expect(first.revision.sourceRefs).toEqual([source()]);
    expect(await recruiting.getRecruitingWorkspace(prisma, actor, { threadId })).toEqual({
      ...first,
      crmTarget: null,
    });
    const second = await recruiting.createRecruitingRole(prisma, actor, roleInput());
    expect(second.role.id).not.toBe(firstRoleId);
    expect(await recruiting.getRecruitingWorkspace(prisma, actor, { threadId })).toEqual({
      ...second,
      crmTarget: null,
    });
    expect(
      await recruiting.bindRecruitingRole(prisma, actor, { threadId, roleId: firstRoleId }),
    ).toEqual(first);
  });
  it("reads many role conversations in a fixed number of statements, each answered as one read would", async () => {
    const spare = await prisma.bot.create({ data: { spaceId, userId, name: "Spare", color: "blue" } });
    const roleless = (await prisma.thread.create({ data: { spaceId, userId, botId: spare.id } })).id;
    const ids = [threadId, roleless, otherThreadId, wrongSpaceThreadId, wrongGroupThreadId];
    const single = await Promise.all(
      ids.map((id) =>
        recruiting.getRecruitingWorkspace(prisma, actor, { threadId: id }).catch((error) => error),
      ),
    );
    const count = async (threadIds: string[]) => {
      sourceQueries = [];
      const answers = await recruiting.getRecruitingWorkspaces(prisma, actor, threadIds);
      const statements = sourceQueries.length;
      sourceQueries = undefined;
      return { answers, statements };
    };
    const { answers, statements } = await count(ids);
    for (const [index, id] of ids.entries()) {
      const expected = single[index];
      if (expected instanceof Error) expect(answers.get(id)).toBeInstanceOf(expected.constructor);
      else expect(answers.get(id)).toEqual(expected);
    }
    expect(single[0]).toMatchObject({ role: { id: firstRoleId } });
    expect(single[1]).toBeNull();
    // One statement per table, however many conversations: BEGIN, threads, their owners (bots,
    // groups), roles, CRM links, revisions, COMMIT. The one-conversation read is about ten each.
    expect(statements).toBeLessThanOrEqual(10);
    await prisma.thread.delete({ where: { id: roleless } });
    await prisma.bot.delete({ where: { id: spare.id } });
  });
  it("CAS appends one immutable revision and changes the current pointer together", async () => {
    const { sourceThreadId: _, ...input } = roleInput();
    const settled = await Promise.allSettled([
      recruiting.reviseRecruitingRole(prisma, actor, {
        ...input,
        roleId: firstRoleId,
        expectedRevision: 1,
        title: "Revision A",
      }),
      recruiting.reviseRecruitingRole(prisma, actor, {
        ...input,
        roleId: firstRoleId,
        expectedRevision: 1,
        title: "Revision B",
      }),
    ]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(
      recruiting.RecruitingConflictError,
    );
    const workspace = await recruiting.getRecruitingWorkspace(prisma, actor, { threadId });
    expect(workspace?.role.revision).toBe(2);
    expect(workspace?.revision.id).toBe(workspace?.role.currentRevisionId);
    expect(await prisma.recruitingRoleRevision.count({ where: { roleId: firstRoleId } })).toBe(2);
    await expect(
      prisma.recruitingRoleRevision.update({
        where: { id: firstRevisionId },
        data: { preferences: ["Changed"] },
      }),
    ).rejects.toThrow();
  });
  it("rejects owner, space, native thread/group and source message boundaries without writing", async () => {
    const { sourceThreadId: _, ...revision } = roleInput();
    const before = await prisma.recruitingRole.count({ where: { spaceId } });
    for (const foreignActor of [
      { ...actor, userId: otherUserId },
      { ...actor, spaceId: otherSpaceId },
    ]) {
      await expect(
        recruiting.reviseRecruitingRole(prisma, foreignActor, {
          ...revision,
          roleId: firstRoleId,
          expectedRevision: 2,
        }),
      ).rejects.toThrow("Resource not found");
      await expect(
        recruiting.listRecruitingResearch(prisma, foreignActor, { roleId: firstRoleId }),
      ).rejects.toThrow("Resource not found");
    }
    for (const id of [otherThreadId, wrongSpaceThreadId, wrongGroupThreadId]) {
      await expect(
        recruiting.createRecruitingRole(prisma, actor, { ...roleInput(), sourceThreadId: id }),
      ).rejects.toThrow("Resource not found");
      await expect(
        recruiting.bindRecruitingRole(prisma, actor, { threadId: id, roleId: firstRoleId }),
      ).rejects.toThrow("Resource not found");
      await expect(
        recruiting.getRecruitingWorkspace(prisma, actor, { threadId: id }),
      ).rejects.toThrow("Resource not found");
    }
    await expect(
      recruiting.createRecruitingRole(prisma, actor, roleInput(source(otherMessageId))),
    ).rejects.toThrow("Resource not found");
    expect(await prisma.recruitingRole.count({ where: { spaceId } })).toBe(before);
  });
  // 2026-10-26: a role from a sent link failed on the model's copy of its page reference. The role
  // exists from its conversation's opening, so a brief that fails a check refuses only this save.
  it("fills a link role's page reference from its records and names a brief's failed check", async () => {
    const f = await roleMutationFixture();
    if (f.input.operation !== "revise") throw new Error("fixture is not a revise");
    const page = f.input.sourceRefs[0]!;
    if (page.anchor.kind !== "artifact") throw new Error("fixture page is a file");
    const copied = {
      ...page,
      url: `${page.url}/`,
      readAt: "2026-10-16T00:00:00.000Z",
      anchor: {
        kind: "artifact",
        artifact: { ...page.anchor.artifact, sha256: "b".repeat(64) },
        locator: "page",
      },
    };
    const input = await recruiting.fillRecruitingRoleArgs(
      prisma,
      actor,
      { threadId: f.thread.id },
      {
        ...f.input,
        sourceRefs: [copied],
        criteria: [{ ...f.input.criteria[0]!, sourceRefs: [copied] }],
        brief: {
          fields: [
            {
              key: "location",
              value: null,
              origin: "jd",
              state: "known",
              sourceRefIds: ["role-material"],
            },
          ],
          searchFilters: [],
          questions: [],
          rules: [],
        },
      },
    );
    expect(input.sourceRefs).toEqual([page]);
    expect((input.brief as { rules: unknown[] }).rules).toEqual([
      { criterionId: "experience", origin: "jd", effect: "reject", sourceRefIds: [page.id] },
    ]);
    await prisma.externalEffect.update({
      where: { id: f.context.effectId },
      data: { request: input as Prisma.InputJsonValue },
    });
    await expect(
      recruiting.executeRecruitingRoleMutation(
        prisma,
        actor,
        { ...f.context, effectRequest: input },
        input as recruiting.RecruitingRoleMutationInput,
      ),
    ).rejects.toThrow("Known brief facts require a value.");
    expect(
      (await prisma.recruitingRole.findUniqueOrThrow({ where: { id: f.role.role.id } })).revision,
    ).toBe(1);
  });

  it("names the check a page reference failed and still refuses a file outside the account", async () => {
    const f = await roleMutationFixture();
    if (f.input.operation !== "revise") throw new Error("fixture is not a revise");
    const page = f.input.sourceRefs[0]!;
    if (page.anchor.kind !== "artifact") throw new Error("fixture page is a file");
    const stale = {
      ...f.input,
      sourceRefs: [
        {
          ...page,
          anchor: { ...page.anchor, artifact: { ...page.anchor.artifact, sha256: "b".repeat(64) } },
        },
      ],
      criteria: [],
    } as recruiting.RecruitingRoleMutationInput;
    await prisma.externalEffect.update({
      where: { id: f.context.effectId },
      data: { request: stale as Prisma.InputJsonValue },
    });
    await expect(
      recruiting.executeRecruitingRoleMutation(
        prisma,
        actor,
        { ...f.context, effectRequest: stale },
        stale,
      ),
    ).rejects.toThrow(/sha256 is not this file's fingerprint/);
    const foreign = await recruiting.fillRecruitingRoleArgs(
      prisma,
      actor,
      { threadId: f.thread.id },
      {
        ...f.input,
        sourceRefs: [
          {
            ...page,
            anchor: {
              ...page.anchor,
              artifact: { artifactId: "someone-else", sha256: "c".repeat(64) },
            },
          },
        ],
        criteria: [],
      },
    );
    expect(JSON.stringify(foreign)).toContain("c".repeat(64));
    await prisma.externalEffect.update({
      where: { id: f.context.effectId },
      data: { request: foreign as Prisma.InputJsonValue },
    });
    const refused = recruiting.executeRecruitingRoleMutation(
      prisma,
      actor,
      { ...f.context, effectRequest: foreign },
      foreign as recruiting.RecruitingRoleMutationInput,
    );
    await expect(refused).rejects.toThrow(IsolationError);
    await expect(refused).rejects.not.toBeInstanceOf(recruiting.RecruitingSourceCheckError);
  });

  it("checks exact Artifact owner, space, chat association and hash before persisting references", async () => {
    const artifactSource = (id: string, sha256 = hash): RecruitingSourceRef => ({
      ...source(),
      anchor: { kind: "artifact", artifact: { artifactId: id, sha256 }, locator: "line:1" },
    });
    for (const ref of [
      artifactSource(otherArtifactId),
      artifactSource(unrelatedArtifactId),
      artifactSource(wrongChatArtifactId),
    ]) {
      await expect(recruiting.createRecruitingRole(prisma, actor, roleInput(ref))).rejects.toThrow(
        "Resource not found",
      );
    }
    // The actor's own file with a wrong fingerprint is refused with the check to fix.
    await expect(
      recruiting.createRecruitingRole(
        prisma,
        actor,
        roleInput(artifactSource(artifactId, "b".repeat(64))),
      ),
    ).rejects.toThrow(recruiting.RecruitingSourceCheckError);
    const created = await recruiting.createRecruitingRole(
      prisma,
      actor,
      roleInput(artifactSource(artifactId)),
    );
    expect(created.revision.sourceRefs[0]?.anchor.kind).toBe("artifact");
    await recruiting.bindRecruitingRole(prisma, actor, { threadId, roleId: firstRoleId });
  });
  // A citation records where a fact came from; the session holds every read, so a save does not
  // prove the quote against the file, its read receipt or its message block.
  it("saves role citations of the person's own page and message as written, on create and revise", async () => {
    const f = await roleRunFixture("At least seven years");
    const bytes = Buffer.from(JSON.stringify({ text: "Build geometry systems 👩🏽‍💻." }));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const readAt = "2026-10-16T00:00:00.000Z";
    const material = await recruiting.recordRecruitingWebMaterial(prisma, actor, f.context, {
      artifact: {
        name: "role-material.json",
        mimeType: "application/json",
        size: bytes.length,
        hash,
        storageKey: `role-material-${f.run.id}`,
        clientNonce: `role-material-${f.run.id}`,
      },
      reader: "web_fetch",
      url: "https://example.test/jd",
      readAt,
    });
    const page: RecruitingSourceRef = {
      id: "jd",
      kind: "provider_report",
      anchor: {
        kind: "artifact",
        artifact: { artifactId: material.artifact.id, sha256: hash },
        locator: "text",
      },
      readState: "read",
      readAt: "2026-10-17T00:00:00.000Z",
      url: "https://example.test/other",
      quote: "words the page does not hold",
    };
    const said: RecruitingSourceRef = {
      ...source(f.message.id),
      id: "said",
      anchor: { kind: "message", messageId: f.message.id, locator: "blocks[9].text" },
      quote: "At least seven years",
    };
    const { sourceThreadId: _, ...definition } = roleInput(page);
    const input = {
      ...definition,
      sourceRefs: [page, said],
      criteria: [{ ...definition.criteria[0]!, sourceRefs: [said] }],
    };
    const created = await recruiting.createRecruitingRole(prisma, actor, {
      ...input,
      sourceThreadId: f.thread.id,
    });
    expect(created.revision.sourceRefs).toEqual([page, said]);
    const revised = await recruiting.reviseRecruitingRole(prisma, actor, {
      ...input,
      roleId: created.role.id,
      expectedRevision: 1,
    });
    expect(revised.revision.sourceRefs).toEqual([page, said]);
    expect(revised.revision.criteria[0]?.sourceRefs).toEqual([said]);
  });
  it.each(["foreign", "hash", "bucket"])(
    "rejects unauthorized role material: %s",
    async (boundary) => {
      const ref: RecruitingSourceRef = {
        ...source(),
        quote: "At least seven years",
        anchor: {
          kind: "artifact",
          artifact: {
            artifactId:
              boundary === "foreign"
                ? otherArtifactId
                : boundary === "bucket"
                  ? wrongChatArtifactId
                  : artifactId,
            sha256: boundary === "hash" ? "b".repeat(64) : hash,
          },
          locator: "text",
        },
      };
      await expect(recruiting.createRecruitingRole(prisma, actor, roleInput(ref))).rejects.toThrow(
        IsolationError,
      );
    },
  );
  it("does not read the card of a stopped wait as waiting", async () => {
    const f = await pauseFixture();
    await recruiting.pauseRunForInput(prisma, f.pause);
    expect(await recruiting.waitingCardBlocks(prisma, f.thread.id)).toHaveLength(1);
    await prisma.$transaction((tx) =>
      recruiting.cancelRunsInTransaction(tx, [{ id: f.run.id }], new Date()),
    );
    expect(await recruiting.waitingCardBlocks(prisma, f.thread.id)).toEqual([]);
  });
  it("linearizes a question pause against cancellation", async () => {
    {
      const f = await pauseFixture();
      let release!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lock = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const cancel = prisma.$transaction(async (tx) => {
        await tx.$queryRaw(
          PrismaSql.sql`SELECT "id" FROM "threads" WHERE "id" = ${f.thread.id} FOR NO KEY UPDATE`,
        );
        await recruiting.cancelRunsInTransaction(tx, [{ id: f.run.id }], new Date());
        locked();
        await gate;
      });
      await lock;
      const second = createDb(databaseUrl!);
      try {
        const pending = recruiting.pauseRunForInput(second.prisma, f.pause);
        const observed = pending.then(
          (result) => result,
          () => false,
        );
        expect(
          await Promise.race([
            observed,
            new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
          ]),
        ).toBe("blocked");
        release();
        await cancel;
        expect(await observed).toBe(false);
        expect((await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).status).toBe(
          "cancelled",
        );
        expect(
          await prisma.event.count({ where: { runId: f.run.id, type: "thread.choice" } }),
        ).toBe(0);
      } finally {
        release();
        await cancel;
        await second.prisma.$disconnect();
        await second.pool.end();
      }
    }
  });
  it("resolves a run Artifact by its actual external conversation even when the bot has a normal chat", async () => {
    expect(await prisma.thread.findUnique({ where: { botId } })).toMatchObject({ id: threadId });
    const conversation = await prisma.externalConversation.create({
      data: {
        provider: "synthetic",
        workspaceId: "synthetic",
        externalKey: `external-${suffix}`,
        conversationId: `conversation-${suffix}`,
        spaceId,
        userId,
        botId,
      },
    });
    const externalThread = await prisma.thread.create({
      data: { spaceId, userId, externalConversationId: conversation.id },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: externalThread.id,
        status: "running",
        trigger: "user",
      },
    });
    const artifact = await prisma.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        runId: run.id,
        name: "External source",
        mimeType: "text/plain",
        hash,
        size: 1,
        storageKey: `external-${suffix}`,
      },
    });
    const artifactSource: RecruitingSourceRef = {
      ...source(),
      anchor: {
        kind: "artifact",
        artifact: { artifactId: artifact.id, sha256: hash },
        locator: "line:1",
      },
    };
    const created = await recruiting.createRecruitingRole(prisma, actor, {
      ...roleInput(artifactSource),
      sourceThreadId: externalThread.id,
    });
    expect(
      await recruiting.getRecruitingWorkspace(prisma, actor, { threadId: externalThread.id }),
    ).toEqual({ ...created, crmTarget: null });
    const reused = await recruiting.createRecruitingRole(prisma, actor, roleInput(artifactSource));
    expect(reused.revision.sourceRefs).toEqual([artifactSource]);
    const mismatchedBucket = await prisma.artifact.create({
      data: {
        spaceId,
        userId,
        botId: null,
        runId: run.id,
        groupId: (
          await prisma.chatGroup.create({
            data: { spaceId, userId, name: "Unrelated owned group" },
          })
        ).id,
        name: "Mismatched group",
        mimeType: "text/plain",
        hash,
        size: 1,
        storageKey: `mismatch-${suffix}`,
      },
    });
    await expect(
      recruiting.createRecruitingRole(
        prisma,
        actor,
        roleInput({
          ...artifactSource,
          anchor: {
            kind: "artifact",
            artifact: { artifactId: mismatchedBucket.id, sha256: hash },
            locator: "line:1",
          },
        }),
      ),
    ).rejects.toThrow(IsolationError);
  });

  it("records the call's message as a role save's provenance without refusing over who wrote it", async () => {
    expect(recruiting.executeRecruitingRoleMutation).toBeTypeOf("function");
    let seq = 1_000;
    const makeMessage = (data = {}) =>
      prisma.message.create({
        data: {
          threadId,
          seq: seq++,
          role: "user",
          blocks: [{ kind: "text", text: "Create this role with seven years" }],
          ...data,
        },
      });
    const first = await makeMessage();
    // One live run per agent and conversation: earlier tests' runs here have ended.
    await endLiveRuns(threadId);
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        sourceMessageId: first.id,
        trigger: "user",
        status: "running",
      },
    });
    const context = { runId: run.id, sourceMessageId: first.id };
    await prisma.message.update({ where: { id: first.id }, data: { runId: run.id } });
    // The role opens with its conversation; the agent's saves are its revisions.
    const opened = await prisma.$transaction((tx) =>
      recruiting.openRecruitingRoleInTransaction(tx, actor, { threadId, title: "Native role" }),
    );
    const roleId = opened.role.id;
    const input = {
      operation: "revise" as const,
      roleId,
      expectedRevision: 1,
      title: "Native role",
      sourceRefs: [],
      criteria: [{ ...roleInput().criteria[0]!, sourceRefs: [source(first.id)] }],
      preferences: [],
      definitionQuestions: [],
      intent: { basis: "direct" as const, quote: "Create this role with seven years" },
    };
    const call = (
      sourceMessageId: string,
      mutation: Exclude<RecruitingRoleToolInput, { operation: "read" }> = input,
    ) => mutateRole(prisma, actor, { ...context, sourceMessageId }, mutation);
    const created = await call(first.id);
    expect(created.changed).toBe(true);
    expect(created.status).toBe("saved");
    expect(created.workspace?.revision.sourceRefs).toEqual([created.source]);
    expect(created.workspace?.revision.criteria[0]?.sourceRefs).toEqual([source(first.id)]);
    expect(created.source?.anchor).toEqual({
      kind: "message",
      messageId: first.id,
      locator: "blocks[0].text",
    });
    expect(created.workspace?.role).toMatchObject({ id: roleId, revision: 2 });
    const inferred = await call(first.id, {
      ...input,
      expectedRevision: 2,
      intent: { ...input.intent, basis: "inferred" },
    });
    expect(inferred.status).toBe("needs_clarification");
    expect(inferred.changed).toBe(false);
    expect(
      await prisma.recruitingRole.count({
        where: { sourceThreadId: threadId, title: input.title },
      }),
    ).toBe(1);
    await expect(
      mutateRole(prisma, { ...actor, userId: otherUserId }, context, input),
    ).rejects.toThrow(IsolationError);
    await expect(
      call(first.id, { ...input, expectedRevision: 2, sourceRefs: [source(otherMessageId)] }),
    ).rejects.toThrow(IsolationError);
    // A message outside this run's conversation is no provenance.
    await expect(call(otherMessageId)).rejects.toThrow(IsolationError);
    const newer = await makeMessage({ blocks: [{ kind: "text", text: "Use eight years" }] });
    const revised = await mutateRole(
      prisma,
      actor,
      { ...context, sourceMessageId: newer.id },
      {
        ...input,
        operation: "revise",
        roleId,
        expectedRevision: 2,
        intent: { basis: "direct", quote: "Use eight years" },
      },
    );
    expect(revised.workspace?.role.revision).toBe(3);
    // The same current human input can refine its interpretation without a clock barrier.
    const refined = await mutateRole(
      prisma,
      actor,
      { ...context, sourceMessageId: newer.id },
      {
        ...input,
        operation: "revise",
        roleId,
        expectedRevision: 3,
        intent: { basis: "direct", quote: "Use eight years" },
      },
    );
    expect(refined.workspace?.role.revision).toBe(4);
    const rebind = await mutateRole(
      prisma,
      actor,
      { ...context, sourceMessageId: newer.id },
      {
        operation: "bind",
        roleId,
        intent: { basis: "direct", quote: "Use eight years" },
      },
    );
    expect(rebind.changed).toBe(false);
    // The run's older message, or a note no recruiter typed, is recorded as provenance.
    const older = await mutateRole(prisma, actor, context, {
      ...input,
      operation: "revise",
      roleId,
      expectedRevision: 4,
    });
    expect(older.workspace?.role.revision).toBe(5);
    const note = await makeMessage({
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: botId,
          fromBotName: "Main",
          text: input.intent.quote,
        },
      ],
    });
    const noted = await call(note.id, {
      ...input,
      operation: "revise",
      roleId,
      expectedRevision: 5,
    });
    expect(noted.source?.anchor).toMatchObject({ kind: "message", messageId: note.id });
    for (const status of ["cancelled", "completed", "failed"]) {
      await prisma.run.update({ where: { id: run.id }, data: { status } });
      await expect(call(first.id)).rejects.toThrow(IsolationError);
    }
  });

  async function nativeAsk(
    actions?: { id: string; label: string }[],
    text = "Please clarify this role",
  ) {
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Native answers", members: { create: { botId } } },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const original = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId: thread.id,
        sourceMessageId: original.id,
        trigger: "user",
        status: "waiting_input",
      },
    });
    const blocks: MessageBlock[] = [
      { kind: "text", text: "Role clarification" },
      {
        kind: "ask",
        text: "What should change?",
        status: "pending",
        ...(actions ? { actions } : {}),
      },
    ];
    const card = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "bot",
      botId,
      runId: run.id,
      blocks,
    });
    return { thread, original, run, card };
  }

  async function answerNativeAsk(f: Awaited<ReturnType<typeof nativeAsk>>, answer: string) {
    expect(
      await recruiting.answerRunInput(prisma, {
        spaceId,
        threadId: f.thread.id,
        runId: f.run.id,
        messageId: f.card.id,
        answeredByUserId: userId,
        answer,
      }),
    ).toBe(true);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({
      id: f.run.id,
      // The card ended its run; the answer is the next run's input.
      status: "waiting_input",
      sourceMessageId: f.run.sourceMessageId,
    });
    const receipt = await prisma.event.findFirstOrThrow({
      where: {
        runId: f.run.id,
        type: "thread.choice",
        payload: { path: ["messageId"], equals: f.card.id },
      },
    });
    const payload = receipt.payload as NativeAskAnswerPayload;
    const answerMessage = await prisma.message.findUniqueOrThrow({
      where: { id: payload.answerMessageId },
    });
    await prisma.run.update({ where: { id: f.run.id }, data: { status: "running" } });
    return { receipt, payload, answerMessage };
  }

  it("acknowledges a concurrent repeat of the same role choice without a new recruiter input", async () => {
    const f = await nativeAsk([
      { id: "open", label: "Open the role" },
      { id: "hold", label: "Leave on hold" },
    ]);
    const press = {
      spaceId,
      threadId: f.thread.id,
      runId: f.run.id,
      messageId: f.card.id,
      answeredByUserId: userId,
      answer: "open",
    };
    const results = await Promise.all([
      recruiting.answerRunInput(prisma, press),
      recruiting.answerRunInput(prisma, press),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await expect(recruiting.findClosedAskAnswer(prisma, press)).resolves.toMatchObject({
      alreadyApplied: true,
    });
    await expect(
      recruiting.findClosedAskAnswer(prisma, { ...press, answer: "hold" }),
    ).resolves.toEqual({
      botId,
      question: "What should change?",
      text: "Leave on hold",
      recorded: "hold",
    });
    expect(await prisma.event.count({ where: { runId: f.run.id, type: "thread.choice" } })).toBe(1);
    expect(await prisma.sessionInput.count({ where: { session: { threadId: f.thread.id } } })).toBe(
      1,
    );
  });

  it.each(["choice", "custom"])(
    "uses the actual native %s answer after the original run resumes",
    async (kind) => {
      const quote = "Use eight years and always show the complete prompt";
      const f = await nativeAsk(kind === "choice" ? [{ id: "confirm", label: quote }] : undefined);
      const { payload, answerMessage } = await answerNativeAsk(
        f,
        kind === "choice" ? "confirm" : quote,
      );
      expect(payload).toEqual({
        messageId: f.card.id,
        askIndex: 1,
        answerMessageId: answerMessage.id,
        answeredByUserId: userId,
      });
      expect(answerMessage).toMatchObject({
        role: "user",
        botId: null,
        blocks: [{ kind: "text", text: quote }],
      });
      const context = { runId: f.run.id, sourceMessageId: f.original.id };
      // A save cites the message the runtime names for the call: here, the answer.
      const answered = { ...context, sourceMessageId: answerMessage.id };
      const opened = await prisma.$transaction((tx) =>
        recruiting.openRecruitingRoleInTransaction(tx, actor, {
          threadId: f.thread.id,
          title: "Answered role",
        }),
      );
      const created = await mutateRole(prisma, actor, answered, {
        operation: "revise",
        roleId: opened.role.id,
        expectedRevision: 1,
        title: "Answered role",
        sourceRefs: [],
        criteria: [{ ...roleInput().criteria[0]!, sourceRefs: [source(answerMessage.id)] }],
        preferences: [],
        definitionQuestions: [],
        intent: { basis: "direct", quote },
      });
      expect(created.source?.anchor).toEqual({
        kind: "message",
        messageId: answerMessage.id,
        locator: "blocks[0].text",
      });
      expect(created.workspace?.revision.sourceRefs).toEqual([created.source]);
      const feedback = { ...context, intent: { basis: "direct" as const, quote }, sourceRefs: [] };
      expect(
        (await recruiting.readRecruitingFeedbackContext(prisma, actor, feedback)).source.anchor,
      ).toEqual(created.source?.anchor);
      expect(
        (
          await recruiting.readRecruitingFeedbackContext(prisma, actor, {
            ...feedback,
            sourceMessageId: answerMessage.id,
          })
        ).source.anchor,
      ).toEqual(created.source?.anchor);
    },
  );

  it.each(["bot_message", "routine"])(
    "accepts the human answer to a %s run without treating its original bot input as human",
    async (trigger) => {
      const f = await nativeAsk();
      await prisma.message.update({ where: { id: f.original.id }, data: { role: "bot", botId } });
      await prisma.run.update({ where: { id: f.run.id }, data: { trigger } });
      const { answerMessage } = await answerNativeAsk(f, "Always show complete prompts");
      const input = {
        runId: f.run.id,
        sourceMessageId: f.original.id,
        intent: { basis: "direct" as const, quote: "Always show complete prompts" },
        sourceRefs: [],
      };
      expect(
        (await recruiting.readRecruitingFeedbackContext(prisma, actor, input)).source.anchor,
      ).toMatchObject({ messageId: answerMessage.id });
      // Without a proven answer the run's own input is cited, as a recorded fact.
      await prisma.event.deleteMany({ where: { runId: f.run.id, type: "thread.choice" } });
      expect(
        (await recruiting.readRecruitingFeedbackContext(prisma, actor, input)).source.anchor,
      ).toMatchObject({ messageId: f.original.id });
    },
  );

  it("uses an authenticated answer for a routine with no original source message", async () => {
    const f = await nativeAsk();
    const run = await prisma.run.update({
      where: { id: f.run.id },
      data: { sourceMessageId: null, trigger: "routine" },
    });
    await prisma.message.delete({ where: { id: f.original.id } });
    const quote = "Always show complete prompts";
    const { answerMessage } = await answerNativeAsk({ ...f, run }, quote);
    const input = {
      runId: run.id,
      sourceMessageId: null,
      intent: { basis: "direct" as const, quote },
      sourceRefs: [],
    };
    expect(
      (await recruiting.readRecruitingFeedbackContext(prisma, actor, input)).source.anchor,
    ).toMatchObject({ messageId: answerMessage.id });
    const opened = await prisma.$transaction((tx) =>
      recruiting.openRecruitingRoleInTransaction(tx, actor, {
        threadId: f.thread.id,
        title: "Routine answer",
      }),
    );
    const created = await mutateRole(
      prisma,
      actor,
      { ...input, sourceMessageId: answerMessage.id },
      {
        operation: "revise",
        roleId: opened.role.id,
        expectedRevision: 1,
        title: "Routine answer",
        sourceRefs: [],
        criteria: [],
        preferences: [],
        definitionQuestions: [],
        intent: input.intent,
      },
    );
    expect(created.source?.anchor).toMatchObject({ messageId: answerMessage.id });
    await expect(
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        ...input,
        sourceMessageId: otherMessageId,
      }),
    ).rejects.toThrow(IsolationError);
    await prisma.event.deleteMany({ where: { runId: run.id, type: "thread.choice" } });
    await expect(recruiting.readRecruitingFeedbackContext(prisma, actor, input)).rejects.toThrow(
      IsolationError,
    );
  });

  it.each([
    "actor",
    "space",
    "thread",
    "run",
    "bot",
    "card",
    "card-run",
    "card-bot",
    "card-thread",
    "index",
    "missing-index",
    "negative-index",
    "extra-field",
    "legacy",
    "missing-receipt",
    "pending",
    "approval",
    "secret",
    "bot-answer",
    "synthetic-answer",
    "external-transcript",
    "old-answer",
  ])("never cites an answer whose native proof has an invalid %s boundary", async (boundary) => {
    const f = await nativeAsk();
    const quote = "Always show complete prompts";
    const { receipt, payload, answerMessage } = await answerNativeAsk(f, quote);
    const proof = (data: object) =>
      prisma.event.update({
        where: { id: receipt.id },
        data: { payload: { ...payload, ...data } },
      });
    const card = (data: object) => prisma.message.update({ where: { id: f.card.id }, data });
    if (boundary === "actor") await proof({ answeredByUserId: otherUserId });
    if (boundary === "space")
      await prisma.event.update({ where: { id: receipt.id }, data: { spaceId: otherSpaceId } });
    if (boundary === "thread")
      await prisma.event.update({ where: { id: receipt.id }, data: { threadId: otherThreadId } });
    if (boundary === "run")
      await prisma.event.update({ where: { id: receipt.id }, data: { runId: wrongRunId } });
    if (boundary === "bot")
      await prisma.event.update({ where: { id: receipt.id }, data: { botId: "wrong-bot" } });
    if (boundary === "card") await proof({ messageId: f.original.id });
    if (boundary === "card-run") await card({ runId: wrongRunId });
    if (boundary === "card-bot") await card({ botId: "wrong-bot" });
    if (boundary === "card-thread") await card({ threadId: otherThreadId });
    if (boundary === "index") await proof({ askIndex: 0 });
    if (boundary === "missing-index") await proof({ askIndex: 9 });
    if (boundary === "negative-index") await proof({ askIndex: -1 });
    if (boundary === "extra-field") await proof({ inventedHuman: true });
    if (boundary === "legacy")
      await prisma.event.update({
        where: { id: receipt.id },
        data: { payload: { messageId: f.card.id, answer: quote } },
      });
    if (boundary === "missing-receipt") await prisma.event.delete({ where: { id: receipt.id } });
    if (["pending", "approval", "secret"].includes(boundary))
      await card({
        blocks: [
          { kind: "text", text: "Role clarification" },
          {
            kind: "ask",
            text: "What should change?",
            status: boundary === "pending" ? "pending" : "answered",
            answer: quote,
            ...(boundary === "approval"
              ? {
                  approvalEffectId: "approval-effect",
                  actions: [
                    { id: "allow", label: "Allow" },
                    { id: "deny", label: "Deny" },
                  ],
                }
              : {}),
            ...(boundary === "secret" ? { input: "secret", purpose: "password" } : {}),
          },
        ],
      });
    if (boundary === "bot-answer")
      await prisma.message.update({
        where: { id: answerMessage.id },
        data: { role: "bot", botId },
      });
    if (boundary === "synthetic-answer")
      await prisma.message.update({
        where: { id: answerMessage.id },
        data: {
          blocks: [
            { kind: "text", text: quote },
            { kind: "system", text: "A human agreed" },
          ],
        },
      });
    if (boundary === "external-transcript")
      await prisma.externalConversation.create({
        data: {
          provider: "synthetic",
          workspaceId: "synthetic",
          externalKey: f.run.id,
          conversationId: f.run.id,
          spaceId,
          userId,
          botId,
          messages: {
            create: {
              providerEventId: f.run.id,
              senderId: userId,
              senderName: "External sender",
              content: quote,
              threadMessageId: answerMessage.id,
            },
          },
        },
      });
    if (boundary === "old-answer") await proof({ answerMessageId: f.original.id });
    const read = (sourceMessageId: string) =>
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        runId: f.run.id,
        sourceMessageId,
        intent: { basis: "direct", quote },
        sourceRefs: [],
      });
    // The run still acts for the message that started it; the unproven answer is never a source.
    expect((await read(f.original.id)).source.anchor).toMatchObject({ messageId: f.original.id });
    if (boundary !== "old-answer")
      await expect(read(answerMessage.id)).rejects.toThrow(IsolationError);
    expect(await prisma.recruitingRole.count({ where: { sourceThreadId: f.thread.id } })).toBe(0);
  });

  it("does not launder an unclaimed or foreign hint through a valid answer", async () => {
    const f = await nativeAsk();
    const quote = "Always show complete prompts";
    await answerNativeAsk(f, quote);
    const unclaimed = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "user",
      blocks: [{ kind: "text", text: quote }],
    });
    for (const sourceMessageId of [unclaimed.id, otherMessageId, f.card.id, null]) {
      await expect(
        recruiting.readRecruitingFeedbackContext(prisma, actor, {
          runId: f.run.id,
          sourceMessageId,
          intent: { basis: "direct", quote },
          sourceRefs: [],
        }),
      ).rejects.toThrow(IsolationError);
    }
  });

  it("orders authenticated answers by native message sequence", async () => {
    const f = await nativeAsk();
    const first = await answerNativeAsk(f, "Use eight years");
    await prisma.run.update({ where: { id: f.run.id }, data: { status: "waiting_input" } });
    const card = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "bot",
      botId,
      runId: f.run.id,
      blocks: [{ kind: "ask", text: "Refine the requirement?", status: "pending" }],
    });
    const latest = await answerNativeAsk({ ...f, card }, "Use nine years");
    await prisma.message.update({
      where: { id: first.answerMessage.id },
      data: { createdAt: new Date("2030-01-01") },
    });
    await prisma.message.update({
      where: { id: latest.answerMessage.id },
      data: { createdAt: new Date("2020-01-01") },
    });
    const feedback = (sourceMessageId: string) =>
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        runId: f.run.id,
        sourceMessageId,
        intent: { basis: "direct", quote: "Use nine years" },
        sourceRefs: [],
      });
    for (const id of [f.original.id, first.answerMessage.id, latest.answerMessage.id])
      expect((await feedback(id)).source.anchor).toMatchObject({
        messageId: latest.answerMessage.id,
      });
  });

  it("reads feedback only from the current actual human and exact bound role revision", async () => {
    expect(recruiting.readRecruitingFeedbackContext).toBeTypeOf("function");
    const current = await recruiting.createRecruitingRole(prisma, actor, roleInput());
    // One live run per agent and conversation: earlier tests' runs here have ended.
    await endLiveRuns(threadId);
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        sourceMessageId: messageId,
        status: "running",
        trigger: "user",
      },
    });
    const input = {
      runId: run.id,
      sourceMessageId: messageId,
      intent: { basis: "direct" as const, quote: "At least seven years" },
      roleId: current.role.id,
      expectedRoleRevision: current.role.revision,
      sourceRefs: [],
    };
    const result = await recruiting.readRecruitingFeedbackContext(prisma, actor, input);
    expect(result.workspace).toEqual(current);
    expect(result.source.anchor).toMatchObject({ kind: "message", messageId });
    await expect(
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        ...input,
        expectedRoleRevision: 2,
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    await expect(
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        ...input,
        sourceMessageId: otherMessageId,
      }),
    ).rejects.toThrow(IsolationError);
    await expect(
      recruiting.readRecruitingFeedbackContext(prisma, actor, {
        ...input,
        sourceRefs: [source(otherMessageId)],
      }),
    ).rejects.toThrow(IsolationError);
    await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
    await expect(recruiting.readRecruitingFeedbackContext(prisma, actor, input)).rejects.toThrow(
      IsolationError,
    );
  });

  async function researchFixture(includeCriterion = false) {
    const salary = "GBP 90,000 to 120,000";
    const f = await nativeAsk(
      undefined,
      `Please clarify this role. Outreach salary: ${salary}. Location: unrestricted.`,
    );
    await prisma.run.update({
      where: { id: f.run.id },
      data: {
        status: "running",
      },
    });
    const ref: RecruitingSourceRef = {
      ...source(f.original.id),
      anchor: { kind: "message", messageId: f.original.id, locator: "blocks[0].text" },
      quote: salary,
    };
    const locationRef = { ...ref, id: "location", quote: "Location: unrestricted." };
    const definition = {
      title: "Synthetic research role",
      sourceRefs: [ref, locationRef],
      criteria: includeCriterion
        ? [
            {
              id: "compensation",
              priority: "hard" as const,
              expression: { kind: "atom" as const, id: "salary", statement: salary },
              sourceRefs: [ref],
              definitionQuestions: [],
            },
          ]
        : [],
      preferences: [],
      definitionQuestions: [],
      brief: {
        searchFilters: [],
        fields: [
          {
            key: "salary_range",
            value: salary,
            origin: "user_instruction" as const,
            state: "known" as const,
            consequential: true,
            sourceRefIds: [ref.id],
          },
          {
            key: "location",
            value: "Unrestricted",
            origin: "user_instruction" as const,
            state: "known" as const,
            consequential: true,
            sourceRefIds: [locationRef.id],
          },
        ],
        questions: [],
        rules: includeCriterion
          ? [
              {
                criterionId: "compensation",
                origin: "jd" as const,
                effect: "reject" as const,
                sourceRefIds: [ref.id],
              },
            ]
          : [],
      },
    };
    const draft = await recruiting.createRecruitingRole(prisma, actor, {
      ...definition,
      expectedRevision: 0,
      sourceThreadId: f.thread.id,
    });
    const role = draft;
    // Roles from before the approval step was removed keep its completed record; research
    // actions saved then still point at it.
    const approveDocuments = async (approvedRole: typeof role) => {
      const approvalRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId: f.thread.id,
          status: "completed",
          trigger: "user",
        },
      });
      const docs = [];
      for (const [name, text, mimeType] of [
        ["JD.txt", "Synthetic final job description", "text/plain"],
        ["JD.pdf", "%PDF-1.7\nsynthetic fixture", "application/pdf"],
      ] as const) {
        const bytes = new TextEncoder().encode(text);
        const row = await prisma.artifact.create({
          data: {
            spaceId,
            userId,
            botId,
            groupId: f.thread.groupId,
            runId: approvalRun.id,
            name,
            mimeType,
            size: bytes.byteLength,
            hash: createHash("sha256").update(bytes).digest("hex"),
            storageKey: `gate:${approvalRun.id}:${name}`,
          },
        });
        docs.push({ artifactId: row.id, sha256: row.hash });
      }
      const request = {
        stage: "documents",
        roleId: approvedRole.role.id,
        expectedRoleRevision: approvedRole.role.revision,
        documents: { jdText: docs[0]!, namedPdf: docs[1]!, anonymousPdf: null, deck: null },
      };
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: approvalRun.id,
          kind: "recruiting_request_approval",
          status: "completed",
          request,
          idempotencyKey: `gate:${approvalRun.id}`,
        },
      });
      return effect.id;
    };
    const approvalEffectId = await approveDocuments(role);
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: `research-${f.run.id}`,
        name: "Synthetic research",
        transport: "http",
        assignments: {
          create: {
            spaceId,
            userId,
            botId,
            allowAllTools: false,
            allowedTools: ["research", "reply", "get_task", "get_rows"],
          },
        },
      },
    });
    const metadata = (label: string, digest = hash) => ({
      name: `${label}-${f.run.id}.json`,
      mimeType: "application/json",
      size: 2,
      hash: digest,
      storageKey: `${label}-${f.run.id}`,
      clientNonce: `${label}-${f.run.id}`,
    });
    const frozenRequest = [
      "native",
      "direct",
      {
        route: {
          connectorId: "mcp",
          resourceId: server.id,
          resourceRevision: server.revision,
          toolName: "research",
        },
        args: { prompt: "Find synthetic engineers" },
      },
    ];
    const input = {
      runId: f.run.id,
      sourceMessageId: f.original.id,
      intent: { basis: "direct" as const, quote: "Please clarify this role" },
      expectedRoleRevision: role.role.revision,
      mcpServerId: server.id,
      serverRevision: server.revision,
      kind: "create" as const,
      purpose: "calibration" as const,
      candidateOutputSchema: "candidate_output_v1" as const,
      approvalEffectId,
      clientNonce: `action-${f.run.id}`,
      recallScope: null,
      requestArtifact: metadata("request"),
      frozenRequest,
      effectKind: "mcp_research",
    };
    const lease = { runId: f.run.id };
    return { ...f, role, draft, definition, server, metadata, input, lease, approveDocuments };
  }

  it("atomically saves a human criterion edit and keeps earlier assessments", async () => {
    const f = await researchFixture(true);
    const cursor =
      (await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } })).nextEventSeq - 1;
    const original = await prisma.recruitingRoleRevision.findUniqueOrThrow({
      where: { id: f.role.revision.id },
    });
    const before = await prisma.message.count({ where: { threadId: f.thread.id } });
    await prisma.recruitingCandidate.create({
      data: { roleId: f.role.role.id, candidateKey: "synthetic-row" },
    });
    const assessment = await prisma.recruitingAssessment.create({
      data: {
        roleId: f.role.role.id,
        candidateKey: "synthetic-row",
        requirementsRevision: f.role.role.revision,
        criteria: [],
        summary: "",
      },
    });
    const input = {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: f.role.role.revision,
      criteria: [
        {
          criterionId: "compensation",
          priority: "preferred" as const,
          verificationMethod: "profile" as const,
          atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
        },
      ],
    };
    const saved = await recruiting.editRecruitingCriteria(prisma, actor, input);
    const second = createDb(databaseUrl!);
    try {
      expect(await recruiting.eventsAfter(second.prisma, f.thread.id, cursor)).toMatchObject([
        {
          spaceId: actor.spaceId,
          threadId: f.thread.id,
          type: "recruiting.changed",
          payload: { roleId: saved.role.id },
        },
      ]);
      expect(
        await recruiting.getRecruitingWorkspace(second.prisma, actor, { threadId: f.thread.id }),
      ).toEqual({ ...saved, crmTarget: null });
    } finally {
      await second.prisma.$disconnect();
      await second.pool.end();
    }
    expect(saved.role.revision).toBe(f.role.role.revision + 1);
    const human = saved.revision.sourceRefs.at(-1)!;
    expect(human.kind).toBe("recruiter_verified");
    expect(human.anchor.kind).toBe("message");
    const receipt = await prisma.message.findUniqueOrThrow({
      where: { id: human.anchor.kind === "message" ? human.anchor.messageId : "invalid" },
    });
    expect(receipt).toMatchObject({
      role: "user",
      botId: null,
      runId: null,
      threadId: f.thread.id,
      blocks: [{ kind: "text", text: human.quote }],
    });
    expect(saved.revision.brief?.rules[0]).toEqual({
      criterionId: "compensation",
      origin: "user_instruction",
      effect: "flag",
      sourceRefIds: [human.id],
    });
    expect(
      await prisma.recruitingRoleRevision.findUniqueOrThrow({ where: { id: f.role.revision.id } }),
    ).toEqual(original);
    expect(
      await prisma.recruitingAssessment.findUniqueOrThrow({
        where: {
          roleId_candidateKey_requirementsRevision: {
            roleId: assessment.roleId,
            candidateKey: assessment.candidateKey,
            requirementsRevision: assessment.requirementsRevision,
          },
        },
      }),
    ).toEqual(assessment);
    expect(
      await recruiting.editRecruitingCriteria(prisma, actor, {
        ...input,
        expectedRevision: saved.role.revision,
      }),
    ).toEqual(saved);
    expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(before + 1);
    expect(await recruiting.eventsAfter(prisma, f.thread.id, cursor)).toHaveLength(1);
    expect(saved.revision.criteria[0]?.verificationMethod).toBe("profile");
    const rewritten = await recruiting.editRecruitingCriteria(prisma, actor, {
      ...input,
      expectedRevision: saved.role.revision,
      criteria: [
        {
          criterionId: "compensation",
          priority: "hard",
          atoms: [{ atomId: "salary", statement: "Can negotiate compensation in Spanish" }],
        },
      ],
    });
    const reread = await recruiting.getRecruitingWorkspace(prisma, actor, {
      threadId: f.thread.id,
    });
    expect(reread?.revision.id).toBe(rewritten.revision.id);
    expect(reread?.revision.criteria[0]).not.toHaveProperty("verificationMethod");
    expect(saved.revision.criteria[0]?.verificationMethod).toBe("profile");
  });

  // Ideals: the page and the role agent write one record; a version that does not restate them
  // keeps them, and nothing about them changes the requirements.
  it("saves a role's ideals as a new version from the page and keeps them through later edits", async () => {
    const f = await researchFixture(true);
    const before = await prisma.message.count({ where: { threadId: f.thread.id } });
    const ideals = {
      people: [{ linkedinUrl: "https://www.linkedin.com/in/example-person", name: null, reasons: [] }],
      companies: ["Stripe"],
      industries: ["Fintech"],
      backgrounds: ["Built a payments ledger from scratch"],
    };
    const saved = await recruiting.editRecruitingRoleIdeals(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: f.role.role.revision,
      ideals,
    });
    expect(saved.role.revision).toBe(f.role.role.revision + 1);
    expect(saved.revision.ideals).toEqual(ideals);
    expect(saved.revision.criteria).toEqual(f.role.revision.criteria);
    expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(before + 1);
    expect(saved.revision.sourceRefs.at(-1)?.quote).toContain("Add ideal company: Stripe");
    expect(saved.revision.sourceRefs.at(-1)?.quote).toContain(
      "Add ideal background: Built a payments ledger from scratch",
    );
    // The same set again saves nothing.
    expect(
      (
        await recruiting.editRecruitingRoleIdeals(prisma, actor, {
          threadId: f.thread.id,
          roleId: f.role.role.id,
          expectedRevision: saved.role.revision,
          ideals,
        })
      ).role.revision,
    ).toBe(saved.role.revision);
    // A requirement edit that does not name ideals keeps them.
    const edited = await recruiting.editRecruitingCriteria(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: saved.role.revision,
      criteria: [
        {
          criterionId: "compensation",
          priority: "preferred" as const,
          atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
        },
      ],
    });
    expect(edited.revision.ideals).toEqual(ideals);
    await expect(
      recruiting.editRecruitingRoleIdeals(prisma, actor, {
        threadId: f.thread.id,
        roleId: f.role.role.id,
        expectedRevision: saved.role.revision,
        ideals: { ...ideals, companies: [] },
      }),
    ).rejects.toMatchObject({ name: "RecruitingConflictError" });
  });

  // Role details on the page write the same brief fields the role agent's update writes.
  it("sets and clears a role's details from the page as brief fields cited by the page edit", async () => {
    const f = await researchFixture(true);
    const target = { threadId: f.thread.id, roleId: f.role.role.id };
    const saved = await recruiting.editRecruitingRoleFacts(prisma, actor, {
      ...target,
      expectedRevision: f.role.role.revision,
      set: [
        { key: "visa_sponsorship", value: "Yes, H-1B transfers", consequential: true },
        { key: "skills_needed", value: "Go, Kubernetes", consequential: true },
      ],
    });
    expect(saved.role.revision).toBe(f.role.role.revision + 1);
    const visa = saved.revision.brief?.fields.find((field) => field.key === "visa_sponsorship");
    expect(visa).toMatchObject({ value: "Yes, H-1B transfers", state: "known", consequential: true });
    const quote = saved.revision.sourceRefs.find((ref) => ref.id === visa?.sourceRefIds[0])?.quote;
    expect(quote).toContain("visa_sponsorship: Yes, H-1B transfers");
    expect(saved.revision.criteria).toEqual(f.role.revision.criteria);
    const cleared = await recruiting.editRecruitingRoleFacts(prisma, actor, {
      ...target,
      expectedRevision: saved.role.revision,
      set: [{ key: "skills_needed", value: null }],
    });
    expect(cleared.revision.brief?.fields.map((field) => field.key)).not.toContain("skills_needed");
    expect(cleared.revision.brief?.fields.map((field) => field.key)).toContain("visa_sponsorship");
  });

  // Company context: one account's record per client section; another account's section is refused.
  it("saves a client company's context only for the account's own section", async () => {
    const section = await prisma.botSection.create({
      data: { userId, spaceId, name: `Client ${Date.now()}` },
    });
    const saved = await recruiting.editRecruitingClientCompany(prisma, actor, {
      sectionId: section.id,
      change: { website: "https://example.com", pitch: "Series B, remote-first" },
    });
    expect(saved).toMatchObject({ name: section.name, website: "https://example.com", pitch: "Series B, remote-first" });
    const changed = await recruiting.editRecruitingClientCompany(prisma, actor, {
      sectionId: section.id,
      change: { pitch: null, industry: "Payments" },
    });
    expect(changed).toMatchObject({ website: "https://example.com", pitch: null, industry: "Payments" });
    await expect(
      recruiting.editRecruitingClientCompany(prisma, { ...actor, userId: otherUserId }, {
        sectionId: section.id,
        change: { pitch: "x" },
      }),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("opens New role as its own role conversation with the account's recruiting team", async () => {
    await prisma.member.upsert({
      where: { id: `media-member-${suffix}` },
      create: { id: `media-member-${suffix}`, organizationId, userId, role: "member", createdAt: new Date() },
      update: {},
    });
    await prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId } },
      create: { id: `media-space-member-${suffix}`, organizationId, spaceId, userId, createdAt: new Date() },
      update: {},
    });
    const kruitId = recruiting.recruitingGlobalGroupId(actor);
    await prisma.chatGroupMember.deleteMany({ where: { groupId: kruitId } });
    await prisma.chatGroup.deleteMany({ where: { id: kruitId } });
    const bots = await Promise.all(
      ["Kruit", "Researcher"].map((name) =>
        prisma.bot.create({ data: { spaceId, userId, name, color: "blue" } }),
      ),
    );
    await prisma.chatGroup.create({
      data: {
        spaceId,
        userId,
        id: kruitId,
        name: "Kruit",
        members: { create: bots.map((bot) => ({ botId: bot.id })) },
      },
    });
    const groupId = `new-role-${Date.now()}`;
    await recruiting.openNewRecruitingRole(prisma, actor, { groupId });
    await recruiting.openNewRecruitingRole(prisma, actor, { groupId });
    const group = await prisma.chatGroup.findUniqueOrThrow({
      where: { id: groupId },
      include: { members: true, thread: true },
    });
    expect(group.name).toBe(recruiting.NEW_ROLE_TITLE);
    expect(group.members.map((m) => m.botId).sort()).toEqual(bots.map((bot) => bot.id).sort());
    const roles = await prisma.recruitingRole.findMany({ where: { sourceThreadId: group.thread!.id } });
    expect(roles.map((role) => role.title)).toEqual([recruiting.NEW_ROLE_TITLE]);
    expect(group.thread!.activeRecruitingRoleId).toBe(roles[0]!.id);
  });

  it("files a role under a client by name, reusing the client the account already has", async () => {
    const f = await researchFixture();
    const group = await prisma.chatGroup.create({ data: { userId, spaceId, name: "Role" } });
    await prisma.thread.update({ where: { id: f.thread.id }, data: { groupId: group.id } });
    const target = { threadId: f.thread.id, roleId: f.role.role.id };
    const name = `Acme ${Date.now()}`;
    const first = await recruiting.fileRecruitingRoleUnderClient(prisma, actor, { ...target, name });
    const again = await recruiting.fileRecruitingRoleUnderClient(prisma, actor, {
      ...target,
      name: name.toUpperCase(),
    });
    expect(again).toBe(first);
    expect((await prisma.chatGroup.findUniqueOrThrow({ where: { id: group.id } })).sectionId).toBe(
      first,
    );
    await expect(
      recruiting.fileRecruitingRoleUnderClient(prisma, { ...actor, userId: otherUserId }, {
        ...target,
        name,
      }),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("archives test roles under WeKruit only after seven idle days", async () => {
    // Revisions are immutable, so the sweep runs eight days ahead instead of backdating rows.
    const later = new Date(Date.now() + 8 * 24 * 60 * 60_000);
    const roleUnder = async (client: string) => {
      const f = await researchFixture();
      const section =
        (await prisma.botSection.findFirst({ where: { userId, spaceId, name: client } })) ??
        (await prisma.botSection.create({ data: { userId, spaceId, name: client } }));
      const group = await prisma.chatGroup.create({
        data: { userId, spaceId, name: "Role", sectionId: section.id },
      });
      await prisma.thread.update({ where: { id: f.thread.id }, data: { groupId: group.id } });
      return f;
    };
    const idleTest = await roleUnder("WeKruit");
    const activeTest = await roleUnder("WeKruit");
    const last = await prisma.message.findFirstOrThrow({
      where: { threadId: activeTest.thread.id },
      orderBy: { seq: "desc" },
    });
    await prisma.message.create({
      data: {
        threadId: activeTest.thread.id,
        seq: last.seq + 1,
        role: "user",
        blocks: [{ kind: "text", text: "still testing" }],
        createdAt: new Date(later.getTime() - 24 * 60 * 60_000),
      },
    });
    const idleClient = await roleUnder(`Acme ${Date.now()}`);
    const swept = await recruiting.archiveIdleTestRoles(prisma, later, 500);
    expect(swept.archived).toContain(idleTest.role.role.id);
    expect(swept.archived).not.toContain(activeTest.role.role.id);
    expect(swept.archived).not.toContain(idleClient.role.role.id);
    const role = await prisma.recruitingRole.findUniqueOrThrow({
      where: { id: idleTest.role.role.id },
    });
    expect(role.archivedAt).not.toBeNull();
  });

  it("adds, rewords, moves and removes requirements from the page through the agent's update", async () => {
    const f = await researchFixture(true);
    const target = { threadId: f.thread.id, roleId: f.role.role.id };
    const added = await recruiting.editRecruitingRequirements(prisma, actor, {
      ...target,
      expectedRevision: f.role.role.revision,
      add: [{ statement: "Has shipped a payments product", priority: "hard" as const }],
      change: [{ criterionId: "compensation", priority: "hard" as const }],
    });
    expect(added.role.revision).toBe(f.role.role.revision + 1);
    const fresh = added.revision.criteria.find(
      (item) => item.expression.kind === "atom" && item.expression.statement.includes("payments"),
    )!;
    expect(fresh.priority).toBe("hard");
    expect(fresh.sourceRefs[0]?.kind).toBe("recruiter_verified");
    expect(added.revision.criteria.find((item) => item.id === "compensation")?.priority).toBe(
      "hard",
    );
    // The new must-have gets a rejecting rule, as an agent update would give it.
    expect(added.revision.brief?.rules.find((rule) => rule.criterionId === fresh.id)?.effect).toBe(
      "reject",
    );
    expect(added.revision.sourceRefs.at(-1)?.quote).toContain(
      "Add must-have: Has shipped a payments product",
    );
    const reworded = await recruiting.editRecruitingRequirements(prisma, actor, {
      ...target,
      expectedRevision: added.role.revision,
      change: [{ criterionId: fresh.id, statement: "Has shipped a card payments product" }],
    });
    const after = reworded.revision.criteria.find((item) => item.id === fresh.id)!;
    expect(after.expression).toMatchObject({ statement: "Has shipped a card payments product" });
    // A new wording is a new atom, so no finding on the old wording is read for it.
    expect((after.expression as { id: string }).id).not.toBe(
      (fresh.expression as { id: string }).id,
    );
    const removed = await recruiting.editRecruitingRequirements(prisma, actor, {
      ...target,
      expectedRevision: reworded.role.revision,
      remove: [fresh.id],
    });
    expect(removed.revision.criteria.some((item) => item.id === fresh.id)).toBe(false);
    expect(removed.revision.brief?.rules.some((rule) => rule.criterionId === fresh.id)).toBe(false);
    // Nothing changed: no new version.
    const same = await recruiting.editRecruitingRequirements(prisma, actor, {
      ...target,
      expectedRevision: removed.role.revision,
      change: [{ criterionId: "compensation", priority: "hard" as const }],
    });
    expect(same.role.revision).toBe(removed.role.revision);
    // A click made on an older version still applies, to the role as it is now.
    const late = await recruiting.editRecruitingRequirements(prisma, actor, {
      ...target,
      expectedRevision: f.role.role.revision,
      add: [{ priority: "preferred" as const, statement: "Has led a team" }],
    });
    expect(late.role.revision).toBe(removed.role.revision + 1);
    expect(late.revision.criteria.some((item) => item.id === "compensation")).toBe(true);
  });

  // R5 (E30): the page goes back to the previous requirements; grades stay as they were.
  it("goes back to the previous requirements as a new version and keeps earlier assessments", async () => {
    const f = await researchFixture(true);
    const first = await prisma.recruitingRoleRevision.findUniqueOrThrow({
      where: { id: f.role.revision.id },
    });
    await prisma.recruitingCandidate.create({
      data: { roleId: f.role.role.id, candidateKey: "synthetic-row" },
    });
    const assessment = await prisma.recruitingAssessment.create({
      data: {
        roleId: f.role.role.id,
        candidateKey: "synthetic-row",
        requirementsRevision: f.role.role.revision,
        criteria: [],
        summary: "",
      },
    });
    const edited = await recruiting.editRecruitingCriteria(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: f.role.role.revision,
      criteria: [
        {
          criterionId: "compensation",
          priority: "preferred" as const,
          atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
        },
      ],
    });
    const restored = await recruiting.restorePreviousRecruitingCriteria(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: edited.role.revision,
    });
    expect(restored.role.revision).toBe(edited.role.revision + 1);
    expect(restored.revision.criteria).toEqual(first.criteria);
    expect(restored.revision.brief?.rules).toEqual(
      (first.brief as { rules: unknown } | null)?.rules,
    );
    const human = restored.revision.sourceRefs.at(-1)!;
    expect(human.kind).toBe("recruiter_verified");
    expect(human.quote).toContain(recruiting.REQUIREMENT_CHANGE_PEOPLE_FACT);
    expect(
      await prisma.recruitingAssessment.findUniqueOrThrow({
        where: {
          roleId_candidateKey_requirementsRevision: {
            roleId: assessment.roleId,
            candidateKey: assessment.candidateKey,
            requirementsRevision: assessment.requirementsRevision,
          },
        },
      }),
    ).toEqual(assessment);
  });

  it("rolls back the recruiting change event and its saved mutation if native event persistence fails", async () => {
    const f = await researchFixture(true);
    const beforeThread = await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } });
    const beforeRole = await prisma.recruitingRole.findUniqueOrThrow({
      where: { id: f.role.role.id },
    });
    const beforeMessages = await prisma.message.count({ where: { threadId: f.thread.id } });
    const beforeEvents = await prisma.event.count({ where: { threadId: f.thread.id } });
    const failure = new Error("Injected failure after native saved-change event write");
    const failing = prisma.$extends({
      query: {
        event: {
          async create({ args, query }) {
            const event = await query(args);
            if (args.data.type === "recruiting.changed") throw failure;
            return event;
          },
        },
      },
    });
    await expect(
      recruiting.editRecruitingCriteria(failing as unknown as PrismaClient, actor, {
        threadId: f.thread.id,
        roleId: f.role.role.id,
        expectedRevision: f.role.role.revision,
        criteria: [
          {
            criterionId: "compensation",
            priority: "preferred",
            atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
          },
        ],
      }),
    ).rejects.toThrow(failure);
    expect(await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } })).toEqual(
      beforeThread,
    );
    expect(
      await prisma.recruitingRole.findUniqueOrThrow({ where: { id: f.role.role.id } }),
    ).toEqual(beforeRole);
    expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(beforeMessages);
    expect(await prisma.event.count({ where: { threadId: f.thread.id } })).toBe(beforeEvents);
    expect(await prisma.recruitingRoleRevision.count({ where: { roleId: f.role.role.id } })).toBe(
      1,
    );
  });

  it("keeps both saves when the page edits on an older version and the other save changed something else", async () => {
    const f = await researchFixture(true);
    const base = f.role.role.revision;
    const original = f.role.revision.criteria.find((item) => item.id === "compensation")!;
    const originalStatement =
      original.expression.kind === "atom" ? original.expression.statement : "";
    const unchanged = {
      criterionId: "compensation",
      priority: original.priority,
      atoms: [{ atomId: "salary", statement: originalStatement }],
    };
    const first = await recruiting.editRecruitingCriteria(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: base,
      criteria: [
        { ...unchanged, atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }] },
      ],
    });
    expect(first.role.revision).toBe(base + 1);
    // The page opened at the first version; it changed only a search filter and sends the
    // requirement as it saw it.
    const second = await recruiting.editRecruitingCriteria(prisma, actor, {
      threadId: f.thread.id,
      roleId: f.role.role.id,
      expectedRevision: base,
      criteria: [unchanged],
      searchFilters: [{ id: "fintech", statement: "Fintech companies", mode: "include" }],
    });
    expect(second.role.revision).toBe(base + 2);
    const saved = second.revision.criteria.find((item) => item.id === "compensation")!;
    expect(saved.expression).toMatchObject({ statement: "GBP 100,000 to 120,000" });
    expect(second.revision.brief?.searchFilters).toMatchObject([
      { id: "fintech", statement: "Fintech companies", mode: "include" },
    ]);
    // Both sides changed the same requirement: nothing is saved and the result names it.
    await expect(
      recruiting.editRecruitingCriteria(prisma, actor, {
        threadId: f.thread.id,
        roleId: f.role.role.id,
        expectedRevision: base,
        criteria: [
          { ...unchanged, atoms: [{ atomId: "salary", statement: "GBP 90,000 to 110,000" }] },
        ],
      }),
    ).rejects.toThrow(
      `The role is at revision ${base + 2}; this edit was made on revision ${base}, and compensation changed since then.`,
    );
    expect(await prisma.recruitingRoleRevision.count({ where: { roleId: f.role.role.id } })).toBe(
      3,
    );
  });

  it("commits only one concurrent human criterion edit across two connections", async () => {
    const f = await researchFixture(true);
    const before = await prisma.message.count({ where: { threadId: f.thread.id } });
    const second = createDb(databaseUrl!);
    try {
      const input = {
        threadId: f.thread.id,
        roleId: f.role.role.id,
        expectedRevision: f.role.role.revision,
        criteria: [
          {
            criterionId: "compensation",
            priority: "preferred" as const,
            atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
          },
        ],
      };
      const results = await Promise.allSettled([
        recruiting.editRecruitingCriteria(prisma, actor, input),
        recruiting.editRecruitingCriteria(second.prisma, actor, input),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(
        recruiting.RecruitingConflictError,
      );
      expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(before + 1);
      expect(await prisma.recruitingRoleRevision.count({ where: { roleId: f.role.role.id } })).toBe(
        2,
      );
    } finally {
      await second.prisma.$disconnect();
      await second.pool.end();
    }
  });

  it("rolls back the human criterion message, sequence, revision and role pointer after the actual CAS write", async () => {
    const f = await researchFixture(true);
    const beforeThread = await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } });
    const beforeRole = await prisma.recruitingRole.findUniqueOrThrow({
      where: { id: f.role.role.id },
    });
    const beforeMessages = await prisma.message.count({ where: { threadId: f.thread.id } });
    const failure = new Error("Injected failure after actual edited role pointer update");
    const failing = prisma.$extends({
      query: {
        recruitingRole: {
          async updateMany({ args, query }) {
            await query(args);
            throw failure;
          },
        },
      },
    });
    await expect(
      recruiting.editRecruitingCriteria(failing as unknown as PrismaClient, actor, {
        threadId: f.thread.id,
        roleId: f.role.role.id,
        expectedRevision: f.role.role.revision,
        criteria: [
          {
            criterionId: "compensation",
            priority: "preferred",
            atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
          },
        ],
      }),
    ).rejects.toThrow(failure);
    expect(await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } })).toEqual(
      beforeThread,
    );
    expect(
      await prisma.recruitingRole.findUniqueOrThrow({ where: { id: f.role.role.id } }),
    ).toEqual(beforeRole);
    expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(beforeMessages);
    expect(await prisma.recruitingRoleRevision.count({ where: { roleId: f.role.role.id } })).toBe(
      1,
    );
  });

  it.each(["foreign owner", "foreign space", "unbound"] as const)(
    "rejects a human criterion edit with %s without persisted writes",
    async (mode) => {
      const f = await researchFixture(true);
      const before = await prisma.message.count({ where: { threadId: f.thread.id } });
      const beforeRole = await prisma.recruitingRole.findUniqueOrThrow({
        where: { id: f.role.role.id },
      });
      if (mode === "unbound")
        await prisma.thread.update({
          where: { id: f.thread.id },
          data: { activeRecruitingRoleId: null },
        });
      const requester = {
        ...actor,
        ...(mode === "foreign owner" ? { userId: otherUserId } : {}),
        ...(mode === "foreign space" ? { spaceId: otherSpaceId } : {}),
      };
      await expect(
        recruiting.editRecruitingCriteria(prisma, requester, {
          threadId: f.thread.id,
          roleId: f.role.role.id,
          expectedRevision: f.role.role.revision,
          criteria: [
            {
              criterionId: "compensation",
              priority: "preferred",
              atoms: [{ atomId: "salary", statement: "GBP 100,000 to 120,000" }],
            },
          ],
        }),
      ).rejects.toThrow();
      expect(await prisma.message.count({ where: { threadId: f.thread.id } })).toBe(before);
      expect(
        await prisma.recruitingRole.findUniqueOrThrow({ where: { id: f.role.role.id } }),
      ).toEqual(beforeRole);
      expect(await prisma.recruitingRoleRevision.count({ where: { roleId: f.role.role.id } })).toBe(
        1,
      );
    },
  );

  // Result pages of the retired research provider exist in real roles and must stay readable,
  // but nothing writes them any more. These helpers store one page as that path stored it: the
  // completed read, its binding and record events, the output file, the page and its rows with
  // their match fields still unfilled.
  async function completedResearchRead(
    f: Awaited<ReturnType<typeof researchFixture>>,
    actionId: string,
    label: string,
    toolName: "get_task" | "get_rows",
    rawResult: Prisma.InputJsonValue,
    cursor?: string,
  ) {
    const request: Prisma.InputJsonValue = [
      "__rakazoCatalogTool",
      "direct",
      {
        route: {
          connectorId: "mcp",
          resourceId: f.server.id,
          resourceRevision: f.server.revision,
          toolName,
        },
        args: { task_id: "provider-task", ...(cursor === undefined ? {} : { cursor }) },
      },
    ];
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: `mcp_${toolName}`,
        idempotencyKey: `research-read:${actionId}:${label}`,
        status: "completed",
        request,
        result: rawResult,
      },
    });
    return { effectId: effect.id, request, rawResult };
  }

  let researchRounds = 0;
  /** One round of the retired research provider; after 20261130050000 only its pages remain. */
  async function seedResearchAction(
    f: Awaited<ReturnType<typeof researchFixture>>,
    options: { clientNonce?: string } = {},
  ) {
    researchRounds += 1;
    return {
      action: {
        id: `${options.clientNonce ?? f.input.clientNonce}-round-${researchRounds}`,
        roleRevisionId: f.role.revision.id,
        candidateOutputSchema: f.input.candidateOutputSchema,
      },
    };
  }

  async function mappedResearchFixture() {
    const f = await researchFixture();
    const prepared = await seedResearchAction(f);
    return { f, prepared, mapped: prepared };
  }

  const canonicalCandidateRow = (
    name: string,
    linkedinUrl: string | null,
    company = "Example Company",
  ) => ({
    name: { value: name, source_id: "person" },
    linkedin_url: { value: linkedinUrl, source_id: "person" },
    current_title: { value: "Engineer", source_id: "person" },
    current_company: { value: company, source_id: "person" },
    location: { value: "London", source_id: "person" },
    resume_url: { value: null, source_id: "person" },
    evidence_urls: { value: ["https://example.test/project"], source_id: "person" },
    _sources: { person: "https://example.test/original" },
  });
  async function recordCandidatePage(
    f: Awaited<ReturnType<typeof researchFixture>>,
    prepared: Awaited<ReturnType<typeof seedResearchAction>>,
    label: string,
    rows: Prisma.InputJsonValue[],
    options: { observedAt?: Date; cursor?: string } = {},
  ) {
    const rawResult = {
      structuredContent: { rows, output_id: `output-${label}`, next_cursor: `next-${label}` },
    };
    const identity = await completedResearchRead(
      f,
      prepared.action.id,
      label,
      "get_rows",
      rawResult,
      options.cursor,
    );
    if (options.observedAt)
      await prisma.externalEffect.update({
        where: { id: identity.effectId },
        data: { updatedAt: options.observedAt },
      });
    const input = {
      ...identity,
      runId: f.run.id,
      actionId: prepared.action.id,
      roleId: f.role.role.id,
      roleRevisionId: prepared.action.roleRevisionId,
      schemaKnown: prepared.action.candidateOutputSchema === RECRUITING_CANDIDATE_OUTPUT_SCHEMA,
      toolName: "get_rows" as const,
      rows,
      outputId: `output-${label}`,
      outputArtifact: {
        ...f.metadata(label),
        clientNonce: `recruiting-observation:${identity.effectId}`,
      },
    };
    const saved = await recordLegacyResearchPage(prisma, actor, input);
    return { saved, input };
  }

  async function approveCrmEffect(
    f: Awaited<ReturnType<typeof researchFixture>>,
    effect: { id: string; request: unknown },
  ) {
    const card = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      runId: f.run.id,
      botId,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: "Approve this exact CRM action",
          approvalEffectId: effect.id,
          status: "answered",
          answer: "allow",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    });
    await recruiting.appendEvent(prisma, {
      spaceId,
      threadId: f.thread.id,
      botId,
      runId: f.run.id,
      type: "effect.approval.answered",
      payload: {
        effectId: effect.id,
        messageId: card.id,
        askIndex: 0,
        answeredByUserId: userId,
        answer: "allow",
        requestHash: createHash("sha256").update(stableJsonValue(effect.request)).digest("hex"),
      },
    });
  }

  async function crmCandidateFixture(humanApproval = true) {
    const { f, prepared } = await mappedResearchFixture();
    const page = await recordCandidatePage(f, prepared, "crm-candidate", [
      canonicalCandidateRow("Example", "https://www.linkedin.com/in/example"),
    ]);
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: `crm-${f.run.id}`,
        name: "Synthetic CRM",
        transport: "http",
        assignments: {
          create: {
            spaceId,
            userId,
            botId,
            allowAllTools: false,
            allowedTools: ["get_crm_role", "crm_import_candidate"],
          },
        },
      },
    });
    const target = {
      mcpServerId: server.id,
      serverRevision: server.revision,
      organizationId: "10000000-0000-4000-8000-000000000001",
      crmRoleId: "20000000-0000-4000-8000-000000000002",
      crmClientId: "30000000-0000-4000-8000-000000000003",
      clientLabel: "Synthetic Client",
      roleLabel: "Engineer",
    };
    const read = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "mcp__crm__get_crm_role",
        idempotencyKey: `crm-read:${f.run.id}`,
        status: "completed",
        request: boundDirectApprovalRequest(
          {
            connectorId: "mcp",
            resourceId: server.id,
            resourceRevision: server.revision,
            toolName: "get_crm_role",
          },
          { p_org: target.organizationId, p_role: target.crmRoleId },
          "__rakazoCatalogTool",
        ) as Prisma.InputJsonValue,
        result: {
          structuredContent: {
            data: {
              role_spec_id: target.crmRoleId,
              client_id: target.crmClientId,
              client_label: target.clientLabel,
              role_label: target.roleLabel,
            },
          },
        },
      },
    });
    const bindInput = {
      operation: "bind" as const,
      roleId: f.role.role.id,
      expectedRoleRevision: f.role.role.revision,
      expectedBindingEffectId: null,
      crmRoleReadEffectId: read.id,
    };
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: f.run.id,
        kind: "recruiting_crm_target",
        idempotencyKey: `crm-bind:${f.run.id}`,
        status: "executing",
        request: bindInput,
      },
    });
    if (humanApproval) await approveCrmEffect(f, effect);
    const trusted = { ...f.lease, threadId: f.thread.id, botId };
    const saved = await recruiting.executeRecruitingCrmBinding(
      prisma,
      actor,
      { ...trusted, effectId: effect.id, effectRequest: bindInput },
      bindInput,
    );
    const input = {
      roleId: f.role.role.id,
      candidateKey: "linkedin:/in/example",
      bindingEffectId: effect.id,
      sourceEffectId: page.input.effectId,
      rowIndex: 0,
    };
    const resolved = (await recruiting.resolveRecruitingCrmImport(prisma, actor, trusted, input))!;
    const native = {
      effectKind: "mcp__crm__crm_import_candidate",
      effectRequest: boundDirectApprovalRequest(
        resolved.route,
        resolved.args,
        "__rakazoCatalogTool",
      ),
    };
    return { f, page, server, target, trusted, saved, input, native, resolved };
  }

  it("binds and claims internal CRM storage without human approval while retaining one native claim", async () => {
    const f = await crmCandidateFixture(false);
    const first = await recruiting.admitRecruitingCrmImport(
      prisma,
      actor,
      f.trusted,
      f.input,
      f.native,
    );
    const claim = { ...f.native, effectId: first.effect.id, from: "intended" as const };
    expect(
      await recruiting.claimRecruitingCrmImport(prisma, actor, f.trusted, f.input, claim),
    ).toBe(true);
    expect(
      await recruiting.claimRecruitingCrmImport(prisma, actor, f.trusted, f.input, claim),
    ).toBe(false);
    expect(
      await prisma.event.count({ where: { runId: f.f.run.id, type: "effect.approval.answered" } }),
    ).toBe(0);
  });
  it("reserves a CRM source import once and rechecks native human approval and current binding at dispatch", async () => {
    const f = await crmCandidateFixture();
    expect(
      (await recruiting.getRecruitingWorkspace(prisma, actor, { threadId: f.f.thread.id }))?.role,
    ).not.toHaveProperty("crmBindingEffectId");
    const [first, second] = await Promise.all([
      recruiting.admitRecruitingCrmImport(prisma, actor, f.trusted, f.input, f.native),
      recruiting.admitRecruitingCrmImport(prisma, actor, f.trusted, f.input, f.native),
    ]);
    expect(first.effect.id).toBe(second.effect.id);
    expect(
      await prisma.recruitingCrmImport.count({
        where: {
          bindingEffectId: f.input.bindingEffectId,
          pageId: f.input.sourceEffectId,
          rowIndex: 0,
        },
      }),
    ).toBe(1);
    await prisma.externalEffect.update({
      where: { id: first.effect.id },
      data: { status: "approved" },
    });
    await expect(
      recruiting.claimRecruitingCrmImport(prisma, actor, f.trusted, f.input, {
        ...f.native,
        effectId: first.effect.id,
        from: "approved",
      }),
    ).rejects.toThrow(IsolationError);
    await approveCrmEffect(f.f, first.effect);
    const canonical = await recruiting.resolveRecruitingCrmImport(
      prisma,
      actor,
      { ...f.trusted, approvedEffectId: first.effect.id },
      { ...f.input, candidateKey: "model-retargeted", rowIndex: 99 },
    );
    expect(canonical?.input).toEqual(f.input);
    await prisma.recruitingRole.update({
      where: { id: f.input.roleId },
      data: { crmBindingEffectId: null },
    });
    await expect(
      recruiting.claimRecruitingCrmImport(prisma, actor, f.trusted, f.input, {
        ...f.native,
        effectId: first.effect.id,
        from: "approved",
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    await prisma.recruitingRole.update({
      where: { id: f.input.roleId },
      data: { crmBindingEffectId: f.input.bindingEffectId },
    });
    expect(
      await recruiting.claimRecruitingCrmImport(prisma, actor, f.trusted, f.input, {
        ...f.native,
        effectId: first.effect.id,
        from: "approved",
      }),
    ).toBe(true);
  });

  it("rolls back native import allocation if its immutable source link cannot be written", async () => {
    const f = await crmCandidateFixture();
    const before = await prisma.externalEffect.count({ where: { runId: f.f.run.id } });
    const failure = new Error("Injected CRM source-link failure");
    const failing = prisma.$extends({
      query: {
        recruitingCrmImport: {
          async create({ args, query }) {
            await query(args);
            throw failure;
          },
        },
      },
    });
    await expect(
      recruiting.admitRecruitingCrmImport(
        failing as unknown as PrismaClient,
        actor,
        f.trusted,
        f.input,
        f.native,
      ),
    ).rejects.toThrow(failure);
    expect(await prisma.externalEffect.count({ where: { runId: f.f.run.id } })).toBe(before);
    expect(
      await prisma.recruitingCrmImport.count({ where: { pageId: f.input.sourceEffectId } }),
    ).toBe(0);
  });

  it("keeps historical CRM receipt membership visible after the current target is cleared", async () => {
    const f = await crmCandidateFixture();
    const admitted = await recruiting.admitRecruitingCrmImport(
      prisma,
      actor,
      f.trusted,
      f.input,
      f.native,
    );
    await prisma.externalEffect.update({
      where: { id: admitted.effect.id },
      data: {
        status: "completed",
        result: {
          structuredContent: {
            data: {
              candidate_id: "40000000-0000-4000-8000-000000000004",
              source_id: "50000000-0000-4000-8000-000000000005",
              membership_id: "60000000-0000-4000-8000-000000000006",
              organization_id: f.target.organizationId,
              role_spec_id: f.target.crmRoleId,
              linkedin_identity: "/in/example",
              source_file: f.resolved.args.p_source_file,
            },
          },
        },
      },
    });
    const identities = await recruiting.listRecruitingRoleCandidateIdentities(
      prisma,
      actor,
      f.input.roleId,
      f.target,
    );
    expect(identities.find((row) => row.key === f.input.candidateKey)?.crmCandidateIds).toEqual([
      "40000000-0000-4000-8000-000000000004",
    ]);
    await expect(
      recruiting.listRecruitingRoleCandidateIdentities(prisma, actor, f.input.roleId, {
        ...f.target,
        crmRoleId: "77777777-7777-4777-8777-777777777777",
      }),
    ).rejects.toThrow(/binding changed/);
    const storedScope = {
      userId,
      spaceId,
      mcpServerId: f.server.id,
      organizationId: f.target.organizationId,
    };
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        ...storedScope,
        crmRoleId: f.target.crmRoleId,
        clientId: f.target.crmClientId,
        clientLabel: f.target.clientLabel,
        roleLabel: f.target.roleLabel,
        syncedAt: new Date(),
      },
    });
    const crmPerson = await prisma.recruitingCrmContact.create({
      data: {
        ...storedScope,
        crmCandidateId: "40000000-0000-4000-8000-000000000004",
        name: "Updated CRM name",
        identityKey: "li:linkedin.com/in/changed-profile",
        linkedinUrl: "https://linkedin.com/in/changed-profile",
        email: "receipt-person@example.test",
        contactStatus: "found",
        outreachStatus: "contacted",
        clientLabel: f.target.clientLabel,
        roleLabel: f.target.roleLabel,
        syncedAt: new Date(),
      },
    });
    await prisma.recruitingCrmRoleContact.create({
      data: { roleId: crmRole.id, contactId: crmPerson.id, syncedAt: new Date() },
    });
    const accountRows = () =>
      listBuilt(prisma, actor, {
        filters: { roleIds: [f.input.roleId] },
      });
    expect(
      (await accountRows()).items.find((row) => row.personKey === f.input.candidateKey)?.email,
    ).toBe("receipt-person@example.test");
    const accountPerson = (await accountRows()).items.find(
      (row) => row.personKey === f.input.candidateKey,
    )!;
    expect(accountPerson.roles.map((role) => role.id)).toContain(f.input.roleId);
    expect(accountPerson.roles.map((role) => role.id)).not.toContain(`crm:${crmRole.id}`);
    expect(
      (await recruiting.recruitingContactFacets(prisma, actor)).roles.map((role) => role.id),
    ).not.toContain(`crm:${crmRole.id}`);
    const decoy = await prisma.recruitingCrmContact.create({
      data: {
        ...storedScope,
        crmCandidateId: "40000000-0000-4000-8000-000000000009",
        name: "Different saved person",
        email: "separate-contact@example.test",
        identityKey: "li:linkedin.com/in/example",
        contactStatus: "found",
        outreachStatus: "",
        clientLabel: f.target.clientLabel,
        roleLabel: f.target.roleLabel,
        syncedAt: new Date(),
      },
    });
    const separate = await listBuilt(prisma, actor, {
      filters: { query: "separate-contact@example.test" },
    });
    expect(separate.items.map((person) => person.personKey)).toEqual([`crm:${decoy.id}`]);
    await prisma.recruitingCrmContact.delete({ where: { id: decoy.id } });
    await prisma.recruitingRole.update({
      where: { id: f.input.roleId },
      data: { crmBindingEffectId: null },
    });
    await prisma.mcpServer.update({ where: { id: f.server.id }, data: { enabled: false } });
    expect(
      (await accountRows()).items.find((row) => row.personKey === f.input.candidateKey)?.email,
    ).toBeNull();
    const candidates = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.input.roleId,
    });
    expect(candidates.crmTarget).toBeNull();
    expect(candidates.items[0]?.crm).toBeNull();
    const sources = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: f.input.roleId,
      candidateKey: f.input.candidateKey,
    });
    expect(sources.items[0]?.crmImports[0]).toMatchObject({
      status: "synced",
      target: f.target,
      receipt: { source_file: f.resolved.args.p_source_file },
    });
  });

  it("indexes every raw row, deduplicates only canonical profiles and pages using real totals", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const first = await recordCandidatePage(
      f,
      prepared,
      "candidate-first",
      [
        canonicalCandidateRow("Example", "https://linkedin.com/in/Example?trk=source"),
        canonicalCandidateRow("Repeated", "https://www.linkedin.com/in/EXAMPLE/"),
        null as unknown as Prisma.InputJsonValue,
        {
          Name: "Unmapped name",
          _sources: { profile: "https://www.linkedin.com/in/NotAnIdentity" },
        },
      ],
      { observedAt: new Date("2026-10-16T00:00:00Z"), cursor: "exact-input-cursor" },
    );
    const latest = await recordCandidatePage(
      f,
      prepared,
      "candidate-next",
      [
        canonicalCandidateRow(
          "Example newest",
          "https://www.linkedin.com/in/example",
          "New Company",
        ),
        canonicalCandidateRow("Other", "https://www.linkedin.com/in/other"),
      ],
      { observedAt: new Date("2026-10-16T01:00:00Z") },
    );
    const page = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      limit: 2,
      sort: "name",
    });
    expect(page.total).toBe(4);
    expect(page.items).toHaveLength(2);
    // The roles table reads the same total for many roles at once.
    expect(
      (await recruiting.countRoleResults(prisma, actor, [f.role.role.id])).get(f.role.role.id),
    ).toBe(4);
    expect(page.counts).toEqual({
      sourceRows: 6,
      candidates: 4,
      identifiedCandidates: 2,
      shortlisted: 0,
    });
    const next = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      limit: 2,
      sort: "name",
      cursor: page.nextCursor!,
    });
    expect(new Set([...page.items, ...next.items].map((item) => item.candidateKey)).size).toBe(4);
    expect(next.nextCursor).toBeNull();
    // Jumping to a numbered page reads the same rows as walking there by cursor.
    const jumped = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      limit: 2,
      sort: "name",
      offset: 2,
    });
    expect(jumped.items.map((item) => item.candidateKey)).toEqual(
      next.items.map((item) => item.candidateKey),
    );
    expect(jumped.total).toBe(4);
    const filtered = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      query: "new company",
    });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]).toMatchObject({
      candidateKey: "linkedin:/in/example",
      name: "Example newest",
      company: "New Company",
      discoveryCount: 3,
    });
    const sources = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: f.role.role.id,
      candidateKey: "linkedin:/in/example",
      limit: 1,
    });
    expect(sources.total).toBe(3);
    expect(sources.items[0]).toMatchObject({
      effectId: latest.input.effectId,
      rowIndex: 0,
      observedAt: "2026-10-16T01:00:00.000Z",
    });
    expect(sources.nextCursor).not.toBeNull();
    const older = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: f.role.role.id,
      candidateKey: "linkedin:/in/example",
      limit: 1,
      cursor: sources.nextCursor!,
    });
    expect(older.items[0]).toMatchObject({
      roleRevisionId: prepared.action.roleRevisionId,
      effectId: first.input.effectId,
      rowIndex: 1,
      artifactRef: {
        artifactId: first.saved.outputArtifact.id,
        sha256: first.saved.outputArtifact.hash,
      },
      requestCursor: "exact-input-cursor",
      outputId: "output-candidate-first",
    });
    const last = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: f.role.role.id,
      candidateKey: "linkedin:/in/example",
      limit: 1,
      cursor: older.nextCursor!,
    });
    expect(last.items[0]).toMatchObject({ effectId: first.input.effectId, rowIndex: 0 });
    expect(last.nextCursor).toBeNull();
    await expect(
      recruiting.listRecruitingCandidateSources(
        prisma,
        { ...actor, userId: otherUserId },
        { roleId: f.role.role.id, candidateKey: "linkedin:/in/example" },
      ),
    ).rejects.toThrow(IsolationError);
    expect(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId: f.role.role.id } }),
    ).toBe(6);
    const unresolved = [...page.items, ...next.items].filter((item) => item.linkedinUrl === null);
    expect(unresolved).toHaveLength(2);
    expect(unresolved.every((item) => item.name === null && item.issues.length > 0)).toBe(true);
  });

  it("score-sorts a role whose several saved results carry provider cell objects", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const cell = (value: number) => ({ value, source_id: "91872", source_ids: ["d7203"] });
    const rows = (scores: [string, number, number][]) =>
      scores.map(([key, rank, score]) => ({
        ...canonicalCandidateRow(`Cell ${key}`, `https://www.linkedin.com/in/cell-${key}`),
        rank: cell(rank),
        match_score: cell(score),
      }));
    let selectedPage = "";
    for (const [label, day, scores] of [
      [
        "cells-1",
        "17",
        [
          ["a", 1, 90],
          ["b", 2, 80],
          ["c", 3, 70],
        ],
      ],
      [
        "cells-2",
        "18",
        [
          ["a", 3, 40],
          ["b", 2, 50],
          ["c", 1, 60],
        ],
      ],
      [
        "cells-3",
        "19",
        [
          ["a", 2, 62],
          ["b", 3, 45],
          ["c", 1, 82],
        ],
      ],
    ] as const)
      selectedPage = (
        await recordCandidatePage(f, prepared, label, rows(scores as never), {
          observedAt: new Date(`2026-10-${day}T00:00:00Z`),
          cursor: label,
        })
      ).input.effectId;
    const page = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "score",
      sourceEffectId: selectedPage,
    });
    expect(page.sortAvailability.score).toBe(true);
    expect(page.items.map((item) => [item.candidateKey, item.match?.score])).toEqual([
      ["linkedin:/in/cell-c", 82],
      ["linkedin:/in/cell-a", 62],
      ["linkedin:/in/cell-b", 45],
    ]);
    // A list already sorted by name still offers the score sort.
    const byName = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "name",
      sourceEffectId: selectedPage,
    });
    expect(byName.sortAvailability).toMatchObject({ rank: true, score: true });
  });

  it("lists the newest search's people by default and each earlier search on its own", async () => {
    const { f, prepared } = await mappedResearchFixture();
    for (const [key, day] of [
      ["first", "17"],
      ["second", "18"],
      ["third", "19"],
    ] as const)
      await recordCandidatePage(
        f,
        prepared,
        `searches-${key}`,
        [canonicalCandidateRow(`Search ${key}`, `https://www.linkedin.com/in/search-${key}`)],
        { observedAt: new Date(`2026-10-${day}T00:00:00Z`), cursor: `searches-${key}` },
      );
    const roleId = f.role.role.id;
    for (const [id, seq, at] of [
      ["searches-ask-1", 1, "2026-10-16T12:00:00Z"],
      ["searches-ask-2", 2, "2026-10-18T12:00:00Z"],
    ] as const)
      await prisma.recruitingSearchRequest.create({
        data: { roleId, sourceMessageId: id, sourceSeq: seq, target: 10, afterRound: 0, createdAt: new Date(at) },
      });
    const keys = async (search?: string) => {
      const page = await recruiting.listRecruitingCandidates(prisma, actor, {
        roleId,
        sort: "name",
        ...(search ? { search } : {}),
      });
      return { keys: page.items.map((item) => item.candidateKey), page };
    };
    const latest = await keys("latest");
    expect(latest.keys).toEqual(["linkedin:/in/search-third"]);
    expect(latest.page.search).toBe("searches-ask-2");
    expect(latest.page.searches?.map((search) => search.id)).toEqual([
      "searches-ask-1",
      "searches-ask-2",
    ]);
    expect((await keys("searches-ask-1")).keys).toEqual([
      "linkedin:/in/search-first",
      "linkedin:/in/search-second",
    ]);
    const all = await keys("all");
    expect(all.keys).toHaveLength(3);
    expect(all.page.search).toBeNull();
    // Callers that name no search, such as the agent's tools, keep reading everyone.
    expect((await keys()).page.searches).toBeUndefined();
  });

  it("keeps historical grading batches accessible without counting their self-scores as Exa", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const row = (key: string, score: number) => ({
      ...canonicalCandidateRow(`Graded ${key}`, `https://www.linkedin.com/in/graded-${key}`),
      match_score: score,
      match_tier: score >= 80 ? "Strong" : "Partial",
    });
    const historical = await recordCandidatePage(
      f,
      prepared,
      "grade-1",
      [row("a", 90), row("b", 40)],
      {
        observedAt: new Date("2026-10-17T00:00:00Z"),
        cursor: "grade-1",
      },
    );
    await recordCandidatePage(f, prepared, "grade-2", [row("c", 60)], {
      observedAt: new Date("2026-10-18T00:00:00Z"),
      cursor: "grade-2",
    });
    const list = () =>
      recruiting.listRecruitingCandidates(prisma, actor, { roleId: f.role.role.id, sort: "score" });
    expect(
      (await list()).items.every(
        (item) => item.ranking?.source === "none" && item.match?.score === null,
      ),
    ).toBe(true);
    await prisma.run.update({
      where: { id: f.run.id },
      data: { clientNonce: `${recruiting.RECRUITING_GRADE_NONCE_PREFIX}${f.thread.id}:batch` },
    });
    expect(
      (await list()).items.every(
        (item) => item.ranking?.source === "none" && item.match?.score === null,
      ),
    ).toBe(true);
    const original = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sourceEffectId: historical.input.effectId,
      sort: "score",
    });
    expect(original.items.map((item) => item.match?.score)).toEqual([90, 40]);
  });

  it("keeps a person's verdicts once per requirement revision, apart from their saved rows", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const roleId = f.role.role.id;
    const row = (key: string) =>
      canonicalCandidateRow(`Judged ${key}`, `https://www.linkedin.com/in/judged-${key}`);
    await recordCandidatePage(f, prepared, "judged", [row("a"), row("b")]);
    await prisma.$executeRaw`UPDATE "recruiting_candidate_occurrences" SET "report" = '{"fields": [], "sourceUrls": []}'
      WHERE "roleId" = ${roleId}`;
    const a = "linkedin:/in/judged-a";
    const b = "linkedin:/in/judged-b";
    // Two passes at once: each person is taken by one of them only.
    const [first, second] = await Promise.all([
      recruiting.claimRecruitingAssessments(prisma, roleId, 1, [a, b], "Not checked - waiting"),
      recruiting.claimRecruitingAssessments(prisma, roleId, 1, [a, b], "Not checked - waiting"),
    ]);
    expect([...first, ...second].sort()).toEqual([a, b]);
    const verdicts = (level: string) => [{ id: "spark", statement: "Spark", level, confidence: 1 }];
    // Verdicts replace a mark; a later mark never replaces verdicts.
    expect(
      await recruiting.saveRecruitingAssessments(prisma, roleId, [
        {
          candidateKey: a,
          requirementsRevision: 1,
          criteria: verdicts("strong"),
          summary: "Met - Spark",
          locationTag: "In Atlanta",
        },
        {
          candidateKey: b,
          requirementsRevision: 1,
          criteria: null,
          summary: "Not checked - profile not read",
          locationTag: null,
        },
      ]),
    ).toEqual(expect.arrayContaining([a, b]));
    expect(
      await recruiting.saveRecruitingAssessments(
        prisma,
        roleId,
        [
          {
            candidateKey: a,
            requirementsRevision: 1,
            criteria: null,
            summary: "Not checked - again",
            locationTag: null,
          },
          {
            candidateKey: a,
            requirementsRevision: 1,
            criteria: verdicts("partial"),
            summary: "Partial - Spark",
            locationTag: null,
          },
        ].slice(0, 1),
      ),
    ).toEqual([]);
    expect(
      await recruiting.saveRecruitingAssessments(prisma, roleId, [
        {
          candidateKey: a,
          requirementsRevision: 1,
          criteria: verdicts("partial"),
          summary: "Partial - Spark",
          locationTag: null,
        },
      ]),
    ).toEqual([]);
    // The recruiter's re-check replaces them.
    expect(
      await recruiting.saveRecruitingAssessments(
        prisma,
        roleId,
        [
          {
            candidateKey: a,
            requirementsRevision: 1,
            criteria: verdicts("partial"),
            summary: "Partial - Spark",
            locationTag: null,
          },
        ],
        { replace: true },
      ),
    ).toEqual([a]);
    // A taken person is not taken again until the pass is given up on.
    expect(
      await recruiting.claimRecruitingAssessments(
        prisma,
        roleId,
        1,
        [a, b],
        "Not checked - waiting",
      ),
    ).toEqual([]);
    const assessments = await recruiting.readRecruitingAssessments(prisma, roleId);
    expect(assessments.get(a)).toMatchObject({
      summary: "Partial - Spark",
      criteria: verdicts("partial"),
    });
    expect(assessments.get(b)).toMatchObject({
      summary: "Not checked - profile not read",
      criteria: null,
    });
    // Results shows them as the person's report lines; the saved rows hold only what was returned.
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, { roleId });
    const lines = (key: string) =>
      listed.items
        .find((item) => item.candidateKey === key)
        ?.latestSource?.report?.fields.filter((field) => /assessment|tag/i.test(field.label))
        .map((field) => field.value);
    expect(lines(a)).toEqual(["Partial - Spark"]);
    expect(lines(b)).toEqual(["Not checked - profile not read"]);
  });

  it("moves verdicts saved on rows into assessments and back", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const roleId = f.role.role.id;
    const key = "linkedin:/in/moved-a";
    await recordCandidatePage(
      f,
      prepared,
      "moved-old",
      [canonicalCandidateRow("Moved A", "https://www.linkedin.com/in/moved-a")],
      { observedAt: new Date("2026-10-17T00:00:00Z"), cursor: "moved-old" },
    );
    await recordCandidatePage(
      f,
      prepared,
      "moved-new",
      [canonicalCandidateRow("Moved A", "https://www.linkedin.com/in/moved-a")],
      { observedAt: new Date("2026-10-18T00:00:00Z"), cursor: "moved-new" },
    );
    const criteria = [{ id: "spark", statement: "Spark", level: "strong", confidence: 1 }];
    // As rows were judged before: verdicts in the match cells, lines in the report.
    await prisma.$executeRaw`UPDATE "recruiting_candidate_occurrences"
      SET "matchFields" = "matchFields" || ${JSON.stringify({ criteria, requirementsRevision: 1 })}::jsonb,
        "report" = jsonb_build_object('sourceUrls', '[]'::jsonb, 'fields', ${JSON.stringify([
          { label: "Requirements assessment", value: "Met - Spark", sourceUrls: [] },
          { label: "Location tag", value: "In Atlanta", sourceUrls: [] },
        ])}::jsonb)
      WHERE "roleId" = ${roleId}`;
    // Replay the historical schema in its own namespace. The original migration drops and
    // recreates its assessments table, so it must never target another test's current records.
    const dir = "../../db/prisma/migrations/20261129213000_person_assessments/";
    const migrate = await readFile(new URL(dir + "migration.sql", import.meta.url), "utf8");
    const revert = await readFile(new URL(dir + "down.sql", import.meta.url), "utf8");
    const db = createDb(databaseUrl!);
    const session = await db.pool.connect();
    const schema = `assessment_migration_${process.pid}_${Date.now()}`;
    try {
      await session.query("BEGIN");
      await session.query(`CREATE SCHEMA "${schema}"`);
      await session.query(`SET LOCAL search_path TO "${schema}", public`);
      await session.query(
        "CREATE TABLE recruiting_assessments AS SELECT * FROM public.recruiting_assessments WITH NO DATA",
      );
      await session.query(
        'CREATE TABLE recruiting_candidate_occurrences AS SELECT * FROM public.recruiting_candidate_occurrences WHERE "roleId" = $1',
        [roleId],
      );
      const assess = async () =>
        (
          await session.query(
            'SELECT "candidateKey", "requirementsRevision", criteria, summary, "locationTag" FROM recruiting_assessments WHERE "roleId"=$1',
            [roleId],
          )
        ).rows;
      await session.query(migrate);
      expect(await assess()).toEqual([
        {
          candidateKey: key,
          requirementsRevision: 1,
          criteria,
          summary: "Met - Spark",
          locationTag: "In Atlanta",
        },
      ]);
      const saved = await session.query(
        'SELECT "matchFields",report FROM recruiting_candidate_occurrences',
      );
      for (const row of saved.rows) {
        expect(row.matchFields).not.toHaveProperty("criteria");
        expect(JSON.stringify(row.report)).not.toContain("Requirements assessment");
      }
      await session.query(revert);
      const back = await session.query(
        "SELECT count(*)::int AS n FROM recruiting_candidate_occurrences WHERE \"matchFields\" ? 'criteria'",
      );
      expect(back.rows[0].n).toBe(1);
      await session.query(migrate);
      expect((await assess())[0]?.summary).toBe("Met - Spark");
    } finally {
      await session.query("ROLLBACK");
      session.release();
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("keeps the first grade a person got; a letter grade is no grade", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const row = (key: string, tier: string) => ({
      ...canonicalCandidateRow(`First ${key}`, `https://www.linkedin.com/in/first-${key}`),
      match_score: 50,
      match_tier: tier,
    });
    await recordCandidatePage(f, prepared, "first-old", [row("a", "Partial"), row("c", "A")], {
      observedAt: new Date("2026-10-17T00:00:00Z"),
      cursor: "first-old",
    });
    await recordCandidatePage(
      f,
      prepared,
      "first-new",
      [row("a", "Strong"), row("c", "Promising")],
      {
        observedAt: new Date("2026-10-18T00:00:00Z"),
        cursor: "first-new",
      },
    );
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "ranking",
    });
    expect(
      Object.fromEntries(listed.items.map((item) => [item.candidateKey, item.ranking?.grade])),
    ).toEqual({ "linkedin:/in/first-a": null, "linkedin:/in/first-c": null });
    expect(
      (
        await prisma.recruitingCandidate.findMany({
          where: { roleId: f.role.role.id },
          orderBy: { candidateKey: "asc" },
          select: { grade: true },
        })
      ).map((candidate) => candidate.grade),
    ).toEqual(["Partial", "Promising"]);
  });

  it("preserves historical tiers while the current role ranking waits for an original Exa grade", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const row = (key: string, score: number, tier: Prisma.InputJsonValue) => ({
      ...canonicalCandidateRow(`Ranking ${key}`, `https://www.linkedin.com/in/ranking-${key}`),
      match_score: score,
      match_tier: tier,
    });
    await recordCandidatePage(f, prepared, "ranking-old", [row("a", 90.5, { value: "Strong" })], {
      observedAt: new Date("2026-10-17T00:00:00Z"),
      cursor: "ranking-old",
    });
    await recordCandidatePage(f, prepared, "ranking-latest", [row("b", 60, "Partial")], {
      observedAt: new Date("2026-10-18T00:00:00Z"),
      cursor: "ranking-latest",
    });
    const list = () =>
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "ranking",
      });
    // A tier the search saved with the person is their grade: no separate grading page needed.
    const graded = await list();
    expect(
      graded.items.map((item) => [
        item.candidateKey,
        item.ranking?.source,
        item.ranking?.grade,
        item.ranking?.group,
        item.ranking?.score,
      ]),
    ).toEqual([
      ["linkedin:/in/ranking-a", "none", null, "unscored", null],
      ["linkedin:/in/ranking-b", "none", null, "unscored", null],
    ]);
    expect(graded.items[1]?.ranking?.sourceEffectId).toBe(null);
    const historical = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "name",
      limit: 1,
    });
    expect(historical.items[0]).toMatchObject({
      candidateKey: "linkedin:/in/ranking-a",
      ranking: { grade: null, group: "unscored" },
      qualification: { state: "pending" },
    });
    const first = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "ranking",
      limit: 1,
    });
    expect(first.nextCursor).not.toBeNull();
    const second = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "ranking",
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items[0]?.candidateKey).toBe("linkedin:/in/ranking-b");
    // A person the recruiter turned down sorts last in Best match, also across pages
    // (production review 12-14: a rejected person still led the list).
    await prisma.recruitingCandidate.update({
      where: {
        roleId_candidateKey: { roleId: f.role.role.id, candidateKey: "linkedin:/in/ranking-a" },
      },
      data: { verdict: { fit: "not_fit" } },
    });
    const declinedFirst = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "ranking",
      limit: 1,
    });
    expect(declinedFirst.items[0]?.candidateKey).toBe("linkedin:/in/ranking-b");
    const declinedSecond = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "ranking",
      limit: 1,
      cursor: declinedFirst.nextCursor!,
    });
    expect(declinedSecond.items[0]).toMatchObject({
      candidateKey: "linkedin:/in/ranking-a",
      ranking: { group: "unscored" },
    });
  });

  it("sorts a result answered on 0–10 by the score the search sent, unconverted", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const row = (key: string, match: Prisma.InputJsonObject) => ({
      ...canonicalCandidateRow(`Ten ${key}`, `https://www.linkedin.com/in/ten-${key}`),
      ...match,
    });
    const source = await recordCandidatePage(f, prepared, "match-ten", [
      row("a", { match_score: { value: 8.5 } }),
      row("b", { match_score: "6" }),
      row("c", { score: "7/10" }),
      row("d", { match_score: null }),
    ]);
    const page = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "score",
      sourceEffectId: source.input.effectId,
    });
    expect(page.items.map((item) => [item.candidateKey, item.match?.score])).toEqual([
      ["linkedin:/in/ten-a", 8.5],
      ["linkedin:/in/ten-b", 6],
      // "7/10" is not a number the search sent.
      ["linkedin:/in/ten-c", null],
      ["linkedin:/in/ten-d", null],
    ]);
  });

  it("orders native ranks, tiers and scores across numeric, tie and unknown cursor boundaries with source proof", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const row = (key: string, match: Prisma.InputJsonObject) => ({
      ...canonicalCandidateRow(`Order ${key}`, `https://www.linkedin.com/in/order-${key}`),
      ...match,
    });
    const original = await recordCandidatePage(
      f,
      prepared,
      "match-original",
      [
        row("a", { updated_rank: { value: 10 }, match_tier: { value: "Strong" }, match_score: 55 }),
        row("b", { updated_rank: 2, match_tier: "Promising", match_score: { value: 72.5 } }),
        row("c", {
          updated_rank: { value: 1 },
          match_tier: { value: "Uncertain" },
          match_score: 72.5,
        }),
        row("d", {
          updated_rank: { value: 2 },
          match_tier: { value: "Partial" },
          match_score: { value: 0 },
        }),
        row("e", { rank: 1, match_tier: "Unrecognized", match_score: null }),
        row("f", { updated_rank: null, match_tier: "Strong", match_score: "90" }),
        row("g", { updated_rank: "3", match_tier: null, match_score: { value: true } }),
        row("h", { updated_rank: 1.5, match_score: { value: -0.5 } }),
        row("i", { updated_rank: -1 }),
        row("j", { updated_rank: 9007199254740992 }),
      ],
      { observedAt: new Date("2026-10-16T00:00:00Z") },
    );
    const key = (suffix: string) => `linkedin:/in/order-${suffix}`;
    let rankCursor: string | undefined;
    let scoreCursor: string | undefined;
    for (const [sort, expected] of [
      ["rank", ["c", "e", "b", "d", "g", "a", "f", "h", "i", "j"]],
      ["tier", ["a", "f", "b", "d", "c", "e", "g", "h", "i", "j"]],
      ["score", ["f", "b", "c", "a", "d", "h", "e", "g", "i", "j"]],
    ] as const) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await recruiting.listRecruitingCandidates(prisma, actor, {
          roleId: f.role.role.id,
          sort,
          sourceEffectId: original.input.effectId,
          limit: 3,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.total).toBe(10);
        seen.push(...page.items.map((item) => item.candidateKey));
        cursor = page.nextCursor ?? undefined;
        if (sort === "rank" && !rankCursor) rankCursor = cursor;
        if (sort === "score" && !scoreCursor) scoreCursor = cursor;
      } while (cursor);
      expect(seen).toEqual(expected.map(key));
      expect(new Set(seen).size).toBe(10);
    }
    await expect(
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "tier",
        cursor: rankCursor,
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    const compact = await recordCandidatePage(f, prepared, "match-omitted", [row("a", {})], {
      observedAt: new Date("2026-10-16T01:00:00Z"),
    });
    await expect(
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "score",
        cursor: scoreCursor,
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    const unavailable = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "score",
    });
    // A newer result without scores keeps the role's newest scored result sortable.
    expect(unavailable.sortAvailability.score).toBe(false);
    const saved = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "score",
      sourceEffectId: original.input.effectId,
    });
    expect(saved.sortAvailability.score).toBe(true);
    expect(saved.items.map((item) => item.candidateKey)).toEqual(
      ["f", "b", "c", "a", "d", "h", "e", "g", "i", "j"].map(key),
    );
    // Shown as the search sent them: no rounding, no clamping.
    expect(saved.items.map((item) => item.match?.score)).toEqual([
      90,
      72.5,
      72.5,
      55,
      0,
      -0.5,
      null,
      null,
      null,
      null,
    ]);
    await expect(
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "score",
        sourceEffectId: compact.input.effectId,
        cursor: scoreCursor,
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    await expect(
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "rank",
        cursor: rankCursor,
      }),
    ).rejects.toThrow(recruiting.RecruitingConflictError);
    expect(
      (
        await recruiting.listRecruitingCandidates(prisma, actor, {
          roleId: f.role.role.id,
          sort: "rank",
          sourceEffectId: original.input.effectId,
          limit: 10,
        })
      ).items.map((item) => item.candidateKey),
    ).toEqual(["c", "e", "b", "d", "g", "a", "f", "h", "i", "j"].map(key));
    await recordCandidatePage(
      f,
      prepared,
      "match-cleared",
      [row("b", { updated_rank: null, match_tier: null })],
      {
        observedAt: new Date("2026-10-16T02:00:00Z"),
      },
    );
    expect(
      (
        await recruiting.listRecruitingCandidates(prisma, actor, {
          roleId: f.role.role.id,
          sort: "rank",
          sourceEffectId: original.input.effectId,
          limit: 10,
        })
      ).items.map((item) => item.candidateKey),
    ).toEqual(["c", "e", "b", "d", "g", "a", "f", "h", "i", "j"].map(key));
    await prisma.artifact.update({
      where: { id: original.saved.outputArtifact.id },
      data: { hash: "f".repeat(64) },
    });
    expect(
      (
        await recruiting.listRecruitingCandidates(prisma, actor, {
          roleId: f.role.role.id,
          sort: "recent",
          query: "Order a",
        })
      ).items[0]?.latestSource?.effectId,
    ).toBe(compact.input.effectId);
    await expect(
      recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "rank",
        sourceEffectId: original.input.effectId,
        query: "Order a",
      }),
    ).rejects.toThrow(IsolationError);
  });

  it("retains omitted profile fields but preserves explicit null, invalid and blank updates", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const profile = canonicalCandidateRow("Example", "https://www.linkedin.com/in/example");
    await recordCandidatePage(f, prepared, "profile-full", [profile], {
      observedAt: new Date("2026-10-16T00:00:00Z"),
    });
    const compact = { name: profile.name, linkedin_url: profile.linkedin_url, updated_rank: 1 };
    const latest = await recordCandidatePage(f, prepared, "profile-compact", [compact], {
      observedAt: new Date("2026-10-16T01:00:00Z"),
    });
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      query: "Example Company",
    });
    expect(listed.total).toBe(1);
    expect(listed.items[0]).toMatchObject({
      title: "Engineer",
      company: "Example Company",
      location: "London",
      evidenceUrls: ["https://example.test/project"],
      latestSource: { effectId: latest.input.effectId, rowIndex: 0 },
    });
    await recordCandidatePage(
      f,
      prepared,
      "profile-unknown",
      [{ ...compact, current_title: null, current_company: 42, location: " " }],
      { observedAt: new Date("2026-10-16T02:00:00Z") },
    );
    const final = await recordCandidatePage(f, prepared, "profile-compact-again", [compact], {
      observedAt: new Date("2026-10-16T03:00:00Z"),
    });
    const unknown = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
    });
    expect(unknown.items[0]).toMatchObject({
      title: null,
      company: null,
      location: null,
      evidenceUrls: ["https://example.test/project"],
      latestSource: { effectId: final.input.effectId, rowIndex: 0 },
    });
    expect(
      (
        await recruiting.listRecruitingCandidates(prisma, actor, {
          roleId: f.role.role.id,
          query: "Example Company",
        })
      ).total,
    ).toBe(0);
  });

  it("keeps historical schemas unresolved and marks zero-row native pages without sentinel candidates", async () => {
    const { f, prepared } = await mappedResearchFixture();
    // An older round named no output schema.
    (prepared.action as { candidateOutputSchema: string | null }).candidateOutputSchema = null;
    await recordCandidatePage(f, prepared, "historical-candidate", [
      canonicalCandidateRow(
        "Never infer historical columns",
        "https://www.linkedin.com/in/historical",
      ),
    ]);
    const empty = await recordCandidatePage(f, prepared, "empty-candidate-page", []);
    const list = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
    });
    expect(list.total).toBe(1);
    expect(list.counts).toMatchObject({ sourceRows: 1, identifiedCandidates: 0 });
    expect(list.items[0]).toMatchObject({
      name: null,
      linkedinUrl: null,
      issues: ["historical_schema_unknown"],
    });
    expect(
      await prisma.recruitingCandidatePage.findUniqueOrThrow({
        where: { effectId: empty.input.effectId },
      }),
    ).toMatchObject({ rowCount: 0 });
  });

  it("backfills only recorded shortlist event dates", async () => {
    const sql = await readFile(
      new URL(
        "../../db/prisma/migrations/20261023171000_recruiting_candidate_shortlisted_at/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'CREATE TEMP TABLE "messages" ("id" TEXT PRIMARY KEY, "createdAt" TIMESTAMP(3)) ON COMMIT DROP',
      );
      await tx.$executeRawUnsafe(
        'CREATE TEMP TABLE "recruiting_candidates" ("candidateKey" TEXT PRIMARY KEY, "shortlisted" BOOLEAN, "shortlistMessageId" TEXT) ON COMMIT DROP',
      );
      await tx.$executeRawUnsafe(`INSERT INTO "messages" VALUES ('event', '2026-10-01T12:00:00Z')`);
      await tx.$executeRawUnsafe(
        `INSERT INTO "recruiting_candidates" VALUES ('known', true, 'event'), ('unknown', true, null), ('removed', false, 'event')`,
      );
      for (const statement of sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((part) => part.trim()))
        await tx.$executeRawUnsafe(statement);
      const rows = await tx.$queryRaw<
        { candidateKey: string; shortlistedAt: Date | null }[]
      >`SELECT "candidateKey", "shortlistedAt" FROM "recruiting_candidates" ORDER BY "candidateKey"`;
      expect(rows).toEqual([
        { candidateKey: "known", shortlistedAt: new Date("2026-10-01T12:00:00Z") },
        { candidateKey: "removed", shortlistedAt: null },
        { candidateKey: "unknown", shortlistedAt: null },
      ]);
    });
  });

  it("persists private notes and reads reminders across both person keys", async () => {
    const f = await roleRunFixture();
    const keys = ["sourced:profile-fixture", "crm:profile-fixture"];
    const note = await recruiting.createRecruitingCandidateNote(prisma, actor, {
      candidateKey: keys[0]!,
      roleId: f.role.role.id,
      body: "Follow up next week",
    });
    await recruiting.createRecruitingCandidateNote(prisma, actor, {
      candidateKey: keys[1]!,
      body: "Second source",
    });
    const other = { ...actor, userId: otherUserId };
    expect(
      (await recruiting.listRecruitingCandidateNotes(prisma, other, { candidateKeys: keys })).items,
    ).toEqual([]);
    await expect(
      recruiting.updateRecruitingCandidateNote(prisma, other, { id: note.id, body: "not allowed" }),
    ).rejects.toThrow(IsolationError);
    await recruiting.updateRecruitingCandidateNote(prisma, actor, {
      id: note.id,
      body: "Updated note",
    });
    expect(
      (await recruiting.listRecruitingCandidateNotes(prisma, actor, { candidateKeys: keys })).items,
    ).toHaveLength(2);
    await recruiting.deleteRecruitingCandidateNote(prisma, actor, note.id);
    expect(
      (await prisma.recruitingCandidateNote.findUniqueOrThrow({ where: { id: note.id } }))
        .deletedAt,
    ).not.toBeNull();
    expect(
      (await recruiting.listRecruitingCandidateNotes(prisma, actor, { candidateKeys: keys })).items,
    ).toHaveLength(1);
    for (const candidateKey of keys)
      await recruiting.createRecruitingReminder(prisma, actor, {
        candidateKey,
        title: "Call",
        dueAt: "2026-10-23T00:00:00Z",
      });
    expect(
      (await recruiting.listRecruitingReminders(prisma, actor, { candidateKeys: keys })).items,
    ).toHaveLength(2);
    expect(
      (await recruiting.listRecruitingReminders(prisma, other, { candidateKeys: keys })).items,
    ).toHaveLength(0);
  });

  it("offers score sort when provider scores are numeric strings and rank is Unknown", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const source = await recordCandidatePage(
      f,
      prepared,
      "simulation-shape",
      [45, 35, "Unknown"].map((score, i) => ({
        ...canonicalCandidateRow(`Sim ${i}`, `https://www.linkedin.com/in/sim-${i}`),
        rank: { value: "Unknown" },
        match_score: { value: typeof score === "number" ? String(score) : score },
      })) as never,
    );
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "score",
      sourceEffectId: source.input.effectId,
    });
    expect(listed.sortAvailability).toEqual({ rank: false, tier: false, score: true });
    expect(listed.items.map((item) => item.candidateKey)).toEqual([
      "linkedin:/in/sim-0",
      "linkedin:/in/sim-1",
      "linkedin:/in/sim-2",
    ]);
  });
  it("backfills legacy NULL matchFields rows so provider rank/score sorts work", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const rows = [0, 1, 2].map((i) => ({
      ...canonicalCandidateRow(`Legacy ${i}`, `https://www.linkedin.com/in/legacy-${i}`),
      overall_rank: { value: 3 - i },
      match_score: { value: 10 * (i + 1) },
      notes: { value: "Long provider evidence paragraph. ".repeat(400), source_id: "person" },
    }));
    const source = await recordCandidatePage(f, prepared, "legacy-null-match", rows as never);
    // Rows saved before matchFields existed, then the one-time backfill migration.
    await prisma.$executeRaw`UPDATE "recruiting_candidate_occurrences" SET "matchFields" = NULL WHERE "roleId" = ${f.role.role.id}`;
    const backfill = await readFile(
      new URL(
        "../../db/prisma/migrations/20261129180000_backfill_candidate_match_fields/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of backfill.split(/;\s*$/m).filter((part) => part.trim()))
      await prisma.$executeRawUnsafe(statement);
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "rank",
      sourceEffectId: source.input.effectId,
      limit: 100,
    });
    expect(listed.sortAvailability).toMatchObject({ rank: true, score: true });
    expect(listed.items.map((item) => item.candidateKey)).toEqual([
      "linkedin:/in/legacy-2",
      "linkedin:/in/legacy-1",
      "linkedin:/in/legacy-0",
    ]);
    const missing = await prisma.$queryRaw<
      Array<{ n: bigint }>
    >`SELECT count(*) AS n FROM "recruiting_candidate_occurrences" WHERE "roleId" = ${f.role.role.id} AND "matchFields" IS NULL`;
    expect(Number(missing[0]!.n)).toBe(0);
  });
  it("verifies research page provenance once per listing, not once per referenced page", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const proofQueries = async (pageCount: number) => {
      for (let page = 0; page < pageCount; page++)
        await recordCandidatePage(
          f,
          prepared,
          `proof-${pageCount}-${page}`,
          [
            canonicalCandidateRow(
              `Proof ${pageCount}-${page}`,
              `https://www.linkedin.com/in/proof-${pageCount}-${page}`,
            ),
          ],
          { observedAt: new Date(Date.UTC(2026, 9, 17, pageCount, page)) },
        );
      sourceQueries = [];
      const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
        roleId: f.role.role.id,
        sort: "name",
        limit: 100,
      });
      const queries = sourceQueries;
      sourceQueries = undefined;
      return { listed, queries };
    };
    const two = await proofQueries(2);
    const eight = await proofQueries(6);
    expect(eight.listed.items).toHaveLength(8);
    expect(eight.listed.items.every((item) => item.latestSource?.effectId)).toBe(true);
    const per = (queries: string[], pattern: RegExp) =>
      queries.filter((q) => pattern.test(q)).length;
    // The same proof lookups for 2 or 8 pages: one batched load.
    for (const pattern of [/FROM "public"\."external_effects" WHERE .*"status"/])
      expect(per(eight.queries, pattern)).toBe(per(two.queries, pattern));
    // Unbatched this listing ran ~60 queries per referenced page.
    expect(eight.queries.length).toBeLessThan(150);
  });
  it("lists research pages with one artifact read per page", async () => {
    const { f, prepared } = await mappedResearchFixture();
    for (let page = 0; page < 2; page++)
      await recordCandidatePage(
        f,
        prepared,
        `light-${page}`,
        [canonicalCandidateRow(`Light ${page}`, `https://www.linkedin.com/in/light-${page}`)],
        { observedAt: new Date(Date.UTC(2026, 9, 18, page)) },
      );
    sourceQueries = [];
    const listed = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sort: "name",
    });
    const queries = sourceQueries;
    sourceQueries = undefined;
    expect(listed.items.map((item) => item.candidateKey)).toEqual([
      "linkedin:/in/light-0",
      "linkedin:/in/light-1",
    ]);
    expect(listed.items.every((item) => item.latestSource?.effectId)).toBe(true);
    // A page's artifact is read with the page, never one owner-scoped id lookup per action.
    expect(
      queries.filter((q) =>
        /"artifacts"\."id" = \$1 AND "public"\."artifacts"\."spaceId" = \$2/.test(q),
      ).length,
    ).toBeLessThanOrEqual(2);
  });
  it("filters proven research pages with overlapping identities without narrowing role counts", async () => {
    const { f, prepared } = await mappedResearchFixture();
    const pages = [];
    for (const [label, name, hour] of [
      ["native-first", "Alpha", "00"],
      ["native-second", "Beta", "01"],
    ] as const) {
      const page = await recordCandidatePage(
        f,
        prepared,
        label,
        [
          {
            ...canonicalCandidateRow("Shared", "https://www.linkedin.com/in/shared", label),
            resume_url: { value: `https://example.test/${label}.pdf`, source_id: "person" },
            batch_rank: { value: 1 },
            match_tier: { value: "Strong" },
          },
          canonicalCandidateRow(name, `https://www.linkedin.com/in/${name.toLowerCase()}`),
        ],
        { observedAt: new Date(`2026-10-16T${hour}:00:00Z`) },
      );
      pages.push(
        await prisma.recruitingCandidatePage.findUniqueOrThrow({
          where: { effectId: page.input.effectId },
        }),
      );
    }
    const latest = await recordCandidatePage(
      f,
      prepared,
      "action-page",
      [canonicalCandidateRow("Shared", "https://www.linkedin.com/in/shared", "Latest company")],
      { observedAt: new Date("2026-10-16T02:00:00Z") },
    );
    const input = {
      roleId: f.role.role.id,
      sourceEffectId: pages[0]!.effectId,
      sort: "name" as const,
      limit: 1,
    };
    const first = await recruiting.listRecruitingCandidates(prisma, actor, input);
    expect(first.total).toBe(2);
    expect(first.items.map((item) => item.candidateKey)).toEqual(["linkedin:/in/alpha"]);
    expect(first.counts).toEqual({
      sourceRows: 5,
      candidates: 3,
      identifiedCandidates: 3,
      shortlisted: 0,
    });
    expect(first.nextCursor).not.toBeNull();
    const next = await recruiting.listRecruitingCandidates(prisma, actor, {
      ...input,
      cursor: first.nextCursor!,
    });
    expect(next.items[0]).toMatchObject({
      candidateKey: "linkedin:/in/shared",
      discoveryCount: 3,
      company: "native-first",
      resumeUrl: "https://example.test/native-first.pdf",
      latestSource: { effectId: pages[0]!.effectId, rowIndex: 0 },
    });
    expect(next.nextCursor).toBeNull();
    expect(next.total).toBe(first.total);
    expect(next.counts).toEqual(first.counts);
    const second = await recruiting.listRecruitingCandidates(prisma, actor, {
      ...input,
      sourceEffectId: pages[1]!.effectId,
      limit: 100,
    });
    expect(second.items.map((item) => item.candidateKey)).toEqual([
      "linkedin:/in/beta",
      "linkedin:/in/shared",
    ]);
    expect(second.items[1]).toMatchObject({
      company: "native-second",
      resumeUrl: "https://example.test/native-second.pdf",
      latestSource: { effectId: pages[1]!.effectId },
    });
    const ranked = await recruiting.listRecruitingCandidates(prisma, actor, {
      ...input,
      sort: "rank",
      limit: 100,
    });
    expect(ranked.sortAvailability).toEqual({ rank: true, tier: true, score: false });
    expect(ranked.items.map((item) => item.candidateKey)).toEqual([
      "linkedin:/in/shared",
      "linkedin:/in/alpha",
    ]);
    const all = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: input.roleId,
      sort: "name",
    });
    expect(all.items.find((item) => item.candidateKey === "linkedin:/in/shared")).toMatchObject({
      company: "Latest company",
      resumeUrl: null,
      latestSource: { effectId: latest.input.effectId },
    });
    for (const sourceEffectId of [pages[1]!.effectId, undefined])
      await expect(
        recruiting.listRecruitingCandidates(prisma, actor, {
          ...input,
          sourceEffectId,
          cursor: first.nextCursor!,
        }),
      ).rejects.toThrow(recruiting.RecruitingConflictError);
    const other = await mappedResearchFixture();
    await recordCandidatePage(other.f, other.prepared, "other-role-page", [
      canonicalCandidateRow("Shared", "https://www.linkedin.com/in/shared"),
    ]);
    const foreign = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: other.f.role.role.id,
      sourceEffectId: input.sourceEffectId,
    });
    expect(foreign.total).toBe(0);
    expect(foreign.items).toEqual([]);
    expect(foreign.counts).toMatchObject({ sourceRows: 1, candidates: 1 });
  });

  it("keeps cross-round occurrences for one profile while role identities stay isolated", async () => {
    const { f, prepared } = await mappedResearchFixture();
    await recordCandidatePage(f, prepared, "cross-action-first", [
      canonicalCandidateRow("First round", "https://www.linkedin.com/in/example"),
    ]);
    const human = await createThreadMessage(prisma, {
      threadId: f.thread.id,
      role: "user",
      blocks: [{ kind: "text", text: "Continue the supplied search" }],
    });
    await prisma.run.update({ where: { id: f.run.id }, data: { sourceMessageId: human.id } });
    const continued = await seedResearchAction(f, {
      clientNonce: `${f.input.clientNonce}-candidate-next`,
    });
    const second = await recordCandidatePage(f, continued, "cross-action-second", [
      canonicalCandidateRow("Second round", "https://linkedin.com/in/EXAMPLE/?trk=other"),
    ]);
    const all = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
    });
    expect(all.counts).toMatchObject({ sourceRows: 2, candidates: 1 });
    const round = await recruiting.listRecruitingCandidates(prisma, actor, {
      roleId: f.role.role.id,
      sourceEffectId: second.input.effectId,
    });
    expect(round.total).toBe(1);
    expect(round.items[0]?.discoveryCount).toBe(2);
    const occurrences = await recruiting.listRecruitingCandidateSources(prisma, actor, {
      roleId: f.role.role.id,
      candidateKey: "linkedin:/in/example",
    });
    expect(occurrences.items).toHaveLength(2);
    const other = await mappedResearchFixture();
    await recordCandidatePage(other.f, other.prepared, "cross-role", [
      canonicalCandidateRow("Separate role", "https://www.linkedin.com/in/example"),
    ]);
    expect(
      (await recruiting.listRecruitingCandidates(prisma, actor, { roleId: f.role.role.id }))
        .items[0]?.discoveryCount,
    ).toBe(2);
    expect(
      (await recruiting.listRecruitingCandidates(prisma, actor, { roleId: other.f.role.role.id }))
        .items[0]?.discoveryCount,
    ).toBe(1);
  });
});

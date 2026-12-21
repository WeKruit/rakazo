import type { Actor } from "@rakazo/contracts";
import { createRoleCampaign, roleCampaignKey, saveRoleCampaign } from "@rakazo/db";
import { expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createThreadMessage } from "../../db/src/messages.js";
import { IsolationError } from "../../db/src/scope.js";
import * as recruiting from "../index.js";

export function candidateDecisionTests(fixture: () => {
  prisma: PrismaClient;
  actor: Actor;
  otherUserId: string;
  botId: string;
  artifactId: string;
  hash: string;
  roleRunFixture(text?: string): Promise<{
    thread: { id: string };
    run: { id: string; botId: string };
    role: Awaited<ReturnType<typeof recruiting.createRecruitingRole>>;
    message: Awaited<ReturnType<typeof createThreadMessage>>;
  }>;
}) {
  it("resolves selected namesakes only in the active role owned by the actor", async () => {
    const { prisma, actor, otherUserId, roleRunFixture } = fixture();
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
    const { prisma, actor, botId, roleRunFixture } = fixture();
    const { spaceId, userId } = actor;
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

  it.each([true, false])("persists and replays native pass evidence only for removal (%s)", async (removeFromRole) => {
    const { prisma, actor, otherUserId, roleRunFixture } = fixture();
    const quote = removeFromRole ? "Remove Ada" : "Pass on Ada";
    const { role, message, thread, run } = await roleRunFixture(quote);
    const roleId = role.role.id;
    const candidateKey = "linkedin:/in/ada";
    await prisma.recruitingCandidate.create({ data: {
      roleId, candidateKey, contactName: "Ada", contactEmail: "saved@example.test",
    } });
    const { spaceId, userId } = actor;
    const server = await prisma.mcpServer.create({ data: {
      spaceId, userId, name: "Campaign", slug: roleId, transport: "http", endpoint: "https://example.test",
    } });
    const campaign = await createRoleCampaign(prisma, {
      key: roleCampaignKey(server.id, roleId), spaceId, userId, roleId, mcpServerId: server.id, link: "own",
    }, {
      campaignId: roleId,
      leads: { [candidateKey]: { email: "Ada@example.test" }, unrelated: { email: "other@example.test" } },
      staged: { [candidateKey]: { email: "next@example.test" } },
    });
    const otherRoleId = (await roleRunFixture()).role.role.id;
    await createRoleCampaign(prisma, {
      key: roleCampaignKey(server.id, otherRoleId), spaceId, userId, roleId: otherRoleId, mcpServerId: server.id, link: "own",
    }, { campaignId: otherRoleId, leads: { [candidateKey]: { email: "other-role@example.test" } } });
    const decision = async (expectedRevision: number, selected = "sourced:" + candidateKey) => {
      const request = {
        target: "candidate", operation: "pass", removeFromRole, roleId, expectedRoleRevision: role.role.revision,
        summary: quote, intent: { basis: "direct", quote }, sourceRefs: [],
        candidateKeys: [selected], candidateRevisions: [{ candidateKey: selected, expectedRevision }],
      };
      const { id } = await prisma.externalEffect.create({ data: {
        runId: run.id, spaceId: actor.spaceId, kind: "recruiting_feedback", status: "executing",
        idempotencyKey: crypto.randomUUID(), request,
      } });
      const trusted = {
        runId: run.id, threadId: thread.id, botId: run.botId, sourceMessageId: message.id,
        effectId: id, effectRequest: request,
      };
      return {
        id,
        execute: (owner = actor) => recruiting.executeNativeRecruitingCandidateDecision(prisma, owner, trusted, request),
        read: () => prisma.externalEffect.findUniqueOrThrow({ where: { id } }),
      };
    };
    const stale = await decision(1);
    await expect(stale.execute()).rejects.toThrow(recruiting.RecruitingConflictError);
    expect(await stale.read()).toMatchObject({ status: "executing", result: null });
    const current = await decision(0);
    await expect(current.execute({ ...actor, userId: otherUserId })).rejects.toThrow(IsolationError);
    expect(await current.read()).toMatchObject({ status: "executing", result: null });
    const result = await current.execute();
    expect(result.status).toBe("recorded");
    if (removeFromRole)
      expect.soft(result).toHaveProperty("removal", {
        effectId: current.id, sourceMessageId: message.id,
        queued: ["ada", "next", "saved"].map(name => ({ candidateKey, email: name + "@example.test" })),
      });
    else expect(result).not.toHaveProperty("removal");
    expect((await current.read()).result).toEqual(result);
    const event = await prisma.event.findFirstOrThrow({
      where: { runId: run.id, type: "effect.recorded", payload: { path: ["effectId"], equals: current.id } },
    });
    expect(event.payload).toHaveProperty("result.status", "recorded");
    expect(event.payload).not.toHaveProperty("result.removal");
    if (removeFromRole) {
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: "unrelated" } });
      const other = await decision(0, "unrelated");
      expect((await other.execute()).removal?.queued).toEqual([{ candidateKey: "unrelated", email: "other@example.test" }]);
      const selected = [{ candidateKey, sourceMessageId: message.id }];
      const read = recruiting.readRoleRemovalAddresses;
      expect(await read(prisma, actor, roleId, selected)).toEqual(result.removal?.queued);
      expect(await read(prisma, actor, otherRoleId, selected)).toEqual([]);
      expect(await read(prisma, { ...actor, userId: otherUserId }, roleId, selected)).toEqual([]);
      expect(await read(prisma, actor, roleId, [
        { candidateKey, sourceMessageId: "other" }, { candidateKey: "other", sourceMessageId: message.id },
      ])).toEqual([]);
      await prisma.recruitingCandidate.updateMany({
        where: { roleId, candidateKey }, data: { contactEmail: "changed@example.test" },
      });
    }
    await saveRoleCampaign(prisma, campaign.id, { campaignId: roleId });
    expect(await current.execute()).toEqual(result);
    if (removeFromRole) {
      const retry = await decision(1, candidateKey);
      const saved = await retry.execute();
      expect(saved.status).toBe("already_recorded");
      expect(saved.removal).toEqual({ ...result.removal, effectId: retry.id });
      expect(await retry.execute()).toEqual(saved);
      const again = await decision(1);
      expect((await again.execute()).removal?.queued).toEqual(result.removal?.queued);
      expect(await prisma.event.count({
        where: { runId: run.id, type: "effect.recorded", payload: { path: ["result", "removal", "sourceMessageId"], equals: message.id } },
      })).toBe(0);
      await prisma.$executeRaw`UPDATE external_effects SET result = result - 'removal' WHERE id = ${current.id}`;
      expect(await current.execute()).not.toHaveProperty("removal");
    }
  });

  it.each(["direct", "upgrade"])("removes and restores a merged contact by its decision owner (%s)", async (mode) => {
    const { prisma, actor, artifactId, hash, roleRunFixture } = fixture();
    const { spaceId } = actor;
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

  it("keeps a removal through later decisions and a supplied address until resume starts a new episode", async () => {
    const { prisma, actor, roleRunFixture } = fixture();
    const { role, message, thread, run } = await roleRunFixture("Remove Ada");
    const roleId = role.role.id;
    const candidateKey = "linkedin:/in/ada-supplied";
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey, contactName: "Ada", contactEmail: "old@example.test" },
    });
    const say = (text: string) => createThreadMessage(prisma, { threadId: thread.id, role: "user", blocks: [{ kind: "text", text }] });
    const decide = (human: typeof message, operation: "hold" | "pass" | "resume", expectedRevision: number, remove = false) =>
      prisma.$transaction(tx => recruiting.setCandidateDecisionInTransaction(
        tx, actor, roleId, [candidateKey], [{ candidateKey, expectedRevision }], operation,
        { ...human, externalTranscriptFor: null }, operation, false, remove,
      ));
    const row = () => prisma.recruitingCandidate.findUniqueOrThrow({ where: { roleId_candidateKey: { roleId, candidateKey } } });
    const listed = async () => (await recruiting.listRecruitingCandidates(prisma, actor, { roleId })).items
      .some(item => item.candidateKey === candidateKey);
    expect(await decide(message, "pass", 0, true)).toBe("recorded");
    expect(await decide(await say("Hold Ada for now"), "hold", 1)).toBe("recorded");
    expect(await row()).toMatchObject({ removedAt: expect.any(Date), consideration: { operation: "hold", removalMessageIds: [message.id] } });
    // A new address for a removed person is not a resume.
    const supplied = await say("Ada's address is new@example.test");
    const request = { operation: "save_contact" as const, sourceMessageId: supplied.id, linkedinUrl: "https://www.linkedin.com/in/ada-supplied", email: "new@example.test" };
    const effect = await prisma.externalEffect.create({ data: {
      spaceId: actor.spaceId, runId: run.id, kind: "recruiting_research", idempotencyKey: crypto.randomUUID(), status: "executing", request,
    } });
    expect(await recruiting.saveRecruiterSuppliedContact(prisma, actor, run.id, effect.id, request)).toMatchObject({ candidateKey });
    expect(await row()).toMatchObject({
      contactEmail: "new@example.test", removedAt: expect.any(Date), consideration: { removalMessageIds: [message.id] },
    });
    expect(await listed()).toBe(false);
    const { revision } = await row();
    expect(await decide(await say("Put Ada back"), "resume", revision)).toBe("recorded");
    expect(await row()).toMatchObject({ removedAt: null, consideration: { operation: "resume" } });
    expect((await row()).consideration).not.toHaveProperty("removalMessageIds");
    expect(await listed()).toBe(true);
    const again = await say("Remove Ada again");
    expect(await decide(again, "pass", revision + 1, true)).toBe("recorded");
    expect(await row()).toMatchObject({ removedAt: expect.any(Date), consideration: { removalMessageIds: [again.id] } });
  });
}

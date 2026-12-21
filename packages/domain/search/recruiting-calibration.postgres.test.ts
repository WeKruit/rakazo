import { openRequestAtStop } from "../../adapters/src/recruiting/search/open-request-at-stop.js";
import { IsolationError } from "../../db/src/index.js";
import { readFile } from "node:fs/promises";
import type { Actor } from "@rakazo/contracts";
import { standingClientRequirement } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import * as recruiting from "../index.js";
import { calibrationRoundView } from "../roles/recruiting.js";
import { setCandidateDecisionInTransaction } from "../roles/recruiting-role-decisions.js";
import { createThreadMessageInTransaction, humanMessageInclude, nativeRecruiterDeliveryKey, roleSourceNonce } from "../../db/src/messages.js";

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

describePostgres("calibration rounds (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `calibration-owner-${suffix}`;
  const spaceId = `calibration-space-${suffix}`;
  const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let threadId: string;
  let botId: string;
  let runId: string;
  let roleId: string;
  let artifactId: string;
  let pageCount = 0;

  async function liveRun(text: string) {
    const message = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text }],
      }),
    );
    await prisma.run.update({
      where: { id: runId },
      data: {
        status: "running",
        sourceMessageId: message.id,
      },
    });
    return message.id;
  }

  /** One saved provider page of people, observed now. */
  async function savePage(keys: string[], names?: string[]) {
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId,
        kind: "recruiting_research",
        idempotencyKey: `page:${suffix}:${pageCount++}`,
        status: "completed",
        request: {},
      },
    });
    const role = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: effect.id,
        roleId,
        roleRevisionId: role.currentRevisionId,
        artifactId,
        artifactHash: "a".repeat(64),
        observedAt: new Date(),
        rowCount: keys.length,
      },
    });
    await prisma.recruitingCandidate.createMany({
      data: keys.map((candidateKey) => ({ roleId, candidateKey })),
      skipDuplicates: true,
    });
    await prisma.recruitingCandidateOccurrence.createMany({
      data: keys.map((candidateKey, rowIndex) => ({
        pageId: effect.id,
        rowIndex,
        roleId,
        candidateKey,
        name: names?.[rowIndex] ?? `Person ${candidateKey}`,
        title: "Warehouse operations manager",
        linkedinUrl: `https://www.linkedin.com/in/${candidateKey}`,
        issues: [],
      })),
    });
  }

  async function recordRound(candidateKeys: string[], refusePublication = false) {
    await liveRun("继续");
    const request = {
      operation: "calibration_round" as const,
      expectedRoleRevision: 1,
      candidateKeys,
    };
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId,
        kind: "recruiting_research",
        idempotencyKey: `round:${suffix}:${pageCount++}`,
        status: "executing",
        request,
      },
    });
    return recruiting.saveRecruitingCalibrationRound(
      prisma,
      actor,
      { runId, effectId: effect.id, effectRequest: request },
      request,
      async () => undefined,
      async (tx, recorded) => {
        if (refusePublication) throw new Error("public message insert failed");
        const message = await createThreadMessageInTransaction(tx, {
          threadId,
          runId,
          botId,
          role: "bot",
          clientNonce: `recruiting-round-list:${effect.id}`,
          blocks: [
            {
              kind: "text",
              text: recorded.candidateKeys.join(", "),
              recruitingRoundList: { roundId: effect.id },
            },
          ],
        });
        return {
          shownToRecruiter: {
            messageId: message.id,
            threadId,
            roleId: recorded.roleId,
            listed: candidateKeys.length,
          },
        };
      },
    );
  }

  const keys = (prefix: string) => Array.from({ length: 10 }, (_, index) => `${prefix}-${index}`);

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const organizationId = `calibration-org-${suffix}`;
    await prisma.user.create({
      data: { id: userId, name: "Owner", email: `${userId}@example.test` },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
    botId = (await prisma.bot.create({ data: { spaceId, userId, name: "Sourcer", color: "blue" } }))
      .id;
    threadId = (await prisma.thread.create({ data: { spaceId, userId, botId } })).id;
    const message = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Hire a manager" }],
      }),
    );
    runId = (
      await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId,
          status: "running",
          trigger: "user",
          sourceMessageId: message.id,
        },
      })
    ).id;
    const role = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: threadId,
      expectedRevision: 0,
      title: "Warehouse operations manager",
      sourceRefs: [
        {
          id: "source-jd",
          kind: "original_material",
          anchor: { kind: "message", messageId: message.id, locator: "text:0" },
          readState: "read",
          readAt: "2026-10-23T00:00:00.000Z",
        },
      ],
      preferences: [],
      definitionQuestions: [],
      criteria: [],
    });
    roleId = role.role.id;
    await prisma.thread.update({
      where: { id: threadId },
      data: { activeRecruitingRoleId: roleId },
    });
    artifactId = (
      await prisma.artifact.create({
        data: {
          spaceId,
          userId,
          name: "page.json",
          mimeType: "application/json",
          size: 2,
          hash: "a".repeat(64),
          storageKey: `calibration-${suffix}`,
        },
      })
    ).id;
  });

  // Sample conversation 12-12: "这是理想人选" + a LinkedIn link, or "这个人放到 B 试试", could not
  // be saved without an address, so a "too senior" note on that person had nowhere to go.
  it("saves a recruiter-supplied person by LinkedIn link alone, then their address on the same record", async () => {
    const sourceMessageId = await liveRun("这个人放到这个岗位试试 https://www.linkedin.com/in/Mei-Chen-42/");
    const save = async (input: { name?: string; email?: string; linkedinUrl?: string; candidateKey?: string }) => {
      const request = { operation: "save_contact" as const, sourceMessageId, ...input };
      const effect = await prisma.externalEffect.create({
        data: { spaceId, runId, kind: "recruiting_research", idempotencyKey: crypto.randomUUID(), status: "executing", request },
      });
      return recruiting.saveRecruiterSuppliedContact(prisma, actor, runId, effect.id, request);
    };
    const linked = await save({ linkedinUrl: "linkedin.com/in/mei-chen-42" });
    expect(linked).toMatchObject({ name: null, candidateKey: "linkedin:/in/mei-chen-42", linkedinUrl: "https://www.linkedin.com/in/mei-chen-42" });
    // A replay can return stored JSON. Check its shape before reusing the saved key.
    if (
      !linked ||
      typeof linked !== "object" ||
      !("candidateKey" in linked) ||
      typeof linked.candidateKey !== "string"
    ) {
      throw new Error("Expected a saved contact with a candidate key");
    }
    expect(await save({ name: "Mei Chen", linkedinUrl: "https://www.linkedin.com/in/Mei-Chen-42/" })).toMatchObject({ candidateKey: linked.candidateKey, name: "Mei Chen" });
    await expect(save({ linkedinUrl: "https://example.test/in/mei" })).rejects.toThrow("LinkedIn profile");
    expect(await save({ email: "mei@example.test", candidateKey: linked.candidateKey })).toMatchObject({
      candidateKey: linked.candidateKey, email: "mei@example.test", name: "Mei Chen",
    });
    const results = await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 20 });
    expect(results.items.find((row) => row.candidateKey === linked.candidateKey)).toMatchObject({
      name: "Mei Chen", email: "mei@example.test", linkedinUrl: "https://www.linkedin.com/in/mei-chen-42",
    });
    const people = await recruiting.readRolePeople(prisma, actor, roleId);
    expect(people.get(linked.candidateKey)?.kind).toBe("contact");
    await prisma.recruitingCandidate.deleteMany({ where: { roleId, candidateKey: linked.candidateKey } });
  });

  // User 12-20: a person read from a screenshot ("Priya Raman, Runway") had no link or email and
  // could not be saved; a person also could not be taken off a role.
  it("saves a person by name alone, keeps them when their link is found, and takes them off the role and back", async () => {
    const sourceMessageId = await liveRun("Add the person in this screenshot to the role.");
    const save = async (input: { name?: string; company?: string; linkedinUrl?: string; candidateKey?: string }) => {
      const request = { operation: "save_contact" as const, sourceMessageId, ...input };
      const effect = await prisma.externalEffect.create({
        data: { spaceId, runId, kind: "recruiting_research", idempotencyKey: crypto.randomUUID(), status: "executing", request },
      });
      return recruiting.saveRecruiterSuppliedContact(prisma, actor, runId, effect.id, request) as Promise<{ candidateKey: string }>;
    };
    const byName = await save({ name: "Priya Raman", company: "Runway" });
    expect(byName).toMatchObject({ candidateKey: "person:priya-raman@runway", savedByNameOnly: true });
    const listed = async () => (await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 50 })).items;
    expect((await listed()).find((row) => row.name === "Priya Raman")).toBeTruthy();
    const linked = await save({ candidateKey: byName.candidateKey, linkedinUrl: "https://www.linkedin.com/in/priya-raman-ml" });
    expect(linked).toMatchObject({ candidateKey: "linkedin:/in/priya-raman-ml" });
    expect(await prisma.recruitingCandidate.count({ where: { roleId, contactName: "Priya Raman" } })).toBe(1);
    // Taken off the role on the recruiter's word: off its lists, kept as a decision.
    const human = await prisma.message.findUniqueOrThrow({ where: { id: sourceMessageId }, include: humanMessageInclude });
    await prisma.$transaction((tx) => setCandidateDecisionInTransaction(
      tx, actor, roleId, [linked.candidateKey], [{ candidateKey: linked.candidateKey, expectedRevision: 0 }],
      "pass", human, "take her off this role", false, true));
    expect((await listed()).some((row) => row.candidateKey === linked.candidateKey)).toBe(false);
    const written = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId, role: "user", blocks: [{ kind: "text", text: "Put her back." }],
    }));
    const later = await prisma.message.findUniqueOrThrow({ where: { id: written.id }, include: humanMessageInclude });
    await prisma.$transaction((tx) => setCandidateDecisionInTransaction(
      tx, actor, roleId, [linked.candidateKey], [{ candidateKey: linked.candidateKey, expectedRevision: 1 }],
      "resume", later, "put her back", false));
    expect((await listed()).some((row) => row.candidateKey === linked.candidateKey)).toBe(true);
    await prisma.recruitingCandidate.deleteMany({ where: { roleId, candidateKey: linked.candidateKey } });
  });

  it("saves a recruiter-supplied contact once in role Results and account Contacts without an email or search", async () => {
    const sourceMessageId = await liveRun(
      "Adam Yang <adam@example.test> is the selected candidate. Noah Liu <noah@example.test> is a separate referral. Save both.",
    );
    const save = async (name: string, email: string, extra: { candidateKey?: string; sourceMessageId?: string } = {}) => {
      const input = { operation: "save_contact" as const, name, email, sourceMessageId, ...extra };
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          kind: "recruiting_research",
          idempotencyKey: crypto.randomUUID(),
          status: "executing",
          request: input,
        },
      });
      return recruiting.saveRecruiterSuppliedContact(prisma, actor, runId, effect.id, input);
    };
    const first = await save("Adam Yang", "adam@example.test");
    expect(await save("Adam Yang", "ADAM@example.test")).toEqual(first);
    await save("Noah Liu", "noah@example.test");
    // The agent reads which address and person the recruiter meant; code checks only the references.
    const agentReply = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId, role: "bot", botId, blocks: [{ kind: "text", text: "Saved dipto@example.test." }],
    }));
    await expect(save("Dipto", "dipto@example.test", { sourceMessageId: agentReply.id })).rejects.toThrow(
      "recruiter message",
    );
    await expect(save("Dipto", "dipto@example.test", { candidateKey: "not-in-role" })).rejects.toThrow(
      "not a saved person",
    );
    // 12-06 journey: "Set Dipto's contact email to …" for a sourced person filed it as a new contact.
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: "sourced-dipto", sourcingName: "Dipto Chakrabarty" } });
    expect(await save("Dipto Chakrabarty", "Dipto@example.test", { candidateKey: "sourced-dipto" })).toMatchObject({
      candidateKey: "sourced-dipto", email: "dipto@example.test",
    });
    expect(await prisma.recruitingCandidate.count({ where: { roleId, contactEmail: { equals: "dipto@example.test", mode: "insensitive" } } })).toBe(1);
    await expect(save("Adam Yang", "adam@example.test", { candidateKey: "sourced-dipto" })).rejects.toThrow(
      "another person",
    );
    const router = await prisma.bot.create({ data: { spaceId, userId, name: "Router", color: "blue" } });
    const originalThread = await prisma.thread.create({ data: { spaceId, userId, botId: router.id } });
    const original = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: originalThread.id, role: "user",
      blocks: [{ kind: "text", text: "Add Alex <alex@example.test> to this role." }],
    }));
    const forwarded = async () => {
      const input = { operation: "save_contact" as const, name: "Alex", email: "alex@example.test", sourceMessageId: original.id };
      const effect = await prisma.externalEffect.create({ data: {
        spaceId, runId, kind: "recruiting_research", idempotencyKey: crypto.randomUUID(), status: "executing", request: input,
      } });
      return recruiting.saveRecruiterSuppliedContact(prisma, actor, runId, effect.id, input);
    };
    await expect(forwarded()).rejects.toThrow("recruiter message");
    const copy = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId, role: "user", clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(original.id)),
      blocks: [{ kind: "text", text: "Add Alex <alex@example.test> to this role." }],
    }));
    expect(await forwarded()).toMatchObject({ email: "alex@example.test", sourceMessageId: copy.id });
    const results = await recruiting.listRecruitingCandidates(prisma, actor, { roleId, limit: 20 });
    expect(results.items.map((row) => [row.name, row.email])).toEqual(
      expect.arrayContaining([
        ["Adam Yang", "adam@example.test"],
        ["Noah Liu", "noah@example.test"],
      ]),
    );
    const contacts = await listBuilt(prisma, actor, {
      filters: { query: "adam@example.test" },
    });
    expect(contacts.items.map((person) => person.email)).toEqual(["adam@example.test"]);
    const [approvedRecipient] = await recruiting.readRoleDecisionPeople(prisma, actor, roleId, ["contact:adam@example.test"]);
    expect(approvedRecipient?.displayName).toBe("Adam Yang");
    for (const email of ["adam@example.test", "noah@example.test"]) {
      const candidateKey = "contact:" + email;
      const input = { roleId, candidateKey: "sourced:" + candidateKey, expectedRevision: 0,
        expectedRoleRevision: (await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } })).revision,
        shortlisted: true };
      const effect = await prisma.externalEffect.create({ data: { spaceId, runId, kind: "recruiting_shortlist",
        status: "executing", request: input, idempotencyKey: crypto.randomUUID() } });
      const apply = () => recruiting.executeNativeRecruitingShortlist(prisma, actor,
        { runId, botId, threadId, effectId: effect.id, effectRequest: input }, input);
      const result = await apply();
      expect(result).toMatchObject({ roleId, shortlisted: true, candidateKey });
      expect(await apply()).toEqual(result);
    }
    await recruiting.setRecruitingCandidateShortlist(prisma, actor, {
      threadId, roleId, candidateKey: "contact:noah@example.test", shortlisted: false,
      expectedRevision: (await recruiting.readRoleDecisionPeople(prisma, actor, roleId, ["contact:noah@example.test"]))[0]!.revision,
    });
    expect((await recruiting.readRoleDecisionPeople(prisma, actor, roleId, ["contact:noah@example.test"]))[0]?.shortlisted).toBe(false);
    expect(
      await prisma.recruitingCandidate.count({
        where: { roleId, contactEmail: "adam@example.test" },
      }),
    ).toBe(1);
    await prisma.recruitingCandidate.deleteMany({
      where: {roleId, candidateKey: {in: ["contact:adam@example.test","contact:noah@example.test","contact:alex@example.test","sourced-dipto"]}},
    });
  });

  afterAll(async () => {
    await prisma.space.deleteMany({ where: { id: spaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("records the first round, then accepts only people returned after it", async () => {
    await savePage([...keys("first"), "spare-0", "spare-1"]);
    const first = await recordRound(keys("first"));
    expect(first).toMatchObject({ status: "saved", round: 1 });
    const role = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
    const scope = { roleId, roleRevisionId: role.currentRevisionId };
    const roundPeople = await recruiting.readRecruitingSubsetPopulation(prisma, actor, {
      ...scope,
      round: 1,
    });
    expect(roundPeople).toEqual(
      keys("first").map((candidateKey) => ({ candidateKey, name: `Person ${candidateKey}` })),
    );
    const rolePeople = await recruiting.readRecruitingSubsetPopulation(prisma, actor, scope);
    expect(rolePeople.map((person) => person.candidateKey).sort()).toEqual(
      [...keys("first"), "spare-0", "spare-1"].sort(),
    );
    await expect(
      recruiting.readRecruitingSubsetPopulation(
        prisma,
        { ...actor, userId: "another-owner" },
        scope,
      ),
    ).rejects.toThrow();
    await savePage(keys("second"));
    const quote =
      "I reject the calibration profile. Redo the whole sample with ten different people.";
    const sourceMessageId = await liveRun(quote);
    const feedback = {
      target: "round" as const,
      operation: "reject" as const,
      round: 1,
      roleId,
      expectedRoleRevision: 1,
      sourceRefs: [],
      summary: quote,
      intent: { basis: "direct" as const, quote },
    };
    const native = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId,
        kind: "recruiting_feedback",
        idempotencyKey: `reject:${suffix}`,
        status: "executing",
        request: feedback,
      },
    });
    const reject = () =>
      recruiting.rejectRecruitingCalibrationRoundFromFeedback(
        prisma,
        actor,
        {
          runId,
          threadId,
          botId,
          sourceMessageId,
          effectId: native.id,
          effectRequest: feedback,
        },
        feedback,
      );
    const rejected = await reject();
    expect(rejected).toMatchObject({
      status: "recorded",
      round: 1,
      source: { anchor: { messageId: sourceMessageId } },
    });
    expect(await reject()).toEqual(rejected);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: native.id } })).result,
    ).toMatchObject({
      feedback: { target: "round", operation: "reject" },
      roundEffectId: expect.any(String),
    });
    expect(
      (await recruiting.readRecruitingCalibrationRound(prisma, actor, { threadId })).round,
    ).toMatchObject({ round: 1, rejected: true });
    // A key cut short that several saved people continue names them for the retry.
    await expect(recordRound([...keys("first").slice(0, 9), "spare-"])).rejects.toThrow(
      "spare- (saved keys starting with it: spare-0, spare-1)",
    );
    // Two saved people share the name the key was spelled from: they are told apart by profile.
    await savePage(["slee-1", "slee-2"], ["Sam Lee", "Sam Lee"]);
    await expect(recordRound([...keys("first").slice(0, 9), "sam-lee"])).rejects.toThrow(
      "sam-lee (saved people with this name, choose by profile: slee-1, slee-2)",
    );
    // One saved person carries the name: the error names the key to use, and lists the
    // saved people still free, so one retry is enough.
    await savePage(["jp-1"], ["Jp Azevedo"]);
    const named = recordRound([...keys("first").slice(0, 9), "linkedin:/in/jp azevedo"]);
    await expect(named).rejects.toThrow("linkedin:/in/jp azevedo (use jp-1)");
    await expect(
      recordRound([...keys("first").slice(0, 9), "linkedin:/in/jp azevedo"]),
    ).rejects.toThrow(/Saved people not yet in this round.*Jp Azevedo( \([^)]*\))? = jp-1/);

    const second = await recordRound(keys("second"));
    expect(second).toMatchObject({ status: "saved", round: 2 });

    const view = await recruiting.readRecruitingCalibrationRound(prisma, actor, { threadId });
    const firstPublication = await prisma.recruitingCalibrationRound.findFirstOrThrow({where:{roleId,round:1}});
    await prisma.recruitingCandidate.updateMany({where:{roleId,candidateKey:{in:["first-0","second-0"]}},data:{shortlisted:true}});
    const historic = await recruiting.readRecruitingCalibrationRound(prisma,actor,{threadId,roundId:firstPublication.effectId});
    expect(historic.round?.shortlistedCount).toBe(2);
    await prisma.recruitingCandidate.updateMany({where:{roleId,shortlisted:true},data:{shortlisted:false}});
    expect(historic.round?.candidates.map(c=>c.candidateKey)).toEqual(keys("first"));
    expect((await recruiting.readRecruitingCalibrationRound(prisma,actor,{threadId,roundId:"unknown"})).round).toBeNull();
    await expect(prisma.$transaction(async (tx) => {
      const requestId = "test-request";
      const request = await tx.recruitingSearchRequest.create({
        data: { roleId, sourceMessageId: requestId, sourceSeq: 1, target: 10, afterRound: 0 },
      });
      const publications = await tx.recruitingCalibrationRound.findMany({ where: { roleId }, orderBy: { round: "asc" } });
      const firstId = publications[0]!.effectId;
      const secondId = publications[1]!.effectId;
      await tx.externalEffect.update({ where: { id: firstId }, data: { request: { requestId } } });
      const read = () => calibrationRoundView(tx, actor, roleId, 1, firstId);
      expect((await read())?.requestTable).toBeUndefined();
      for (const target of [11, 40]) {
        await tx.recruitingSearchRequest.update({ where: { roleId_sourceMessageId: { roleId, sourceMessageId: request.sourceMessageId } }, data: { target } });
        expect(await read()).toMatchObject({ requestTable: true, candidates: keys("first").map(candidateKey => ({ candidateKey })) });
      }
      await tx.externalEffect.update({ where: { id: secondId }, data: { request: { requestId } } });
      expect((await read())?.candidates.map(c => c.candidateKey)).toEqual([...keys("first"), ...keys("second")]);
      await tx.externalEffect.update({ where: { id: secondId }, data: { request: { requestId: "other-request" } } });
      expect((await read())?.candidates.map(c => c.candidateKey)).toEqual(keys("first"));
      throw new Error("rollback request-table fixture");
    })).rejects.toThrow("rollback request-table fixture");
    expect(view.round).toMatchObject({ round: 2, approvedAt: null });
    expect(view.round?.candidates.map((candidate) => candidate.candidateKey)).toEqual(
      keys("second"),
    );
    expect(view.round?.candidates[0]).toMatchObject({
      name: "Person second-0",
      linkedinUrl: "https://www.linkedin.com/in/second-0",
    });
    // Staging 11-15: a grade saved after the round named another employer, and the page showed it
    // while the round's list in chat showed the employer the search returned.
    await savePage([keys("second")[0] ?? ""], ["Renamed by a later grade"]);
    const again = await recruiting.readRecruitingCalibrationRound(prisma, actor, { threadId });
    expect(again.round?.candidates[0]?.name).toBe("Person second-0");
  });

  it("accepts a round from the recruiter's own words and still records later rounds", async () => {
    const quote = "第 2 轮这批人可以，开始扩大搜索。";
    const sourceMessageId = await liveRun(quote);
    const approved = await recruiting.approveRecruitingCalibrationRoundFromMessage(prisma, actor, {
      runId,
      sourceMessageId,
      intent: { basis: "direct", quote },
      roleId,
      expectedRoleRevision: 1,
    });
    expect(approved).toMatchObject({ round: 2, already: false });
    const round = await prisma.recruitingCalibrationRound.findFirstOrThrow({
      where: { roleId, round: 2 },
    });
    expect(round.approvedByUserId).toBe(userId);
    expect(round.approvalSource).toEqual({ kind: "message", messageId: sourceMessageId });

    // The panel control on an already accepted round is a no-op.
    await expect(
      recruiting.approveRecruitingCalibrationRound(prisma, actor, { threadId, round: 2 }),
    ).resolves.toMatchObject({ round: 2 });
    await savePage(keys("third"));
    await expect(recordRound(keys("third"))).resolves.toMatchObject({ round: 3 });
    // 12-06 journey: approving round 2 again after round 3 was recorded answered "a newer round
    // replaced this one", and the agent told the recruiter the approval was not recorded.
    await expect(
      recruiting.approveRecruitingCalibrationRound(prisma, actor, { threadId, round: 2 }),
    ).resolves.toMatchObject({ round: 2, approvedAt: expect.any(String) });
    await expect(
      recruiting.approveRecruitingCalibrationRound(prisma, actor, { threadId, round: 1 }),
    ).rejects.toThrow("Round 1 was not approved; round 3 is the latest round, not approved yet.");
  });

  it("counts the recruiter's latest verdict per person for each round", async () => {
    let n = 0;
    const verdict = (candidateKeys: string[], fit: string, at: Date, status = "recorded") =>
      prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          kind: "recruiting_feedback",
          idempotencyKey: `verdict:${suffix}:${n++}`,
          status: "completed",
          createdAt: at,
          request: { target: "candidate", operation: "review", roleId, candidateKeys, fit },
          result: { status },
        },
      });
    const minute = (offset: number) => new Date(Date.UTC(2026, 10, 3, 12, offset));
    await verdict(["first-0", "first-1", "first-2"], "not_fit", minute(0));
    await verdict(["first-3"], "good_example", minute(1));
    // A later word on the same person replaces the earlier one.
    await verdict(["first-2"], "good_example", minute(2));
    // Nothing saved is never counted.
    await verdict(["first-4"], "good_example", minute(3), "needs_clarification");
    // The feedback form on a person outside any round.
    const role = await prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
    await prisma.message.create({
      data: {
        threadId,
        seq:
          (
            await prisma.thread.update({
              where: { id: threadId },
              data: { nextMessageSeq: { increment: 1 } },
            })
          ).nextMessageSeq - 1,
        role: "user",
        createdAt: minute(4),
        blocks: [
          {
            kind: "text",
            text: "Candidate feedback: Not a fit",
            recruitingFeedback: {
              roleId,
              roleRevisionId: role.currentRevisionId,
              expectedRoleRevision: 1,
              candidateKeys: ["spare-0", "second-0"],
              choice: "not_fit",
            },
          },
        ],
      },
    });
    // Verdicts saved before they lived on the person are carried over by the migration.
    const migration = await readFile(
      new URL(
        "../../db/prisma/migrations/20261129200000_person_verdict_and_first_grade/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of migration.split(/;\n/))
      if (statement.replace(/--.*$/gm, "").trim()) await prisma.$executeRawUnsafe(statement);
    const quality = await recruiting.readRecruitingSearchQuality(prisma, actor, { roleId });
    expect(quality.rounds[0]).toEqual({
      round: 1,
      shown: 10,
      goodExample: 2,
      notFit: 2,
      accepted: false,
    });
    // Only the round the recruiter accepted in their own words (round 2, above) is accepted.
    expect(quality.rounds[1]).toMatchObject({ round: 2, accepted: true });
    expect(quality).toMatchObject({ goodExample: 2, notFit: 4 });

    // The one record of what the recruiter saw: each person's round and latest verdict.
    const seen = await recruiting.readRecruiterSeen(prisma, actor, {
      roleId,
      candidateKeys: ["first-0", "first-2", "second-0", "spare-0"],
    });
    expect(seen.latestRound).toMatchObject({ round: 3, people: expect.any(Number) });
    // Sample conversation 12-11: Kruit mapped "1、3、5" by its own read order; each row carries
    // the number the recruiter saw in that round's chat list.
    expect(seen.people.get("first-0")).toMatchObject({ round: 1, number: 1, verdict: "not_fit" });
    expect(seen.people.get("first-2")).toMatchObject({ round: 1, number: 3, verdict: "good_example" });
    expect(seen.people.get("second-0")).toMatchObject({ round: 2, number: 1, verdict: "not_fit" });
    expect(seen.people.get("spare-0")).toMatchObject({ verdict: "not_fit" });
    expect(seen.people.get("spare-0")?.round).toBeUndefined();

    // Results' own marks for the whole role, whichever round is read.
    const marks = await recruiting.readRecruitingResultsMarks(prisma, actor, { roleId });
    expect(
      Object.fromEntries(marks.map((person) => [person.candidateKey, [person.round, person.mark]])),
    ).toEqual({
      "first-0": [1, "not a fit"],
      "first-1": [1, "not a fit"],
      "second-0": [2, "not a fit"],
      "spare-0": [undefined, "not a fit"],
    });

    // What the praised and turned-down people share, from saved profiles or their search rows.
    await prisma.recruitingSavedProfile.create({
      data: {
        spaceId,
        ownerUserId: userId,
        personKey: "first-2",
        provider: "synthetic",
        sourceEffectId: "synthetic",
        fetchedAt: minute(5),
        profile: {
          experience: [
            { title: "Analyst", company_name: "Old Co", is_current: false },
            { title: "Ops Lead", company_name: " Example Logistics ", is_current: true },
          ],
          education: [{ school_name: "Example State University", field_of_study: "Supply Chain" }],
        },
      },
    });
    const patterns = await recruiting.readRecruitingVerdictPatterns(prisma, actor, { roleId });
    expect(patterns.role).toEqual(
      expect.arrayContaining([
        { facet: "company", fit: "good_example", value: "Example Logistics", people: 1 },
        { facet: "title", fit: "good_example", value: "Ops Lead", people: 1 },
        { facet: "title", fit: "good_example", value: "Warehouse operations manager", people: 1 },
        {
          facet: "title",
          fit: "not_fit",
          value: "Warehouse operations manager",
          people: expect.any(Number),
        },
        { facet: "school", fit: "good_example", value: "Example State University", people: 1 },
        { facet: "major", fit: "good_example", value: "Supply Chain", people: 1 },
      ]),
    );
    expect(patterns.allRoles).toEqual(patterns.role);
    // A later word on a person replaces the one stored on them.
    await recruiting.recordRecruitingVerdict(prisma, actor, {
      roleId,
      candidateKeys: ["first-1"],
      fit: "good_example",
      messageId: null,
    });
    expect(
      await recruiting.readRecruiterVerdicts(prisma, actor, { roleId, candidateKeys: ["first-1"] }),
    ).toEqual(new Map([["first-1", "good_example"]]));
    // Another account's call changes nothing.
    await recruiting.recordRecruitingVerdict(
      prisma,
      { ...actor, userId: `someone-else-${suffix}` },
      { roleId, candidateKeys: ["first-1"], fit: "not_fit", messageId: null },
    );
    expect(
      await recruiting.readRecruiterVerdicts(prisma, actor, { roleId, candidateKeys: ["first-1"] }),
    ).toEqual(new Map([["first-1", "good_example"]]));
    // A recruiter who takes their word back leaves the person with no verdict (pause play 12-12:
    // "撤回排除" had no way to land, the person stayed turned down).
    await recruiting.recordRecruitingVerdict(prisma, actor, {
      roleId,
      candidateKeys: ["first-1"],
      fit: "withdrawn",
      messageId: null,
    });
    expect(
      await recruiting.readRecruiterVerdicts(prisma, actor, { roleId, candidateKeys: ["first-1"] }),
    ).toEqual(new Map());
    await expect(
      recruiting.readRecruitingSearchQuality(
        prisma,
        { ...actor, userId: `someone-else-${suffix}` },
        { roleId },
      ),
    ).rejects.toThrow(IsolationError);
  });
  it("rolls back the round if its public message fails and refuses overlapping published rounds", async () => {
    await recruiting.approveRecruitingCalibrationRound(prisma, actor, { threadId, round: 3 });
    const candidates = keys("publication");
    await savePage(candidates);
    await expect(recordRound(candidates, true)).rejects.toThrow("public message insert failed");
    expect(
      await prisma.recruitingCalibrationRound.count({
        where: { roleId, candidateKeys: { hasSome: candidates } },
      }),
    ).toBe(0);
    const receipt = await recordRound(candidates);
    expect(receipt).toMatchObject({ roleId, shownToRecruiter: { threadId, roleId, listed: 10 } });
    await expect(recordRound(candidates)).rejects.toThrow("already published");
    expect(
      await prisma.recruitingCalibrationRound.count({
        where: { roleId, candidateKeys: { hasSome: candidates } },
      }),
    ).toBe(1);
  });

  it("reports what each collected round added, and never pauses the request for it", async () => {
    // Maintainer card 12-14 paused here; user 12-19: no blocks on the recruiter's request.
    const requestId = `yield-request-${suffix}`;
    const round = async (index: number, added: number) => {
      const search = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId,
          kind: "mcp__people-search__agent_run",
          idempotencyKey: `recruiting-terminal:yield${index}-${suffix}`,
          status: "completed",
          request: {},
          result: { recruitingSearchBinding: { roleId, requestId } },
        },
      });
      const keys = Array.from({ length: added }, (_, i) => `yield-${index}-${i}`);
      if (keys.length) {
        await savePage(keys);
        await prisma.recruitingCandidateOccurrence.updateMany({
          where: { roleId, candidateKey: { in: keys } },
          data: { profileSourceEffectId: search.id },
        });
      }
      return keys;
    };
    const counted: string[] = [];
    for (const [index, added] of [8, 2, 1].entries()) counted.push(...(await round(index, added)));
    // A person saved but not counted is not a round's yield.
    await round(3, 3);
    expect(await recruiting.requestRoundYield(prisma, { roleId }, requestId, counted)).toEqual({
      rounds: [
        expect.objectContaining({ added: 8 }),
        expect.objectContaining({ added: 2 }),
        expect.objectContaining({ added: 1 }),
        expect.objectContaining({ added: 0 }),
      ],
    });
  });
  // Stage 12-16: "open it and save the requirements" opened roles that saved and never searched.
  it("records the recruiter's find-N request as a role opens, so its turn keeps going until the first ten are shown", async () => {
    const bot = async (name: string) => (await prisma.bot.create({ data: { spaceId, userId, name, color: "blue" } })).id;
    const roleBot = await bot("Role");
    const roleThread = (await prisma.thread.create({ data: { spaceId, userId, botId: roleBot } })).id;
    const kruit = (await prisma.thread.create({ data: { spaceId, userId, botId: await bot("Kruit") } })).id;
    const asked = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: kruit, role: "user", blocks: [{ kind: "text", text: "Open it and save the requirements" }],
    }));
    const nonce = roleSourceNonce(nativeRecruiterDeliveryKey(asked.id));
    const copy = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: roleThread, role: "user", clientNonce: nonce, blocks: [{ kind: "text", text: "Open it and save the requirements" }],
    }));
    const opened = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: roleThread, expectedRevision: 0, title: "Perception engineer",
      sourceRefs: [{ id: "source-open", kind: "original_material",
        anchor: { kind: "message", messageId: copy.id, locator: "text:0" }, readState: "read", readAt: "2026-12-16T00:00:00.000Z" }],
      preferences: [], definitionQuestions: [], criteria: [],
    });
    await prisma.thread.update({ where: { id: roleThread }, data: { activeRecruitingRoleId: opened.role.id } });
    const scope = { ...actor, roleId: opened.role.id, threadId: roleThread, botId: roleBot };
    // Kruit's "not yet" holds the search back only with the recruiter's own words from this message.
    const notYet = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: roleThread, role: "user", clientNonce: "not-yet", blocks: [{ kind: "text", text: "Open it but don't search yet" }],
    }));
    expect(notYet.id).toBeTruthy();
    expect(await recruiting.recordOpeningRequest(prisma, scope, "not-yet", 10, "don't search yet")).toBeNull();
    expect(await prisma.recruitingSearchRequest.count({ where: { roleId: opened.role.id } })).toBe(0);
    expect(await recruiting.recordOpeningRequest(prisma, scope, nonce, 10, "don't search yet")).toMatchObject({ target: 10, remaining: 10 });
    expect(await recruiting.recordOpeningRequest(prisma, scope, nonce, 20)).toBeNull();
    const open = await prisma.$transaction((tx) => recruiting.openRequestFacts(tx, scope, undefined, false, Number.NEGATIVE_INFINITY, true));
    expect(open?.requestId).toBe(asked.id);
    const stop = (source: Parameters<typeof openRequestAtStop>[2]) => openRequestAtStop(prisma, scope, source);
    expect(await stop({ messageId: copy.id })).toBe(open?.text);
    expect(await stop({ recruitingRequestId: asked.id })).toBe(open?.text);
    expect(await stop({ messageId: notYet.id, originalRequestId: copy.id })).toBe(open?.text);
    expect(await stop({ messageId: notYet.id })).toBeNull();
    expect(await stop({ messageId: asked.id })).toBeNull();
    expect(await stop(undefined)).toBeNull();
    // The role's own reading of the same message replaces Kruit's until a list is shown.
    const progress = await prisma.$transaction((tx) => recruiting.setRoleSearchTarget(tx, scope, copy, { asked: 25 }));
    expect(progress).toMatchObject({ target: 25 });
    expect(await prisma.recruitingSearchRequest.count({ where: { roleId: opened.role.id } })).toBe(1);
    const resume = await prisma.$transaction(tx => createThreadMessageInTransaction(tx, {
      threadId: roleThread, role: "user", blocks: [{ kind: "text", text: "Continue" }],
    }));
    expect(await stop({ messageId: resume.id })).toBeNull();
    const run = await prisma.run.create({ data: {
      spaceId, userId, threadId: roleThread, botId: roleBot, trigger: "user", status: "running", sourceMessageId: resume.id,
    } });
    const request = { operation: "resume_search" } as const;
    const effect = await prisma.externalEffect.create({ data: {
      spaceId, runId: run.id, kind: "recruiting_research", idempotencyKey: resume.id, status: "executing", request,
    } });
    expect(await stop({ messageId: resume.id })).toBeNull();
    await recruiting.saveRoleSearchTarget(prisma, actor, run.id, effect.id, request);
    expect(await stop({ messageId: resume.id })).toContain(asked.id);
    const next = await prisma.$transaction(tx => createThreadMessageInTransaction(tx, {
      threadId: roleThread, role: "user", blocks: [{ kind: "text", text: "Find five more" }],
    }));
    await prisma.$transaction(tx => recruiting.setRoleSearchTarget(tx, scope, next, { asked: 5 }));
    expect(await stop({ messageId: next.id })).toContain(next.id);
    expect(await stop({ messageId: resume.id })).toBeNull();
    expect(await stop({ recruitingRequestId: asked.id })).toBeNull();
    expect(await stop({ messageId: copy.id })).toBeNull();
  });

  it("gives a client role its standing must-have as it opens, through the page's requirement edit, so the recruiter can lift it like any other", async () => {
    const roleBot = (await prisma.bot.create({ data: { spaceId, userId, name: "Client role", color: "blue" } })).id;
    const roleThread = (await prisma.thread.create({ data: { spaceId, userId, botId: roleBot } })).id;
    const asked = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: roleThread, role: "user", blocks: [{ kind: "text", text: "Open the Lumen role" }],
    }));
    const opened = await recruiting.createRecruitingRole(prisma, actor, {
      sourceThreadId: roleThread, expectedRevision: 0, title: "Perception engineer",
      sourceRefs: [{ id: "source-client", kind: "original_material",
        anchor: { kind: "message", messageId: asked.id, locator: "text:0" }, readState: "read", readAt: "2026-12-16T00:00:00.000Z" }],
      preferences: [], definitionQuestions: [], criteria: [],
    });
    await prisma.thread.update({ where: { id: roleThread }, data: { activeRecruitingRoleId: opened.role.id } });
    const saved = await recruiting.editRecruitingRequirements(prisma, actor, {
      threadId: roleThread, roleId: opened.role.id, expectedRevision: opened.role.revision,
      add: [{ statement: standingClientRequirement("Lumen Robotics"), priority: "hard" }],
    }, "product");
    expect(saved.revision.criteria).toHaveLength(1);
    expect(saved.revision.criteria[0]).toMatchObject({ priority: "hard" });
    // The product's edit is not written as the recruiter's words (stage: the role thanked the
    // recruiter for "already adding" it).
    const line = await prisma.message.findFirstOrThrow({
      where: { threadId: roleThread, seq: { gt: asked.seq } }, orderBy: { seq: "desc" },
    });
    expect(line.role).toBe("system");
    expect(JSON.stringify(line.blocks)).toContain("standing requirement");
  });

});

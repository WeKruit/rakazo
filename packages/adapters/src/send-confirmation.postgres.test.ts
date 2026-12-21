import { randomUUID } from "node:crypto";
import { listRecruitingCandidates, setCandidateDecisionInTransaction } from "@rakazo/domain/roles";
import { ownMailboxSendRefusal } from "./own-mailbox-sends.js";
import { candidateMailCardRefusal } from "./send-cards.js";
import { humanMessageInclude, createDb, createThreadMessageInTransaction, type PrismaClient } from "@rakazo/db"
import { acquireSessionLease, answerRunInput, releaseSessionLease, submitConversationInput } from "@rakazo/domain/conversations";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adoptCardConfirmation,
  closeUnusedCardConfirmations,
  offerCardConfirmation,
  sendRequestHash,
} from "./send-confirmation.js";

const skip = process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL;
const REQUEST = { to: "ada@example.test", subject: "Backend role", body: "Hello Ada" };

describe.skipIf(skip)("send confirmation (Postgres)", () => {
  let db: ReturnType<typeof createDb>;
  let p: PrismaClient;
  const id = `send-confirm-${randomUUID()}`;
  const lane = { spaceId: id, threadId: `${id}-kruit`, botId: `${id}-kruit`, userId: id };

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    p = db.prisma;
    await p.user.create({ data: { id, name: "Synthetic recruiter", email: `${id}@test.invalid` } });
    await p.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
    await p.space.create({ data: { id, name: id, organizationId: id } });
    for (const bot of ["kruit", "other"]) {
      await p.bot.create({
        data: { id: `${id}-${bot}`, spaceId: id, userId: id, name: bot, color: "purple" },
      });
      await p.thread.create({
        data: { id: `${id}-${bot}`, spaceId: id, userId: id, botId: `${id}-${bot}` },
      });
    }
  });
  afterAll(async () => {
    await p.thread.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
    await p.bot.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
    await p.space.deleteMany({ where: { id } }).catch(() => undefined);
    await p.organization.deleteMany({ where: { id } }).catch(() => undefined);
    await p.user.deleteMany({ where: { id } }).catch(() => undefined);
    await p.$disconnect();
  });

  async function run(status: string, bot = "kruit") {
    // One live run per agent: the previous one ends as the next starts.
    await p.run.updateMany({
      where: { threadId: `${id}-${bot}`, status: { in: ["running", "waiting_input"] } },
      data: { status: "completed", completedAt: new Date() },
    });
    return p.run.create({
      data: {
        spaceId: id,
        botId: `${id}-${bot}`,
        threadId: `${id}-${bot}`,
        userId: id,
        status,
        trigger: "user",
      },
    });
  }

  function message(threadId: string, role: "user" | "bot", blocks: unknown[], extra = {}) {
    return p.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role,
        blocks: blocks as never,
        ...extra,
      }),
    );
  }

  /** A send card shown by an earlier run, as requestApproval leaves it. */
  async function card(
    options: { status?: string; hash?: string; bot?: string; native?: boolean } = {},
  ) {
    const bot = options.bot ?? "kruit";
    const shownBy = await run(options.native ? "waiting_input" : "completed", bot);
    const effect = await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: shownBy.id,
        kind: "send_email",
        idempotencyKey: `${id}:${randomUUID()}`,
        status: options.status ?? "intended",
        request: REQUEST,
      },
    });
    const shown = await message(
      `${id}-${bot}`,
      "bot",
      [
        {
          kind: "ask",
          text: "Send this email?",
          approvalEffectId: effect.id,
          ...(options.native ? { toolCallId: "native-" + effect.id } : {}),
          approvalEvidenceHash: options.hash ?? sendRequestHash(REQUEST),
          actions: [
            { id: "allow", label: "Send" },
            { id: "deny", label: "Not now" },
          ],
          status: options.status === "approved" ? "answered" : "pending",
        },
      ],
      { botId: `${id}-${bot}`, runId: shownBy.id },
    );
    return { effect, shown };
  }

  const typed = (threadId = lane.threadId) =>
    message(threadId, "user", [{ kind: "text", text: "yes send it" }]);

  const adopt = (runId: string, card: string, messageId?: string, request: unknown = REQUEST) =>
    adoptCardConfirmation(p, {
      ...lane,
      runId,
      confirmation: { card, ...(messageId ? { message: messageId } : {}) },
      toolName: "send_email",
      request,
    });

  it.each(["question", "revision", "cancel"] as const)(
    "does not accept an old card while a typed %s is unread or answered in another run",
    async (kind) => {
      const { effect, shown } = await card();
      const text = {
        question: "How long does hiring take?",
        revision: "Change the recipient",
        cancel: "Cancel this email",
      }[kind];
      const next = await p.$transaction(async (tx) => {
        const human = await createThreadMessageInTransaction(tx, {
          threadId: lane.threadId,
          role: "user",
          blocks: [{ kind: "text", text }],
        });
        return submitConversationInput(tx, lane, {
          kind: "message",
          trigger: "user",
          messageId: human.id,
          payload: { text },
        });
      });
      const approveOriginal = () =>
        answerRunInput(p, {
          spaceId: id,
          threadId: lane.threadId,
          answeredByUserId: id,
          runId: effect.runId,
          messageId: shown.id,
          answer: "allow",
        });
      expect(await approveOriginal()).toBe(false);
      const operationId = kind === "question" ? effect.runId : (await run("running")).id;
      await p.sessionInput.update({
        where: { id: next.inputId },
        data: { deliveredAt: new Date(), operationId },
      });
      expect(await approveOriginal()).toBe(kind === "question");
      expect(await approveOriginal()).toBe(false);
      const stored = await p.externalEffect.findUniqueOrThrow({ where: { id: effect.id } });
      expect(stored.status).toBe(kind === "question" ? "approved" : "intended");
      expect(stored.request).toEqual(REQUEST);
    },
  );

  it("drops four people only from this role and refuses the earlier all-person card", async () => {
    const scope = { spaceId: id, userId: id };
    const actor = { ...scope, email: `${id}@test.invalid`, isDeploymentOwner: false };
    const roster = Array.from({ length: 6 }, (_, n) => `person${n}@example.test`);
    const removed = roster.slice(0, 4);
    const roleId = lane.threadId;
    const other = `${id}-other`;
    for (const key of [roleId, other]) {
      await p.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: { ...scope, id: key, title: key, sourceThreadId: key, currentRevisionId: key, revision: 1 },
        });
        await tx.recruitingRoleRevision.create({
          data: { id: key, roleId: key, revision: 1, sourceRefs: [], criteria: [], preferences: [], definitionQuestions: [] },
        });
        await tx.thread.update({ where: { id: key }, data: { activeRecruitingRoleId: key } });
        await tx.recruitingCandidate.createMany({
          data: roster.map((contactEmail) => ({
            roleId: key, candidateKey: `contact:${contactEmail}`, contactName: "Alex", contactEmail, shortlisted: true,
          })),
        });
      });
    }
    const directory = async (key: string) => {
      const page = await listRecruitingCandidates(p, actor, { roleId: key });
      return page.items.map((person) => person.email!).sort();
    };
    const shown = await directory(roleId);
    const shownAt = new Date();
    expect(shown).toEqual(roster);
    const quote = `Remove ${removed.join(", ")} from this role and email everyone else.`;
    const msg = await message(roleId, "user", [{ kind: "text", text: quote }]);
    const human = await p.message.findUniqueOrThrow({ where: { id: msg.id }, include: humanMessageInclude });
    const keys = removed.map((email) => `contact:${email}`);
    await p.$transaction((tx) => setCandidateDecisionInTransaction(
      tx, actor, roleId, keys, keys.map((candidateKey) => ({ candidateKey, expectedRevision: 0 })),
      "pass", human, quote, false, true,
    ));
    expect(await directory(roleId)).toEqual(roster.slice(4));
    expect(await directory(other)).toEqual(roster);
    const check = (key: string, emails: string[]) =>
      candidateMailCardRefusal(p, { ...scope, roleId: key }, emails, shownAt);
    expect(await check(other, shown)).toBeUndefined();
    expect(await check(roleId, roster.slice(4))).toBeUndefined();
    const current = { ...scope, runId: (await run("completed")).id };
    const parallel = { ...scope, runId: (await run("completed", "other")).id };
    expect(await ownMailboxSendRefusal(p, parallel, { to: roster[0]! })).toBeUndefined();
    expect(await ownMailboxSendRefusal(p, current, { to: roster[4]! })).toBeUndefined();
    expect(await ownMailboxSendRefusal(p, current, { to: roster[0]! })).toMatch(/passed on for this role/);
    // A second identity at the same address cannot bypass the exclusion or inherit the decision.
    const alias = await p.recruitingCandidate.create({
      data: { roleId, candidateKey: "second-identity", contactEmail: roster[0]!.toUpperCase() },
    });
    expect(alias.consideration).toBeNull();
    const refusal = await check(roleId, shown);
    expect(refusal).toMatch(/passed on for this role/);
    for (const email of removed) expect(refusal).toContain(email);
  });

  it("a typed yes beside the card, offered to the run it started, confirms that card once", async () => {
    const { effect, shown } = await card();
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    const adopted = await adopt(current.id, effect.id, yes.id);
    expect(adopted).toMatchObject({ effect: { id: effect.id, status: "approved" } });
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "approved",
      runId: current.id,
    });
    const blocks = (await p.message.findUnique({ where: { id: shown.id } }))!.blocks as {
      status?: string;
      answer?: string;
    }[];
    expect(blocks[0]).toMatchObject({ status: "answered", answer: "allow" });
    // The same confirmation cannot be taken twice.
    expect(await adopt(current.id, effect.id, yes.id)).toEqual({ refused: "used" });
  });

  it("refuses a confirmation nobody offered", async () => {
    const { effect } = await card();
    const yes = await typed();
    const current = await run("running");
    expect(await adopt(current.id, effect.id, yes.id)).toEqual({ refused: "not_offered" });
  });

  it("refuses a later run's use of a confirmation offered to another run", async () => {
    const { effect } = await card();
    const yes = await typed();
    const offered = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: offered.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    const later = await run("running");
    expect(await adopt(later.id, effect.id, yes.id)).toEqual({ refused: "other_run" });
  });

  it("refuses a message the recruiter did not write", async () => {
    const { effect } = await card();
    const fromBot = await message(lane.threadId, "bot", [{ kind: "text", text: "sent" }], {
      botId: lane.botId,
    });
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: fromBot.id,
    });
    expect(await adopt(current.id, effect.id, fromBot.id)).toEqual({
      refused: "not_from_recruiter",
    });
  });

  it("refuses a message from another conversation", async () => {
    const { effect } = await card();
    const elsewhere = await typed(`${id}-other`);
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: elsewhere.id,
    });
    expect(await adopt(current.id, effect.id, elsewhere.id)).toEqual({
      refused: "not_from_recruiter",
    });
  });

  it("refuses a message written before the card", async () => {
    const earlier = await typed();
    const { effect } = await card();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: earlier.id,
    });
    expect(await adopt(current.id, effect.id, earlier.id)).toEqual({ refused: "before_card" });
  });

  it("refuses a card from another role lane", async () => {
    const { effect } = await card({ bot: "other" });
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    expect(await adopt(current.id, effect.id, yes.id)).toEqual({ refused: "no_card" });
  });

  it.each([
    { ...REQUEST, to: "someone@example.test" },
    { ...REQUEST, subject: "Edited subject" },
    { ...REQUEST, body: "Edited reply from a newer draft." },
  ])("requires fresh approval when the reviewed email changes", async (changed) => {
    const { effect } = await card();
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    expect(await adopt(current.id, effect.id, yes.id, changed)).toEqual({
      refused: "arguments_differ",
    });
  });

  it("refuses a card whose saved hash is not its request's", async () => {
    const { effect } = await card({ hash: sendRequestHash({ ...REQUEST, body: "other" }) });
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    expect(await adopt(current.id, effect.id, yes.id)).toEqual({ refused: "arguments_differ" });
  });

  it("uses one message for one card only", async () => {
    const first = await card();
    const second = await card();
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [first.effect.id, second.effect.id],
      messageId: yes.id,
    });
    expect(await adopt(current.id, first.effect.id, yes.id)).toMatchObject({ effect: {} });
    expect(await adopt(current.id, second.effect.id, yes.id)).toEqual({ refused: "message_used" });
  });

  it("closes an unused confirmation when its run ends, so no later run sends with it", async () => {
    const { effect, shown } = await card();
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    expect(await closeUnusedCardConfirmations(p, lane, current.id)).toBe(1);
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "failed",
    });
    const blocks = (await p.message.findUnique({ where: { id: shown.id } }))!.blocks as {
      status?: string;
    }[];
    expect(blocks[0]?.status).toBe("expired");
    expect(await adopt(current.id, effect.id, yes.id)).toEqual({ refused: "used" });
    const later = await run("running");
    expect(await adopt(later.id, effect.id, yes.id)).toEqual({ refused: "other_run" });
  });

  it("a used confirmation is not closed when its run ends", async () => {
    const { effect } = await card();
    const yes = await typed();
    const current = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: current.id,
      effectIds: [effect.id],
      messageId: yes.id,
    });
    await adopt(current.id, effect.id, yes.id);
    expect(await closeUnusedCardConfirmations(p, lane, current.id)).toBe(0);
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "approved",
    });
  });

  it("a press on the card after a typed offer is not closed with the offered run", async () => {
    const earlier = await typed();
    const { effect, shown } = await card();
    const offered = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: offered.id,
      effectIds: [effect.id],
      messageId: earlier.id,
    });
    expect(
      await answerRunInput(p, {
        spaceId: id,
        threadId: lane.threadId,
        answeredByUserId: id,
        runId: effect.runId,
        messageId: shown.id,
        answer: "allow",
      }),
    ).toBe(true);
    expect(await closeUnusedCardConfirmations(p, lane, offered.id)).toBe(0);
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "approved",
    });
  });

  it("a press that reached the run as words confirms only in that run", async () => {
    const { effect } = await card({ status: "approved" });
    const pressed = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: pressed.id,
      effectIds: [effect.id],
      press: true,
    });
    const other = await run("running");
    expect(await adopt(other.id, effect.id)).toEqual({ refused: "other_run" });
    expect(await adopt(pressed.id, effect.id)).toMatchObject({
      effect: { id: effect.id, status: "approved" },
    });
    expect(await adopt(pressed.id, effect.id)).toEqual({ refused: "used" });
  });

  it("a press confirmation the run did not use closes with the run", async () => {
    const { effect } = await card({ status: "approved" });
    const pressed = await run("running");
    await offerCardConfirmation(p, lane, {
      runId: pressed.id,
      effectIds: [effect.id],
      press: true,
    });
    expect(await closeUnusedCardConfirmations(p, lane, pressed.id)).toBe(1);
    expect(await p.externalEffect.findUnique({ where: { id: effect.id } })).toMatchObject({
      status: "failed",
    });
  });

  it("a message steered into a live run offers that run's own waiting cards", async () => {
    const current = await run("running");
    const effect = await p.externalEffect.create({
      data: {
        spaceId: id,
        runId: current.id,
        kind: "send_email",
        idempotencyKey: `${id}:${randomUUID()}`,
        status: "intended",
        request: REQUEST,
      },
    });
    await message(
      lane.threadId,
      "bot",
      [
        {
          kind: "ask",
          text: "Send this email?",
          approvalEffectId: effect.id,
          approvalEvidenceHash: sendRequestHash(REQUEST),
          actions: [
            { id: "allow", label: "Send" },
            { id: "deny", label: "Not now" },
          ],
          status: "pending",
        },
      ],
      { botId: lane.botId, runId: current.id },
    );
    const yes = await typed();
    await offerCardConfirmation(p, lane, { runId: current.id, messageId: yes.id });
    expect(await adopt(current.id, effect.id, yes.id)).toMatchObject({ effect: { id: effect.id } });
  });
});

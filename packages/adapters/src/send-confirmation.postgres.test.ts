import { blocksToAgentHistoryText } from "@rakazo/core";
import { randomUUID } from "node:crypto";
import {
  acquireSessionLease,
  answerRunInput,
  answerUnchangedSendCard,
  releaseSessionLease,
  createDb,
  createThreadMessageInTransaction,
  type PrismaClient,
  submitConversationInput,
} from "@rakazo/db";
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
    "does not accept an old card while a %s is unread; only a side question leaves it approvable",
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

  it.each([
    "exact",
    "ambiguous",
    "earlier",
    "different words",
    "newer edit",
    "closed",
    "changed request",
  ])("native typed consent uses the original button transaction once: %s", async (scenario) => {
    const text = "可以，发吧";
    const blocks = [{ kind: "text" as const, text, recruitingContext: { roleTitle: "Senior Data Engineer" } }];
    const say = () => message(lane.threadId, "user", blocks);
    const before = scenario === "earlier" ? await say() : undefined;
    const { effect, shown } = await card({ native: true });
    const other = scenario === "ambiguous" ? await card({ native: true }) : undefined;
    const human = before ?? (await say());
    const submit = (messageId: string, words: string) =>
      p.$transaction((tx) =>
        submitConversationInput(tx, lane, {
          kind: "message",
          trigger: "user",
          messageId,
          payload: { text: words },
        }),
      );
    const input = await submit(human.id, blocksToAgentHistoryText(blocks));
    if (scenario === "newer edit") {
      const edit = await message(lane.threadId, "user", [
        { kind: "text", text: "先改一下，不要发" },
      ]);
      await submit(edit.id, "先改一下，不要发");
    }
    if (scenario === "closed")
      await p.externalEffect.update({ where: { id: effect.id }, data: { status: "denied" } });
    if (scenario === "changed request")
      await p.externalEffect.update({
        where: { id: effect.id },
        data: { request: { ...REQUEST, to: "different@example.test" } },
      });
    const lease = await acquireSessionLease(p, input.sessionId, randomUUID());
    expect(lease).toBeTruthy();
    try {
      const accept = () =>
        answerUnchangedSendCard(p, lease!, {
          ...lane,
          runId: effect.runId,
          effectId: effect.id,
          toolCallId: "native-" + effect.id,
          inputId: input.inputId,
          messageId: human.id,
          text: scenario === "different words" ? "替换" : text,
        });
      const result = await accept();
      expect(result.kind).toBe(scenario === "exact" ? "answered" : "unavailable");
      const decision = await p.sessionInput.findMany({
        where: { sessionId: input.sessionId, kind: "cardAnswer", messageId: human.id },
      });
      const original = await p.message.findUniqueOrThrow({ where: { id: shown.id } });
      if (scenario === "exact") {
        expect(decision).toHaveLength(1);
        expect(decision[0]?.payload).toMatchObject({
          approved: true,
          effectId: effect.id,
          text,
          runId: effect.runId,
        });
        expect(original.blocks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ answer: "allow", answeredInChat: true, status: "answered" }),
          ]),
        );
        expect((await accept()).kind).toBe("unavailable");
        expect(
          await p.event.findFirst({
            where: {
              threadId: lane.threadId,
              type: "effect.approval.answered",
              payload: { path: ["effectId"], equals: effect.id },
            },
          }),
        ).toMatchObject({
          payload: expect.objectContaining({ answerMessageId: human.id, messageId: shown.id }),
        });
      } else {
        expect(decision).toHaveLength(0);
        expect(await p.sessionInput.findUnique({ where: { id: input.inputId } })).toMatchObject({
          deliveredAt: null,
        });
      }
    } finally {
      await releaseSessionLease(p, lease!);
      await p.run.updateMany({
        where: { id: { in: [effect.runId, ...(other ? [other.effect.runId] : [])] } },
        data: { status: "completed" },
      });
    }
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

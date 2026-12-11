import assert from "node:assert/strict";
import { readCandidateMailDisposition } from "../../../packages/adapters/src/candidate-mail-disposition.ts";
import { observedMailMaterial } from "./mail-observation.mjs";

export function candidateMailIntakeFixture({
  localModel,
  app,
  rpc,
  scope,
  roleId,
  threadId,
  group,
  candidateKey,
  candidate,
  sender,
  sourceId,
  wait,
}) {
  function controlledArchive(
    original,
    material,
    { clarification, priorReceiptIds = [], anchor = original.providerMessageId } = {},
  ) {
    const notes = (input) => ({
      anchor,
      tool: "recruiting_notes",
      input,
    });
    const archive = notes({
      ...original,
      operation: "archive_material",
      ownerEmail: candidate,
      ...material,
    });
    const read = notes({ operation: "list_materials", candidateKeys: [candidateKey] });
    const resolve = notes({
      ...original,
      operation: "resolve_mail_materials",
      suppliedCategories: [], instructionsToAssistant: null,
      ...(clarification
        ? { outcome: "needs_clarification", reason: clarification.question }
        : { outcome: "archived" }),
    });
    const ask = clarification && { anchor, tool: "ask_user", input: clarification };
    localModel.turn((frames) => {
      if (!archive.done) return archive;
      if (!read.done) return read;
      if (resolve.done)
        return ask && !ask.done ? ask : { text: "The material review is recorded." };
      const output = frames
        .flatMap((f) => (Array.isArray(f.content) ? f.content : []))
        .find((b) => b.type === "tool_result" && b.tool_use_id === archive.toolUseId);
      const content =
        typeof output?.content === "string"
          ? output.content
          : output?.content?.map((b) => b.text).join("\n");
      const id = content?.match(/"materialReceiptId"\s*:\s*"([^"]+)"/)?.[1];
      assert.ok(id, "The archive tool must return a receipt to the controlled model");
      resolve.input.materialReceiptIds = [...priorReceiptIds, id];
      return resolve;
    });
    return resolve;
  }
  function controlledInterest(fresh, evidence) {
    const premature = "I have finished processing this email.";
    const state = { premature, attemptedStop: false, observedFeedback: false };
    evidence.materialStop = state;
    const classify = {
      anchor: fresh.id,
      tool: "recruiting_notes",
      input: {
        operation: "resolve_mail_materials",
        suppliedCategories: [], instructionsToAssistant: null,
        sourceId,
        providerMessageId: fresh.id,
        outcome: "no_new_material",
        reason: "The candidate expressed interest.",
      },
    };
    const draft = {
      anchor: fresh.id,
      tool: "mail__reply_to_email",
      input: {
        reply_to_uuid: fresh.id,
        eaccount: sender,
        open_questions: [],
        subject: "Re: " + fresh.subject,
        body: {
          text: "Thanks for your interest. What is your preferred way to continue the conversation?",
        },
      },
    };
    const receipt = {
      anchor: fresh.id,
      tool: "read_send_receipts",
      input: { recipient: candidate, roleId },
    };
    localModel.turn(async (frames) => {
      if (!state.attemptedStop) {
        state.attemptedStop = true;
        return { text: premature };
      }
      if (!state.observedFeedback) {
        const feedback = frames
          .filter((f) => f.role === "user")
          .flatMap((f) =>
            typeof f.content === "string"
              ? [f.content]
              : f.content.filter((b) => b.type === "text").map((b) => b.text),
          )
          .find(
            (t) =>
              t.includes("resolve_mail_materials") &&
              t.includes(fresh.id) &&
              t.includes("missing a material disposition"),
          );
        assert.ok(feedback, "Expected the real native Stop feedback for this original");
        state.observedFeedback = true;
        const page = await rpc("threads/messages", { groupId: group.id, includePeerRuns: true });
        state.prematureVisibleBeforeSettlement = page.messages.some(
          (m) =>
            m.role === "bot" &&
            m.blocks.some((b) => b.kind === "text" && b.text.includes(premature)),
        );
        assert.equal(state.prematureVisibleBeforeSettlement, false);
      }
      if (!classify.done) return classify;
      if (!draft.done) return draft;
      if (!receipt.done) return receipt;
      const output = frames
        .flatMap((f) => (Array.isArray(f.content) ? f.content : []))
        .find((b) => b.type === "tool_result" && b.tool_use_id === receipt.toolUseId);
      const raw =
        typeof output?.content === "string"
          ? output.content
          : output?.content?.map((b) => b.text).join("\n");
      const read = JSON.parse(raw);
      const sent = read.receipts.find(
        (r) => r.provider?.originalEmailId === fresh.id && r.roleId === roleId,
      );
      assert.equal(sent?.approved, true);
      assert.equal(sent?.provider.status, "sent");
      assert.ok(sent.provider.sentAt);
      assert.deepEqual(sent.cardDraft.to, [candidate]);
      state.sendReceipt = sent;
      state.finalText = `I sent the approved reply to ${sent.cardDraft.to[0]}.`;
      return { text: state.finalText };
    });
  }
  async function observeOriginal(mail, expected) {
    const original = { sourceId, providerMessageId: mail.id };
    // The agent may account for the original after it shows the reply card, in the same turn.
    const disposition = await wait(
      "a filing disposition for the original",
      () => readCandidateMailDisposition(app.prisma, scope, { roleId, ...original }),
      300000,
    );
    const inbox = await app.prisma.recruitingInboxMessage.findFirstOrThrow({
      where: {
        ...scope,
        roleId,
        sourceId,
        sourceKind: "observed",
        direction: "received",
        email: { path: ["providerMessageId"], equals: mail.id },
      },
      select: { id: true, email: true },
    });
    assert.equal(inbox.email.sender, candidate);
    assert.deepEqual(inbox.email.recipients, [sender]);
    assert.equal(inbox.email.providerThreadId, mail.threadId);
    assert.equal(inbox.email.body, mail.text);
    assert.equal(disposition?.providerMessageId, mail.id);
    assert.equal(disposition?.sourceId, sourceId);
    if (!expected) {
      assert.equal(disposition.outcome, "no_new_material");
      assert.deepEqual(disposition.materialReceiptIds, []);
      return { disposition, inboxId: inbox.id };
    }
    const profile = await rpc("recruiting/notes/materials", {
      roleId,
      candidateKeys: [candidateKey],
    });
    const receipts = await app.prisma.externalEffect.findMany({
      where: {
        spaceId: scope.spaceId,
        kind: "recruiting_mail_material",
        status: "completed",
        run: { ...scope, threadId },
        id: { in: disposition.materialReceiptIds },
      },
      select: { id: true, result: true },
    });
    const visible = observedMailMaterial({
      original: { ...original, inboxId: inbox.id },
      candidateKey,
      expected,
      disposition,
      receipts,
      profile,
    });
    return { candidateKey, roleId, disposition, visible };
  }
  return { controlledArchive, controlledInterest, observeOriginal };
}

export async function checkMaterialClarification({
  app,
  scope,
  rpc,
  roleId,
  group,
  candidateKey,
  sourceId,
  wait,
  ingress,
  emulator,
  controlledArchive,
  evidence,
  makeLetter,
}) {
  const portfolio = "https://work.example.test/riley";
  const unlabelled = "https://files.example.test/riley-new";
  const question = "What does Riley’s second link contain?";
  const answer = "An updated résumé";
  const mail = makeLetter(
    `My work samples are at ${portfolio}. Here is the additional link we discussed: ${unlabelled}`,
  );
  const original = { sourceId, providerMessageId: mail.id };
  const read = () => readCandidateMailDisposition(app.prisma, scope, { roleId, ...original });
  const items = async () =>
    (
      await rpc("recruiting/notes/materials", { roleId, candidateKeys: [candidateKey] })
    ).items.filter(
      (item) =>
        item.candidateKey === candidateKey &&
        item.sourceId === sourceId &&
        item.providerMessageId === mail.id,
    );
  const questions = async () =>
    (await rpc("threads/messages", { groupId: group.id, includePeerRuns: true })).messages.flatMap(
      (msg) =>
        msg.blocks
          .filter((b) => b.kind === "ask" && b.text === question)
          .map((block) => ({ messageId: msg.id, runId: msg.runId, block })),
    );
  const sends = () =>
    emulator.instantly
      .outbox()
      .filter((m) => m.ue_type === 3)
      .map((m) => m.id);
  const replay = async () => {
    const after = Date.now();
    assert.ok((await ingress()).ok);
    await wait("completed mailbox scan after duplicate notification", async () => {
      const cursor = JSON.stringify([sourceId, mail.mailbox]);
      const [progress] = await app.prisma
        .$queryRaw`SELECT mailbox_cursors->${cursor}->>'through' AS through
        FROM recruiting_inbox_index_progress WHERE user_id=${scope.userId} AND space_id=${scope.spaceId}`;
      return Date.parse(progress?.through) >= after;
    });
  };
  const before = sends();
  const firstReview = controlledArchive(
    original,
    { category: "portfolio", source: { kind: "url", url: portfolio } },
    {
      clarification: { question, options: [answer, "A second work sample"] },
    },
  );
  emulator.instantly.seedMailboxHistory([mail]);
  assert.ok((await ingress()).ok);
  const card = await wait(
    "public material clarification for the original",
    async () => (await questions())[0],
  );
  const pending = await read();
  assert.equal(pending?.outcome, "needs_clarification");
  assert.equal(pending.reason, question);
  const known = await items();
  assert.equal(known.length, 1);
  assert.equal(known[0].category, "portfolio");
  assert.equal(known[0].source.url, portfolio);
  assert.deepEqual(pending.materialReceiptIds, [known[0].materialReceiptId]);
  await replay();
  assert.deepEqual(await questions(), [card]);
  assert.deepEqual(await read(), pending);
  assert.deepEqual(sends(), before);
  const state = {
    original,
    roleId,
    candidateKey,
    pending,
    known,
    questionCard: card,
  };
  evidence.materialClarification = state;
  // The simulated model has the first receipt from its own archive tool result.
  controlledArchive(
    original,
    { category: "resume", currentResume: true, source: { kind: "url", url: unlabelled } },
    {
      priorReceiptIds: firstReview.input.materialReceiptIds,
      anchor: answer,
    },
  );
  const option = card.block.actions.find((o) => o.label === answer);
  assert.ok(option);
  await rpc("threads/answer", {
    groupId: group.id,
    messageId: card.messageId,
    runId: card.runId,
    answer: option.id,
  });
  const resolved = await wait(
    "the original resolved with all material after the human decision",
    async () => {
      const disposition = await read();
      return disposition?.outcome === "archived" && disposition;
    },
  );
  const reopened = await items();
  assert.equal(reopened.length, 2);
  assert.deepEqual(
    new Set(reopened.map((item) => item.materialReceiptId)),
    new Set(resolved.materialReceiptIds),
  );
  assert.ok(
    reopened.some(
      (item) =>
        item.category === "portfolio" &&
        item.source.url === portfolio &&
        item.inboxId === known[0].inboxId,
    ),
  );
  assert.ok(
    reopened.some(
      (item) =>
        item.category === "resume" &&
        item.currentResume &&
        item.source.url === unlabelled &&
        item.inboxId === known[0].inboxId,
    ),
  );
  await replay();
  const answerInput = await app.prisma.sessionInput.findFirstOrThrow({
    where: {
      session: { ...scope, threadId: group.threadId },
      kind: "cardAnswer",
      payload: { path: ["toolCallId"], equals: card.block.toolCallId },
    },
    select: { id: true },
  });
  await wait("completed role turn after the material decision", () =>
    app.prisma.run.findFirst({
      where: { id: answerInput.id, threadId: group.threadId, status: "completed" },
      select: { id: true },
    }),
  );
  const settledCards = await questions();
  assert.equal(settledCards.length, 1);
  assert.equal(settledCards[0].messageId, card.messageId);
  assert.equal(settledCards[0].block.status, "answered");
  assert.deepEqual(sends(), before);
  const inputs = await app.prisma.sessionInput.count({
    where: {
      session: { ...scope, threadId: group.threadId },
      kind: "followUp",
      trigger: "recruiting_checkin",
      payload: { path: ["checkinReplyIds"], array_contains: [mail.id] },
    },
  });
  assert.equal(inputs, 1);
  Object.assign(state, { resolved, reopened, answeredCard: settledCards[0], inputs });
}

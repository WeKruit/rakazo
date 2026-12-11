import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readCandidateMailDisposition } from "../../../packages/adapters/src/candidate-mail-disposition.ts";
import { instantlyPushToken } from "../../../packages/adapters/src/index.ts";

// Stop the second draft at the specified SDK storage boundary after its public card commits.
async function holdSecondDeferral(originalId, beforeNativeCall) {
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/product_role_[a-zA-Z0-9_]+$/);
  assert.match(originalId, /^[a-f0-9-]{36}$/);
  const { Client } = createRequire(new URL("../../../packages/db/package.json", import.meta.url))(
    "pg",
  );
  const client = new Client({ connectionString: url.href });
  await client.connect();
  client.unref();
  await client.query("SELECT pg_advisory_lock(7509, 1)");
  await client.query(`CREATE FUNCTION test_hold_second_deferral() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.body#>>'{attachment,type}'='hook_deferred_tool' AND
         NEW.body#>>'{attachment,toolInput,reply_to_uuid}'='${originalId}'
         OR (${beforeNativeCall ? "true" : "false"} AND
           NEW.body->'message'->'content' @> jsonb_build_array(jsonb_build_object(
             'type','tool_use','input',jsonb_build_object('reply_to_uuid','${originalId}')))) THEN
        PERFORM pg_advisory_xact_lock(7509, 1);
      END IF;
      RETURN NEW;
    END $$`);
  await client.query(
    "CREATE TRIGGER test_hold_second_deferral BEFORE INSERT ON session_entries FOR EACH ROW EXECUTE FUNCTION test_hold_second_deferral()",
  );
  if (beforeNativeCall) {
    await client.query(`CREATE FUNCTION test_hold_second_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status='waiting_input' AND EXISTS (
          SELECT 1 FROM messages m CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
          WHERE m."runId"=NEW.id AND b#>>'{mailReply,inReplyTo,emailId}'='${originalId}'
        ) THEN PERFORM pg_advisory_xact_lock(7509, 1); END IF;
        RETURN NEW;
      END $$`);
    await client.query("CREATE TRIGGER test_hold_second_pause BEFORE UPDATE OF status ON runs FOR EACH ROW EXECUTE FUNCTION test_hold_second_pause()");
  }
  return async () => {
    await client.query("SELECT pg_advisory_unlock(7509, 1)");
    if (beforeNativeCall) {
      await client.query("DROP TRIGGER test_hold_second_pause ON runs");
      await client.query("DROP FUNCTION test_hold_second_pause()");
    }
    await client.query("DROP TRIGGER test_hold_second_deferral ON session_entries");
    await client.query("DROP FUNCTION test_hold_second_deferral()");
    await client.end();
  };
}

// A controlled local Messages responder. It can ask about the three originals only after the
// SDK receives them. It can draft the policy only after it sees the recruiter's actual answer.
function installResponse({
  model,
  originals,
  serverId,
  sender,
  policy,
  privateTerms,
  question,
  report,
}) {
  const steps = [];
  const intake = originals.map((m) => ({
    anchor: m.id,
    tool: "recruiting_notes",
    input: {
      operation: "resolve_mail_materials",
      suppliedCategories: [], instructionsToAssistant: null,
      sourceId: serverId,
      providerMessageId: m.id,
      outcome: "no_new_material",
      reason: "The candidate asks about compensation.",
    },
  }));
  model.turn((frames) => {
    const text = frames
      .filter((frame) => frame.role === "user")
      .flatMap((frame) =>
        typeof frame.content === "string"
          ? [frame.content]
          : frame.content.filter((b) => b.type === "text").map((b) => b.text),
      )
      .join("\n");
    for (const original of originals) {
      if (text.includes(original.body.text) && text.includes(original.id))
        report.seenOriginals[original.id] = true;
    }
    const unresolved = intake.find((step) => report.seenOriginals[step.anchor] && !step.done);
    if (unresolved) return unresolved;
    if (text.includes(policy)) report.sawRecruiterAnswer = true;
    if (!report.sawRecruiterAnswer) {
      if (!report.asked && Object.keys(report.seenOriginals).length === originals.length) {
        report.asked = true;
        return { text: question };
      }
      return { text: "I have reviewed the incoming correspondence." };
    }
    if (steps.length === 0) {
      // Deliberately replay the first tool call under a new SDK invocation after the partial send.
      for (const original of [originals[0], originals[1], originals[0], originals[2]]) {
        const body =
          "Thanks for asking. " +
          policy +
          (original.body.text.includes(privateTerms)
            ? ` The published range does not include an agreement to ${privateTerms}.`
            : "");
        steps.push({
          anchor: "",
          tool: "mail__reply_to_email",
          input: {
            reply_to_uuid: original.id,
            eaccount: sender,
            open_questions: [],
            subject: original.subject,
            body: { text: body },
          },
        });
      }
    }
    return steps.find((step) => !step.done) ?? { text: "I have finished reviewing these replies." };
  });
}

export async function checkSharedQuestion({
  app,
  rpc,
  emulator,
  sender,
  group,
  serverId,
  roleId,
  other,
  spaceId,
  userId,
  localModel,
  parkedRestart,
  crashAfterSend,
  beforeNativeCall,
  evidence,
  startWorker,
  stopWorker,
  wait,
  log,
}) {
  const state = {
    seenOriginals: {},
    asked: false,
    sawRecruiterAnswer: false,
    approvals: [],
    providerReceiptIds: [],
  };
  evidence.sharedQuestion = state;
  const provider = emulator.instantly;
  const setup = "Prepare this role's outreach mailbox as a draft. Leave every email unsent.";
  localModel.turn({
    anchor: setup,
    tool: "mail__ensure_role_campaign",
    input: { eaccount: sender },
    text: "The role's draft mailbox is ready.",
  });
  state.originalWorker = await startWorker(crashAfterSend);
  state.setupSeq = (await rpc("threads/send", { groupId: group.id, text: setup })).seq;
  const binding = await wait("native role campaign created by this role's SDK run", () =>
    app.prisma.recruitingRoleCampaign.findFirst({
      where: {
        roleId,
        mcpServerId: serverId,
        eaccount: sender,
        link: "own",
        run: { threadId: group.threadId },
      },
      select: { id: true, runId: true, campaignId: true },
    }),
  );
  const { campaignId } = binding;
  state.roleCampaign = binding;
  await wait("role mailbox setup finished", () =>
    app.prisma.run.findFirst({ where: { id: binding.runId, status: "completed" } }),
  );
  const serve = provider.fetch.bind(provider);
  state.providerLists = [];
  provider.fetch = async (url, init) => {
    const response = await serve(url, init);
    if (url.hostname === "mcp.instantly.ai" && init?.body) {
      const { method, params } = JSON.parse(init.body);
      if (method === "tools/call" && params.name === "list_emails") {
        const { result } = await response.clone().json();
        state.providerLists.push({
          at: new Date().toISOString(),
          args: params.arguments,
          ids: result.structuredContent?.items?.map((m) => m.id) ?? [],
          error: result.isError ?? false,
        });
      }
    }
    return response;
  };
  const policy = `The published base salary range is USD ${randomInt(121, 155)},000 to USD ${randomInt(160, 190)},000 per year.`;
  const privateTerms = `a signing bonus of USD ${randomInt(7, 19)},000`;
  const privateRequest = `Could you consider ${privateTerms} for me? Please keep my request private.`;
  const question =
    "Three people have asked about base pay. Which salary range may I share with them?";
  const prompts = [
    "What is the base salary band?",
    "What does this level usually pay?",
    `Could you share the range for the role? ${privateRequest}`,
  ];
  const first = Array.from({ length: 10 }, (_, i) => ({
    id: randomUUID(),
    threadId: randomUUID(),
    campaignId,
    candidate: `person${i}@mail.example.test`,
    mailbox: sender,
    inbound: false,
    subject: `Role invitation ${i + 1}`,
    text: "Would you like to hear about this role?",
    at: new Date(Date.now() - 3600000).toISOString(),
  }));
  provider.seedMailboxHistory(first);
  const originals = prompts.map((text, i) => provider.receive({ replyTo: first[i].id, text }));
  state.seededFirstContacts = first.map(({ id, threadId, candidate }) => ({
    id,
    threadId,
    candidate,
  }));
  state.incoming = originals.map((m) => ({
    id: m.id,
    thread: m.thread_id,
    from: m.from_address_email,
    body: m.body.text,
  }));
  state.policy = policy;
  const outgoing = () => provider.outbox().filter((m) => m.ue_type === 3);
  const messages = async () =>
    (await rpc("threads/messages", { groupId: group.id, includePeerRuns: true })).messages;
  const push = async () => {
    const result = await app.app.request("/api/v1/mail-push/instantly", {
      method: "POST",
      headers: {
        authorization: `Bearer ${instantlyPushToken("internal-emulator")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ event_type: "reply_received", email_account: sender }),
    });
    assert.ok(result.ok);
  };
  installResponse({
    model: localModel,
    originals,
    serverId,
    sender,
    policy,
    privateTerms,
    question,
    report: state,
  });
  await push();
  const sharedAsk = (m) =>
    m.role === "bot" && m.blocks.some((b) => b.kind === "text" && b.text.includes(question));
  state.clarificationId = (
    await wait("one shared question in the role chat", async () =>
      (await messages()).find(sharedAsk),
    )
  ).id;
  assert.equal(outgoing().length, 0);
  const marketAnswer =
    "You may tell all three: " +
    policy +
    " I haven't agreed to an individual exception. Prepare each reply for my review.";
  const decisions = () =>
    Promise.all(
      originals.map((mail) =>
        readCandidateMailDisposition(
          app.prisma,
          { spaceId, userId },
          { roleId, sourceId: serverId, providerMessageId: mail.id },
        ),
      ),
    );
  state.materialDecisions = await decisions();
  for (const [i, decision] of state.materialDecisions.entries()) {
    assert.equal(decision?.sourceId, serverId);
    assert.equal(decision?.providerMessageId, originals[i].id);
    assert.equal(decision?.outcome, "no_new_material");
    assert.deepEqual(decision.materialReceiptIds, []);
  }
  const releaseDeferral = parkedRestart || crashAfterSend ? null : await holdSecondDeferral(originals[1].id, beforeNativeCall);
  state.answerSeq = (await rpc("threads/send", { groupId: group.id, text: marketAnswer })).seq;
  log("One public policy clarification answered in the role chat");
  const approvalFor = async (original) => {
    for (const m of await messages()) {
      const block = m.blocks.find(
        (b) =>
          b.kind === "ask" &&
          b.approvalEffectId &&
          b.mailReply?.inReplyTo.emailId === original.id &&
          b.mailReply.status === "needs_approval",
      );
      if (block)
        return {
          messageId: m.id,
          runId: m.runId,
          effectId: block.approvalEffectId,
          toolCallId: block.toolCallId,
          draft: block.mailReply,
        };
    }
  };
  const approve = (card) =>
    rpc("threads/answer", {
      groupId: group.id,
      messageId: card.messageId,
      runId: card.runId,
      answer: { action: "send", body: card.draft.body, cc: card.draft.cc },
    });
  for (const [i, original] of originals.entries()) {
    const card = await wait(`pending approval for original ${i + 1}`, () => approvalFor(original));
    assert.equal(card.draft.inReplyTo.threadId, original.thread_id);
    assert.equal(card.draft.inReplyTo.roleId, roleId);
    assert.deepEqual(card.draft.inReplyTo.receivedContent, {
      text: original.body.text,
      isSnippet: false,
    });
    assert.deepEqual(card.draft.to, [original.from_address_email]);
    assert.deepEqual([...card.draft.cc, ...card.draft.bcc], []);
    assert.ok(card.draft.body.includes(policy));
    assert.equal(card.draft.body.includes(privateTerms), i === 2);
    assert.ok(!card.draft.body.includes(privateRequest));
    assert.equal(outgoing().length, i);
    if (i === 1) {
      state.beforeRestart = outgoing().map((m) => m.id);
      const checkpoint = async () =>
        (
          await app.prisma.sessionValue.findFirst({
            where: { key: "deferred", session: { threadId: group.threadId } },
            select: { value: true },
          })
        )?.value;
      const toolCallId = card.toolCallId;
      assert.ok(toolCallId);
      const nativeFrames = async () => {
        const [native] = await app.prisma.$queryRaw`SELECT
          count(*) FILTER (WHERE e.body->'message'->'content' @> jsonb_build_array(jsonb_build_object('type','tool_use','id',${toolCallId}::text)))::int AS calls,
          count(*) FILTER (WHERE e.body#>>'{attachment,toolUseID}'=${toolCallId})::int AS attachments
          FROM session_entries e JOIN conversation_sessions s ON s.id=e."sessionId" WHERE s."threadId"=${group.threadId}`;
        return native;
      };
      if (parkedRestart)
        await wait(
          "native SDK checkpoint for the exact public approval",
          async () => (await checkpoint())?.effectId === card.effectId,
        );
      await stopWorker();
      const { status } = await app.prisma.run.findUniqueOrThrow({
        where: { id: card.runId },
        select: { status: true },
      });
      state.publicRunStatusAtCrash = status;
      if (beforeNativeCall) assert.equal(status, "running");
      state.checkpointAtCrash = await checkpoint();
      if (releaseDeferral) {
        const native = await nativeFrames();
        await releaseDeferral();
        assert.notEqual(state.checkpointAtCrash?.effectId, card.effectId);
        assert.equal(native.attachments, 0);
        if (beforeNativeCall) assert.equal(native.calls, 0);
        else assert.ok(native.calls === 0 || native.calls === 1);
        state.nativeCallAtCrash = native;
      }
      state.restartMode = parkedRestart ? "parked" : beforeNativeCall ? "before-native-call" : "public-card";
      state.replacementWorker = await startWorker();
      state.restartedAt = new Date().toISOString();
      assert.notEqual(state.replacementWorker, state.originalWorker);
      const restored = await approvalFor(original);
      assert.ok(restored);
      // canAnswer is a live projection of the run; the persisted draft and card identity must match.
      const { canAnswer: _before, ...originalDraft } = card.draft;
      const { canAnswer: _restored, ...restoredDraft } = restored.draft;
      assert.deepEqual({ ...restored, draft: restoredDraft }, { ...card, draft: originalDraft });
      await push();
      assert.deepEqual(
        outgoing().map((m) => m.id),
        state.beforeRestart,
      );
      log("Replaced worker with one provider receipt and the next exact draft still pending");
    }
    await approve(card);
    const sent = await wait(`candidate mailbox receipt ${i + 1}`, () =>
      outgoing().find((m) => m.thread_id === original.thread_id),
    );
    if (crashAfterSend && i === 0) {
      const read = () =>
        app.prisma.externalEffect.findUniqueOrThrow({ where: { id: card.effectId } });
      const before = await read();
      assert.equal(before.status, "executing");
      assert.equal(before.result.mailReplyApproval.sentAt, null);
      assert.equal(sent.body.text, card.draft.body);
      assert.equal(sent.subject, card.draft.subject);
      assert.equal(sent.from_address_email, sender);
      assert.equal(sent.to_address_email_list, original.from_address_email);
      const approval = await app.prisma.event.findFirstOrThrow({
        where: { type: "effect.approval.answered", runId: card.runId,
          payload: { path: ["effectId"], equals: card.effectId } },
      });
      assert.equal(approval.payload.answer, "allow");
      assert.ok(approval.createdAt.getTime() <= Date.parse(sent.timestamp_email));
      await stopWorker();
      const restarted = await startWorker();
      assert.notEqual(state.originalWorker, restarted);
      state.crash = {
        original: card, approvalId: approval.id, received: sent.id,
        originalWorker: state.originalWorker, restarted, statusAtKill: before.status,
        resultAtKill: before.result,
      };
      await push();
      const recovered = await wait("original dispatch settled after losing its receipt", async () => {
        const effect = await read();
        return ["completed", "uncertain"].includes(effect.status) && effect;
      }, 90000);
      state.crash.finalStatus = recovered.status;
      state.crash.finalResult = recovered.result;
      const visible = await wait("same original card reflects the recovered outcome", async () => {
        const persisted = (await messages()).find(m => m.id === card.messageId);
        const block = persisted?.blocks.find(b => b.approvalEffectId === card.effectId);
        return block?.mailReply?.canAnswer === false &&
          block.mailReply.status === (recovered.status === "completed" ? "sent" : "unknown") && block;
      });
      assert.deepEqual(visible.mailReply.inReplyTo, card.draft.inReplyTo);
      state.crash.finalCardStatus = visible.mailReply.status;
      assert.deepEqual(outgoing().map(m => m.id), [sent.id]);
      evidence.passed = true;
      return;
    }
    assert.equal(sent.body.text, card.draft.body);
    assert.equal(sent.subject, card.draft.subject);
    assert.equal(sent.from_address_email, sender);
    assert.equal(sent.to_address_email_list, original.from_address_email);
    const approval = await app.prisma.event.findFirstOrThrow({
      where: {
        threadId: group.threadId,
        runId: card.runId,
        type: "effect.approval.answered",
        payload: { path: ["effectId"], equals: card.effectId },
      },
      select: { id: true, createdAt: true, payload: true },
    });
    assert.equal(approval.payload.answer, "allow");
    assert.ok(approval.createdAt.getTime() <= Date.parse(sent.timestamp_email));
    await wait("completed approved effect", () =>
      app.prisma.externalEffect.findFirst({ where: { id: card.effectId, status: "completed" } }),
    );
    state.approvals.push({
      ...card,
      providerReceiptId: sent.id,
      decisionId: approval.id,
      approvedAt: approval.createdAt,
      deliveredAt: sent.timestamp_email,
    });
    state.providerReceiptIds.push(sent.id);
  }
  await push();
  await wait("last approval delivered to the role's SDK session", () =>
    app.prisma.sessionInput.findFirst({
      where: {
        session: { threadId: group.threadId },
        kind: "cardAnswer",
        deliveredAt: { not: null },
        payload: { path: ["effectId"], equals: state.approvals[2].effectId },
      },
    }),
  );
  const publicMessages = await messages();
  assert.equal(publicMessages.filter(sharedAsk).length, 1);
  assert.deepEqual(
    publicMessages
      .filter(
        (m) =>
          m.seq > state.setupSeq && m.role === "user" && m.blocks.some((b) => b.kind === "text"),
      )
      .map((m) => m.seq),
    [state.answerSeq],
  );
  const replyEffects = new Set(
    publicMessages.flatMap((m) =>
      m.blocks.filter((b) => b.kind === "ask" && b.mailReply).map((b) => b.approvalEffectId),
    ),
  );
  assert.deepEqual(replyEffects, new Set(state.approvals.map((card) => card.effectId)));
  assert.deepEqual(
    outgoing().map((m) => m.id),
    state.providerReceiptIds,
  );
  assert.equal(provider.outbox().length, 16);
  const calls = localModel.calls.filter((c) => c.name.endsWith("__mail__reply_to_email"));
  assert.equal(calls.length, 4, "Three drafts and one replay of the already delivered original");
  const originalOrder = [originals[0], originals[1], originals[0], originals[2]];
  state.protocolCalls = [];
  for (const [i, call] of calls.entries()) {
    const dispatched = await app.prisma.event.findFirstOrThrow({
      where: {
        threadId: group.threadId,
        type: "agent.tool.called",
        payload: { path: ["executionId"], equals: call.toolUseId },
      },
      select: { payload: true },
      orderBy: { seq: "asc" },
    });
    assert.ok(dispatched.payload.argsSummary.includes(originalOrder[i].id));
    if (i === 2)
      assert.ok(Date.parse(dispatched.payload.startedAt) >= Date.parse(state.restartedAt));
    state.protocolCalls.push({
      ...call,
      originalId: originalOrder[i].id,
      dispatchedAt: dispatched.payload.startedAt,
    });
  }
  const roleInbox = (thread) =>
    rpc("recruiting/globalInbox", { spaceId, roleId, ...(thread ? { thread } : {}) });
  const page = await wait("ten role inbox threads", async () => {
    const list = await roleInbox();
    return list.items.length === first.length && list;
  });
  const roleView = await rpc("recruiting/correspondence", { groupId: group.id, view: "inbox" });
  state.roleView = {
    status: roleView.status,
    connections: roleView.connections,
    ids: roleView.emails.map((m) => m.providerMessageId),
    partial: roleView.partial,
  };
  assert.deepEqual(
    new Set(state.roleView.ids),
    new Set(provider.outbox().map((m) => m.id)),
    "Role mailbox covers each provider ID",
  );
  const providerById = new Map(provider.outbox().map((m) => [m.id, m]));
  state.inboxThreads = [];
  for (const item of page.items) {
    assert.equal(item.roleId, roleId);
    const thread = provider.outbox().filter((m) => m.thread_id === item.email.providerThreadId);
    const items = await wait(`indexed original messages for ${item.key}`, async () => {
      const detail = await roleInbox({ roleId, key: item.key });
      return detail.items.length === thread.length && detail.items;
    });
    for (const entry of items) {
      const mail = providerById.get(entry.email.providerMessageId);
      assert.ok(mail);
      assert.equal(entry.email.providerThreadId, mail.thread_id);
      const full = await roleInbox({
        roleId,
        key: item.key,
        emailId: entry.email.providerMessageId,
      });
      assert.equal(full.items.length, 1);
      assert.equal(full.items[0].email.body, mail.body.text);
      providerById.delete(mail.id);
    }
    state.inboxThreads.push({
      key: item.key,
      providerIds: items.map((m) => m.email.providerMessageId),
    });
  }
  assert.equal(
    providerById.size,
    0,
    "All sixteen provider messages are readable in the role inbox",
  );
  assert.deepEqual(
    outgoing().map((m) => m.id),
    state.providerReceiptIds,
  );
  const otherChat = await rpc("threads/messages", {
    groupId: other.group.id,
    includePeerRuns: true,
  });
  const otherInbox = await rpc("recruiting/globalInbox", { spaceId, roleId: other.roleId });
  assert.deepEqual(otherInbox.items, []);
  for (const phrase of [policy, privateTerms, ...originals.map((m) => m.id)])
    assert.ok(!JSON.stringify(otherChat.messages).includes(phrase));
  const otherInputs = await app.prisma.sessionInput.count({
    where: {
      session: { threadId: other.group.threadId },
      OR: originals.map((m) => ({
        payload: { path: ["checkinReplyIds"], array_contains: [m.id] },
      })),
    },
  });
  assert.equal(otherInputs, 0);
  assert.deepEqual(await decisions(), state.materialDecisions);
  state.otherRole = {
    roleId: other.roleId,
    groupId: other.group.id,
    inboxItems: otherInbox.items.length,
    chatMessageIds: otherChat.messages.map((m) => m.id),
    candidateWakeInputs: otherInputs,
  };
  evidence.passed = true;
}

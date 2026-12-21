import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { journeyModelResponse, structuredReply } from "../../packages/testkit/src/journey-model.ts";
import { newHiringBriefProbe } from "./fixtures/new-hiring-brief.mjs";
import { createPersonalSkillProbe } from "./fixtures/personal-skill-scope.mjs";
import { createRecruitingInstructionProbe } from "./fixtures/recruiting-instruction-delivery.mjs";

// From a repo root, run node --import tsx infra/acceptance/product-role-return.mjs <scenario>.
// Each scenario needs a separate migrated, empty, loopback product_role_* database.
// The Messages server deliberately omits the first return. Both agents, hooks, tools, worker and SQL use the product implementation.
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
assert.match(url.pathname, /^\/product_role_[a-zA-Z0-9_]+$/);
function loopbackOnly(net) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host =
      typeof options === "object"
        ? options?.host
        : typeof args[1] === "string"
          ? args[1]
          : undefined;
    if (host && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host))
      throw Error("Acceptance blocks external sockets");
    return connect.apply(this, args);
  };
}
loopbackOnly(net);
process.env.NODE_ENV = "test";
process.env.ANTHROPIC_API_KEY = "test-model-only";
const { createApp } = await import("../../apps/api/src/app.ts");
const { makeDeploymentOwner } = await import("../../packages/testkit/src/deployment-owner.ts");
const { ComposioEmulator } = await import("../../packages/adapters/src/index.ts");

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = await mkdtemp(path.join(os.tmpdir(), "product-role-handoff-"));
const mode = process.argv[2] ?? "duplicate";
const browserEdge =
  mode === "personal-skills" && process.env.M6_BROWSER === "1"
    ? await (await import("./fixtures/mail-approval-browser.mjs")).openMailBrowserOrigin(
        dir,
        process.env.M6_WEB_DIR,
      )
    : undefined;
const origin = browserEdge?.origin ?? "http://127.0.0.1:5173";
const key = randomUUID();
const tag = randomUUID().slice(0, 8);
assert.ok(
  [
    "duplicate",
    "crash",
    "uncertain",
    "refuse",
    "edit",
    "withdraw",
    "stop",
    "receiver",
    "published",
    "adjacent",
    "steer",
    "multi",
    "multi-queued",
    "decision",
    "queued-stop",
    "double",
    "instructions",
    "personal-skills",
    "new-hiring-brief",
  ].includes(mode),
  "choose a supported scenario",
);
const instructionProbe =
  mode === "new-hiring-brief" ? newHiringBriefProbe()
    : mode === "personal-skills" ? createPersonalSkillProbe()
    : mode === "instructions" ? await createRecruitingInstructionProbe()
    : undefined;
const cardMode = ["edit", "withdraw", "stop"].includes(mode);
const wakeText = "Independent research update " + randomUUID();
const typedText = "按改过的那个吧";
let supervisorAnswersRequested = 0;
let crashPending = false,
  allowRetry = false,
  crashedPid;
let roleReturnSent = false;
let openQuestionId;
let replayedReturn = false;
const steering = ["steer", "multi", "multi-queued"].includes(mode);
const extraReads = mode.startsWith("multi") ? [
  { text: "还有哪几个岗来着", operation: "roles", answer: "No open roles." },
  { text: "哦还有今天等我回的呢", operation: "today", answer: "No outstanding decisions today." },
] : [];
let steeringTurnStarted = false;
const lookupReady = Promise.withResolvers();
const steerOpening = "I’ll check the outgoing interview emails.";
const steerText = "no just the later one";
const steerAnswer = "I found no sent email for 16:30.";
let queuedDecisions = 0;
const nextQuestion = "Which ten names were confirmed?";
const namesAnswer = "Ari, Bo, Cam, Dee, Eli, Fay, Gus, Hal, Ian, Joy.";
const decision = "Decision " + randomUUID();
const answer = "Parent received " + decision;
const directAnswer = "Only the role answers this direct question.";
const roleResult = decision + " confirmed.";
const simulatedModel = "claude-sonnet-5-5";
const textBlock = (text) => ({ type: "text", text });
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const b of req) chunks.push(b);
  const d = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  if (req.url.includes("count_tokens")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end('{"input_tokens":11}');
  }
  if (!req.url.startsWith("/v1/messages")) {
    res.writeHead(404);
    return res.end();
  }
  const replyBlock = (block) =>
    block?.type === "text" &&
    ((d.tools ?? []).some((tool) => tool.name === "StructuredOutput") ||
      d.output_format ||
      d.output_config?.format)
      ? structuredReply(block.text)
      : block;
  if (instructionProbe) {
    const response = journeyModelResponse(
      simulatedModel,
      d.stream,
      replyBlock(instructionProbe.modelBlock(d)),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    return res.end(await response.text());
  }
  const msgs = d.messages ?? [];
  const flat = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const calls = flat.filter((b) => b.type === "tool_use"),
    results = flat.filter((b) => b.type === "tool_result");
  let block;
  const isRole = !d.tools.some((t) => t.name === "mcp__recruiting__new_role");
  const returned = msgs.some(
    (m) => m.role === "user" && JSON.stringify(m.content).includes(roleResult),
  );
  if (!isRole && returned) supervisorAnswersRequested++;
  const call = (id, name, input) => ({ type: "tool_use", id, name, input });
  const made = results.find((r) => r.tool_use_id === "toolu_new");
  const newRole =
    made && Array.isArray(made.content) && made.content[0]?.text
      ? JSON.parse(made.content[0].text)
      : undefined;
  const to = isRole ? "kruit" : newRole?.address;
  const texts = msgs.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
  const returnFeedback = texts.some(
    (t) => t.includes("No SendMessage to kruit is recorded"),
  );
  const resuming = texts.some((t) => t.includes("Kruit's request to this role session has no returned result yet"));
  const direct =
    isRole &&
    msgs.some(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("Private direct role request"),
    );
  if (isRole && calls.some((c) => c.name === "SendMessage")) roleReturnSent = true;
  if (!["adjacent", "double"].includes(mode) && isRole && !returnFeedback && !direct)
    await until("independently completed original parent", () =>
      app.prisma.run.findFirst({ where: { trigger: "user", status: "completed" } }),
    );
  if (
    !allowRetry &&
    (((mode === "crash" || mode === "uncertain") && isRole && returnFeedback) ||
      (mode === "receiver" && !isRole && returned))
  ) {
    crashPending = true;
    await new Promise((resolve) => req.socket.once("close", resolve));
    return;
  }
  if (mode === "queued-stop") {
    if (!flat.some((b) => b.type === "text" && b.text === nextQuestion)) {
      steeringTurnStarted = true;
      await new Promise((resolve) => res.once("close", resolve));
      return;
    }
    queuedDecisions++;
    block = textBlock(namesAnswer);
  } else if (mode === "decision") {
    if (texts.some((t) => t.includes(typedText))) {
      assert.ok(openQuestionId && JSON.stringify(d).includes(openQuestionId));
      block = calls.some((c) => c.id === "toolu_resolve")
        ? textBlock("I used your corrected schedule.")
        : call("toolu_resolve", "mcp__recruiting__resolve_questions", { answered: [openQuestionId] });
    } else if (calls.some((c) => c.id === "toolu_decision")) {
      block = textBlock("I finished the independent review.");
    } else {
      block = call("toolu_decision", "mcp__recruiting__ask_user", {
        question: "Which interview schedule should I use?",
        options: [{ label: "Original" }, { label: "Corrected" }],
        keepWorking: true,
      });
    }
  } else if (steering) {
    if (!calls.some((c) => c.id === "toolu_steer")) {
      steeringTurnStarted = true;
      await lookupReady.promise;
      block = [
        textBlock(steerOpening),
        call("toolu_steer", "mcp__recruiting__read_send_receipts", { scope: "conversation" }),
      ];
    } else {
      assert.ok(results.some((r) => r.tool_use_id === "toolu_steer" && !r.is_error));
      assert.ok(
        texts.some((t) => t.includes(steerText)),
        "SDK consumed recruiter steer before drafting",
      );
      assert.ok(!d.tools.some((t) => t.name === "StructuredOutput"), "ordinary replies do not require a card");
      // The model sees only delivered requests. A follow-up may arrive in either order.
      const reads = extraReads.filter(({ text }) => texts.some((t) => t.includes(text)));
      const pending = [];
      for (const { operation } of reads) {
        const id = "toolu_" + operation;
        const receipt = results.find((r) => r.tool_use_id === id);
        if (!receipt) {
          pending.push(call(id, "mcp__recruiting__recruiting_candidates", { operation }));
          continue;
        }
        assert.ok(!receipt.is_error);
        const data = JSON.parse(receipt.content[0].text);
        assert.deepEqual(operation === "roles" ? data.roles : data.now, []);
      }
      const replies = [steerAnswer, ...reads.map((r) => r.answer)];
      const unseen = replies.filter((reply) => !flat.some((b) => b.type === "text" && b.text?.includes(reply)));
      block = pending.length ? pending : textBlock(unseen.join(" "));
    }
  } else if (mode === "double") {
    const cardId = isRole ? "toolu_role_card" : "toolu_kruit_card";
    if (!isRole && !made)
      block = call("toolu_new", "mcp__recruiting__new_role", { title: "Platform Product", client: null, peopleWanted: 10 });
    else if (!calls.some((c) => c.id === cardId))
      block = call(cardId, "mcp__recruiting__ask_user", {
        question: "Which schedule?",
        options: [{ label: "Keep" }, { label: "Withdraw" }],
      });
    else block = textBlock("Decision recorded for " + cardId);
  } else if (
    (mode === "adjacent" || cardMode) &&
    !isRole &&
    texts.some((t) => t.includes(nextQuestion))
  )
    block = calls.some((c) => c.id === "toolu_query_names")
      ? textBlock(namesAnswer)
      : call("toolu_query_names", "ListAgents", {});
  else if (mode === "adjacent" && !isRole && calls.some((c) => c.id === "toolu_fold_return")) {
    assert.ok(
      JSON.stringify(d).includes(roleResult),
      "the real SDK model input included the original role result",
    );
    block = textBlock(answer);
  } else if (
    mode === "adjacent" &&
    !isRole &&
    !returned &&
    (newRole?.assignmentDispatched || calls.some((c) => c.name === "SendMessage"))
  ) {
    await until("role returned during the active supervisor turn", () => roleReturnSent);
    block = call("toolu_fold_return", "ListAgents", {});
  } else if (cardMode) {
    if (texts.some((t) => t.includes(wakeText))) block = textBlock("Processed " + wakeText);
    else if (!calls.some((c) => c.id === "toolu_card"))
      block = call("toolu_card", "mcp__recruiting__ask_user", {
        question: "Which schedule do you want?",
        options: [{ label: "Use the original" }, { label: "Withdraw" }],
      });
    else block = textBlock("Decision recorded.");
  } else if (direct) block = textBlock(directAnswer);
  else if (isRole && (mode === "refuse" || (!returnFeedback && !resuming)))
    block = textBlock(decision);
  else if (!isRole && !made)
    block = call("toolu_new", "mcp__recruiting__new_role", { title: "Platform Product", client: null, peopleWanted: 10 });
  else if (!isRole && returned) block = textBlock(answer);
  else if (!isRole && newRole?.assignmentDispatched) block = textBlock("Delegated.");
  else if (isRole && !calls.some((c) => c.name === "mcp__recruiting__open_recruiting_chat"))
    block = call("toolu_warm_" + isRole, "mcp__recruiting__open_recruiting_chat", { address: to });
  else if (!calls.some((c) => c.name === "ListAgents"))
    block = call("toolu_list_" + isRole, "ListAgents", {});
  else if (!calls.some((c) => c.name === "ToolSearch"))
    block = call("toolu_discover_" + isRole, "ToolSearch", { query: "select:SendMessage" });
  else if (!calls.some((c) => c.name === "SendMessage"))
    block = call("toolu_send_" + isRole, "SendMessage", {
      to,
      message: isRole ? roleResult : "Report the saved decision.",
    });
  else if (isRole && mode === "duplicate" && !replayedReturn) {
    // A retry repeats the native id. A distinct call may legitimately carry identical text.
    replayedReturn = true;
    block = call("toolu_send_true", "SendMessage", { to, message: roleResult });
  } else block = textBlock(isRole ? "Decision sent." : "Delegated.");
  const response = journeyModelResponse(simulatedModel, d.stream, replyBlock(block));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

let worker, app;
let workerLog = "";
const workerEnv = {
  PATH: process.env.PATH,
  HOME: dir,
  TMPDIR: os.tmpdir(),
  NODE_ENV: "test",
  DATABASE_URL: url.href,
  REALTIME_DATABASE_URL: url.href,
  DATA_DIR: dir,
  ENCRYPTION_KEY: key,
  SANDBOX_PROVIDER: "fake",
  AGENT_RUNTIME: "claude",
  WAKEUP_DRIVER: "graphile",
  CLOUD_AGENT_PROVIDER: "emulator",
  // M6 keeps four role sessions and two Kruit sessions warm while the Pi session and routine jobs run.
  GRAPHILE_WORKER_CONCURRENCY: mode === "personal-skills" ? "8" : "3",
  LOG_LEVEL: "info",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port,
  ANTHROPIC_API_KEY: "test-model-only",
  RAKAZO_CLAUDE_RUNTIME_DIR: dir + "/sdk-run",
};
async function until(label, read) {
  for (let n = 0; n < 900; n++) {
    const value = await read();
    if (value) return value;
    if (worker?.exitCode != null) throw Error(`Worker exited ${worker.exitCode} during ${label}`);
    await delay(200);
  }
  throw Error(`Timed out waiting for ${label}`);
}

try {
  app = await createApp({
    databaseUrl: url.href,
    realtimeDatabaseUrl: url.href,
    authUrl: origin,
    webOrigin: origin,
    dataDir: dir,
    sandboxProvider: "fake",
    agentRuntime: "claude",
    wakeupDriver: "graphile",
    signupsEnabled: "true",
    composio: new ComposioEmulator(),
    encryptionKey: key,
  });
  const isolation = `import net from 'node:net';(${loopbackOnly.toString()})(net)`;
  const startWorker = async () => {
    workerLog = "";
    worker = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(isolation)}`,
        "--import",
        "tsx",
        "apps/worker/src/index.ts",
      ],
      { detached: true, cwd: root, env: workerEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const stream of [worker.stdout, worker.stderr])
      stream.on("data", (s) => {
        workerLog = (workerLog + String(s)).slice(-26000);
      });
    await until("Graphile worker readiness", () => workerLog.includes("worker ready"));
  };
  await startWorker();
  await browserEdge?.attach(app.app);
  const email = `role-handoff-${tag}@rakazo.test`;
  const signup = await app.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, name: "Recruiter fixture", password: "synthetic-password12" }),
  });
  assert.ok(signup.ok, `sign up ${signup.status}`);
  const cookie = signup.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.equal(await app.prisma.run.count(), 0, "Use a fresh database per scenario");
  const userId = await makeDeploymentOwner(app, email);
  async function rpc(name, input = {}) {
    const res = await app.app.request(`/rpc/${name}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ json: input }),
    });
    const body = await res.json();
    assert.ok(
      res.ok && !body.error,
      `${name} ${res.status} ${JSON.stringify(body.error ?? body.json?.message ?? "")}`,
    );
    return body.json;
  }
  await rpc("bootstrap");
  await rpc("onboarding/ensureRecruiting");
  const global = await app.prisma.chatGroup.findFirstOrThrow({
    where: { userId, id: { startsWith: "recruiting-global-" } },
    include: { thread: true },
  });
  if (mode === "published") {
    // Hold only the last SQL acknowledgement. The public reply commits normally, then
    // the test can kill the worker before it records that the native input is finished.
    await app.prisma.$executeRawUnsafe(`CREATE FUNCTION delay_native_ack() RETURNS trigger AS $f$ BEGIN
      IF NEW.payload ? 'nativePeer' AND NEW."deliveredAt" IS NOT NULL THEN PERFORM pg_sleep(4); RAISE EXCEPTION 'isolated worker stopped before acknowledgement'; END IF;
      RETURN NEW; END $f$ LANGUAGE plpgsql`);
    await app.prisma.$executeRawUnsafe(
      `CREATE TRIGGER delay_native_ack BEFORE UPDATE OF "deliveredAt" ON session_inputs FOR EACH ROW EXECUTE FUNCTION delay_native_ack()`,
    );
    // The same worker hosts the sender. Freeze its terminal receipt deletion at the
    // cut so a replacement must either see a still-running role or a fully settled one.
    await app.prisma.$executeRawUnsafe(`CREATE FUNCTION delay_role_settlement() RETURNS trigger AS $f$ BEGIN
      IF OLD.key = 'peerReturn' AND OLD.value ? 'receipt' THEN PERFORM pg_sleep(30); END IF;
      RETURN OLD; END $f$ LANGUAGE plpgsql`);
    await app.prisma.$executeRawUnsafe(
      `CREATE TRIGGER delay_role_settlement BEFORE DELETE ON session_values FOR EACH ROW EXECUTE FUNCTION delay_role_settlement()`,
    );
  }
  const threadId = global.thread.id;
  await instructionProbe?.prepare(rpc);
  if (mode !== "personal-skills" && mode !== "new-hiring-brief")
    await rpc("threads/send", {
      groupId: global.id,
      addressing: "coordinator",
      text:
        mode === "decision"
          ? "先帮我过一下，时间我还没定"
          : steering
          ? "interview was 3 then 4:30. did those go out?"
          : "Open a new Platform Product role, and have its lead confirm this exact request.",
    });
  if (instructionProbe) {
    await instructionProbe.verify({
      prisma: app.prisma,
      jobs: app.jobs,
      rpc,
      until,
      userId,
      mainGroupId: global.id,
      app,
      origin,
      browser: Boolean(browserEdge),
      async restartWorker(sessionId) {
        const exited = once(worker, "exit");
        worker.kill("SIGTERM");
        await exited;
        await until("stopped worker released the role lease", async () =>
          !(await app.prisma.conversationSession.findUniqueOrThrow({ where: { id: sessionId } }))
            .leaseOwner,
        );
        await startWorker();
      },
    });
  } else if (mode === "queued-stop") {
    await until("the original model request is in flight", () => steeringTurnStarted);
    await rpc("threads/send", {
      groupId: global.id,
      addressing: "coordinator",
      queueMode: "follow_up",
      text: nextQuestion,
    });
    await rpc("threads/stop", { groupId: global.id, scope: "turn" });
    const turns = await until("stopped turn and later human turn acknowledged", async () => {
      const inputs = await app.prisma.sessionInput.findMany({
        where: { session: { threadId }, trigger: "user", deliveredAt: { not: null } },
        orderBy: { seq: "asc" },
      });
      return inputs.length === 2 && inputs;
    });
    const [stopped, next] = await Promise.all(
      turns.map((input) => app.prisma.run.findUniqueOrThrow({ where: { id: input.operationId } })),
    );
    assert.equal(stopped.status, "cancelled");
    assert.equal(next.status, "completed");
    assert.notEqual(stopped.id, next.id);
    assert.equal(stopped.sourceMessageId, turns[0].messageId);
    assert.equal(next.sourceMessageId, turns[1].messageId);
    assert.equal(queuedDecisions, 1, "exactly one model request handles the queued action");
    const visible = await rpc("threads/get", { groupId: global.id });
    const answers = visible.messages.filter(
      (m) => m.role === "bot" && m.blocks.some((b) => b.text === namesAnswer),
    );
    assert.deepEqual(
      answers.map((m) => m.runId),
      [next.id],
    );
    console.log(
      "PASS QUEUED TURN AFTER STOP",
      JSON.stringify({ first: stopped.id, next: next.id }),
    );
  } else if (mode === "decision") {
    const chat = async () => (await rpc("threads/get", { groupId: global.id })).messages;
    const replied = (messages, text) =>
      messages.some((m) => m.role === "bot" && m.blocks.some((b) => b.text === text));
    const before = await until("independent reply with the question still open", async () => {
      const messages = await chat();
      return replied(messages, "I finished the independent review.") && messages;
    });
    const cards = (messages) => messages.flatMap((m) =>
      m.blocks.filter((b) => b.kind === "ask").map((b) => ({ id: m.id, ...b })));
    const [question] = cards(before);
    assert.equal(cards(before).length, 1);
    assert.equal(question.status, "pending");
    assert.ok(question.heldOpen);
    openQuestionId = question.id;
    await rpc("threads/send", { groupId: global.id, addressing: "coordinator", text: typedText });
    const after = await until("typed answer received", async () => {
      const messages = await chat();
      return replied(messages, "I used your corrected schedule.") && messages;
    });
    assert.equal(cards(after).length, 1);
    assert.equal(cards(after)[0].id, openQuestionId);
    assert.equal(cards(after)[0].status, "answered");
    assert.ok(cards(after)[0].answeredInChat);
    console.log("PASS OPTIONAL DECISION");
  } else if (steering) {
    await until("the first prompt is processing", () => steeringTurnStarted);
    const replyTexts = (rows) => rows.flatMap((m) => m.blocks.flatMap((b) => b.text ?? []));
    // Hold this isolated database's sent-mail read while the assistant opens and the user steers.
    const opening = await app.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE recruiting_outreach_people IN ACCESS EXCLUSIVE MODE`;
      lookupReady.resolve();
      await until("the opening is visible during the blocked sent-mail read", async () => {
        const waiting = await tx.$queryRaw`SELECT 1 FROM pg_locks
          WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND relation = 'recruiting_outreach_people'::regclass
            AND mode = 'AccessShareLock' AND NOT granted`;
        return waiting.length && tx.message.findFirst({
          where: { threadId, role: "bot", runId: { not: null } },
          select: { id: true },
        });
      });
      const chat = await rpc("threads/get", { groupId: global.id });
      const replies = chat.messages.filter((m) => m.role === "bot" && m.runId);
      assert.deepEqual(replyTexts(replies), [steerOpening]);
      await rpc("threads/send", { groupId: global.id, addressing: "coordinator", text: steerText });
      await Promise.all(extraReads.map(({ text }) => rpc("threads/send", {
        groupId: global.id, addressing: "coordinator", text,
        ...(mode === "multi-queued" ? { queueMode: "follow_up" } : {}),
      })));
      await until(
        "SDK enqueued all live prompts while the mail read is still blocked",
        async () =>
          (await app.prisma.sessionEntry.count({
            where: {
              AND: [
                { body: { path: ["operation"], equals: "enqueue" } },
                { body: { path: ["type"], equals: "queue-operation" } },
              ],
            },
          })) >= (mode === "multi" ? 4 : 2),
      );
      return replies[0];
    }, { timeout: 15_000 });
    const messages = await until("all recruiter inputs consumed", async () => {
      const rows = await app.prisma.sessionInput.findMany({
        where: { session: { threadId }, trigger: "user", deliveredAt: { not: null } },
        orderBy: { seq: "asc" },
      });
      return rows.length === 2 + extraReads.length && rows;
    });
    assert.equal(messages[0].operationId, messages[1].operationId);
    const turn = await app.prisma.run.findUniqueOrThrow({ where: { id: messages[0].operationId } });
    assert.equal(turn.sourceMessageId, messages[0].messageId);
    const visible = await rpc("threads/get", { groupId: global.id });
    assert.equal(opening.runId, turn.id);
    const replies = visible.messages.filter((m) => m.runId === turn.id && m.role === "bot");
    assert.equal(replies[0].id, opening.id);
    const all = visible.messages.filter((m) => m.role === "bot" && m.runId);
    assert.equal(new Set(messages.map((m) => m.operationId)).size, mode === "multi-queued" ? 3 : 1);
    const answerTexts = [steerAnswer];
    for (const { text, answer } of extraReads) {
      const input = messages.find((m) => m.payload.text === text);
      assert.ok(input);
      if (mode === "multi-queued") {
        const followUp = await app.prisma.run.findUniqueOrThrow({ where: { id: input.operationId } });
        assert.equal(followUp.status, "completed");
        assert.equal(followUp.sourceMessageId, input.messageId);
      } else answerTexts.push(answer);
      const matching = all.filter((m) => m.blocks.some((b) => b.text?.includes(answer)));
      assert.deepEqual(matching.map((m) => m.runId), [input.operationId]);
    }
    assert.deepEqual(replyTexts(replies), [steerOpening, answerTexts.join(" ")]);
    console.log(
      "PASS SAME-RUN STEER",
      JSON.stringify({ run: turn.id, inputs: messages.map((m) => m.id) }),
    );
  } else if (mode === "double") {
    const getCard = async (groupId, toolCallId) => {
      const chat = await rpc("threads/get", { groupId });
      return chat.messages
        .flatMap((m) =>
          m.blocks
            .filter((b) => b.kind === "ask" && b.toolCallId === toolCallId)
            .map((b) => ({
              messageId: m.id,
              runId: m.runId,
              status: b.status,
              answer: b.answer,
              toolCallId,
            })),
        )
        .at(-1);
    };
    const main = await until("first pending native card", async () => {
      const c = await getCard(global.id, "toolu_kruit_card");
      return c?.status === "pending" && c;
    });
    const role = await app.prisma.recruitingRole.findFirstOrThrow({
      where: { title: "Platform Product" },
      select: { sourceThread: { select: { groupId: true, id: true } } },
    });
    const roleGroup = role.sourceThread.groupId;
    // new_role forwards the original request. A second typed message would answer its card.
    const child = await until("second independent native card", async () => {
      const c = await getCard(roleGroup, "toolu_role_card");
      return c?.status === "pending" && c;
    });
    assert.notEqual(main.runId, child.runId);
    async function press(groupId, card, answer, choice) {
      await rpc("threads/answer", {
        groupId,
        runId: card.runId,
        messageId: card.messageId,
        answer,
      });
      const input = await until("native card decision consumed", () =>
        app.prisma.sessionInput.findFirst({
          where: {
            session: { thread: { groupId } },
            kind: "cardAnswer",
            deliveredAt: { not: null },
            payload: { path: ["toolCallId"], equals: card.toolCallId },
          },
        }),
      );
      assert.equal(input.payload.runId, card.runId);
      const closed = await getCard(groupId, card.toolCallId);
      assert.equal(closed.status, "answered");
      assert.equal(closed.answer, choice);
      return input.id;
    }
    const roleInput = await press(roleGroup, child, "Withdraw", "choice-2");
    assert.equal((await getCard(global.id, main.toolCallId)).status, "pending");
    const mainInput = await press(global.id, main, "Keep", "choice-1");
    assert.notEqual(roleInput, mainInput);
    console.log(
      "PASS TWO CARDS",
      JSON.stringify({
        roleInput,
        mainInput,
        roleTool: child.toolCallId,
        mainTool: main.toolCallId,
      }),
    );
  } else if (cardMode) {
    const { submitConversationWakeOnce, wakeSessions } = await import(
      "../../packages/domain/conversations/session-inputs.ts"
    );
    const lookup = async () =>
      (await rpc("threads/messages", { groupId: global.id, includePeerRuns: true })).messages
        .flatMap((m) =>
          m.blocks
            .filter((b) => b.kind === "ask" && b.toolCallId === "toolu_card")
            .map((b) => ({ runId: m.runId, messageId: m.id, block: b })),
        )
        .at(-1);
    const card = await until("shown card", async () => {
      const c = await lookup();
      return c?.block.status === "pending" && c;
    });
    const owner = await app.prisma.run.findUniqueOrThrow({
      where: { id: card.runId },
      select: { threadId: true, botId: true, userId: true, spaceId: true },
    });
    await until("native durable waiting call", () =>
      app.prisma.sessionValue.findFirst({ where: { session: owner, key: "deferred" } }),
    );
    const wake = () =>
      app.prisma.$transaction((tx) =>
        submitConversationWakeOnce(tx, owner, {
          kind: "followUp",
          trigger: "recruiting_research",
          payload: { text: wakeText, internal: true, wakeKey: wakeText },
        }),
      );
    const pending = await wake();
    assert.ok(pending);
    assert.equal(await wake(), null);
    await wakeSessions({ jobs: app.jobs }, [pending.sessionId]);
    // Wait for a replacement owner to take the independent wake before inspecting its card.
    await until("worker opened the parked native session", () =>
      app.prisma.conversationSession.findFirst({
        where: { id: pending.sessionId, leaseOwner: { not: null }, leaseFence: { gte: 2 } },
      }),
    );
    const kept = await lookup();
    assert.equal(kept.runId, card.runId);
    assert.equal(kept.block.status, "pending");
    assert.equal(
      (await app.prisma.sessionInput.findUniqueOrThrow({ where: { id: pending.inputId } }))
        .deliveredAt,
      null,
    );
    if (mode === "edit")
      await rpc("threads/send", { groupId: global.id, addressing: "coordinator", text: typedText });
    if (mode === "withdraw")
      await rpc("threads/answer", {
        groupId: global.id,
        runId: card.runId,
        messageId: card.messageId,
        answer: "Withdraw",
      });
    if (mode === "stop") await rpc("threads/stop", { groupId: global.id, runId: card.runId });
    const consumed = await until("notification processed once after recruiter decision", () =>
      app.prisma.sessionInput.findFirst({
        where: { id: pending.inputId, deliveredAt: { not: null } },
      }),
    );
    const records = await app.prisma.message.findMany({ where: { threadId, role: "bot" } });
    assert.equal(
      records.filter((m) => m.blocks.some((b) => b.text === "Processed " + wakeText)).length,
      1,
    );
    assert.notEqual(consumed.operationId, card.runId);
    const closed = await lookup();
    assert.notEqual(closed.block.status, "pending");
    const sql = await app.prisma.run.findUniqueOrThrow({ where: { id: card.runId } });
    if (mode === "stop") assert.equal(sql.status, "cancelled");
    else {
      assert.equal(closed.block.status, "answered");
      assert.equal(closed.block.answer, mode === "edit" ? typedText : "choice-2");
    }
    if (mode === "withdraw") {
      await rpc("threads/send", {
        groupId: global.id,
        addressing: "coordinator",
        text: nextQuestion,
      });
      const question = await until("new question after the clicked card", () =>
        app.prisma.sessionInput.findFirst({
          where: {
            session: { threadId },
            payload: { path: ["text"], equals: nextQuestion },
            deliveredAt: { not: null },
          },
        }),
      );
      const turn = await app.prisma.run.findUniqueOrThrow({ where: { id: question.operationId } });
      assert.equal(turn.trigger, "user");
      assert.equal(turn.sourceMessageId, question.messageId);
      assert.notEqual(turn.id, card.runId);
      const visible = await rpc("threads/get", { groupId: global.id });
      assert.equal(
        visible.messages.filter(
          (m) => m.runId === turn.id && m.blocks.some((b) => b.text === namesAnswer),
        ).length,
        1,
      );
      console.log(
        "PASS QUERY AFTER CLICK",
        JSON.stringify({ tool: card.block.toolCallId, questionRun: turn.id }),
      );
    }
    console.log(
      "PENDING CARD SURVIVED INDEPENDENT WAKE",
      JSON.stringify({
        mode,
        originalRun: card.runId,
        card: card.messageId,
        nativeTool: card.block.toolCallId,
        wakeRun: consumed.operationId,
        decision: closed.block.status,
        processed: 1,
      }),
    );
  } else {
    if (mode === "adjacent") {
      await until("original user turn ended", () =>
        app.prisma.run.findFirst({
          where: { threadId, trigger: "user", status: "completed" },
        }),
      );
      await rpc("threads/send", {
        groupId: global.id,
        addressing: "coordinator",
        text: nextQuestion,
      });
      const question = await until("new question completed", () =>
        app.prisma.sessionInput.findFirst({
          where: {
            session: { threadId },
            payload: { path: ["text"], equals: nextQuestion },
            deliveredAt: { not: null },
          },
        }),
      );
      const roleReturn = await app.prisma.sessionInput.findFirstOrThrow({
        where: {
          session: { threadId },
          payload: { path: ["nativePeer", "id"], string_starts_with: "" },
        },
      });
      const nativeQueue = await app.prisma.sessionEntry.findFirstOrThrow({
        where: {
          sessionId: roleReturn.sessionId,
          body: {
            path: ["attachment", "source_uuid"],
            equals: roleReturn.payload.nativePeer.prompt,
          },
        },
      });
      assert.equal(nativeQueue.body.attachment.type, "queued_command");
      assert.ok(
        roleReturn.deliveredAt,
        "the SDK consumed the merged role report and published its answer",
      );
      const own = await app.prisma.run.findFirstOrThrow({
        where: { id: question.operationId, threadId },
      });
      assert.equal(own.trigger, "user");
      assert.equal(own.sourceMessageId, question.messageId);
      const visible = await rpc("threads/get", { groupId: global.id });
      for (const [id, text] of [
        [own.id, namesAnswer],
        [roleReturn.operationId, answer],
      ])
        assert.equal(
          visible.messages.filter((m) => m.runId === id && m.blocks.some((b) => b.text === text))
            .length,
          1,
          "one visible answer on its own run",
        );
      assert.notEqual(roleReturn.operationId, own.id);
      console.log(
        "PASS ADJACENT",
        JSON.stringify({
          mergedCommand: nativeQueue.body.attachment.source_uuid,
          roleReportRun: roleReturn.operationId,
          questionRun: own.id,
        }),
      );
    }
    if (mode === "receiver" || mode === "published") {
      if (mode === "receiver") {
        await until("provider paused before Kruit answers", () => crashPending);
        // Exercise an acknowledged incoming native frame; no sender tool outcome or
        // product run is required to exist at the moment the entire worker is killed.
        await until("authenticated received journal entry", () =>
          app.prisma.sessionEntry.findFirst({
            where: {
              session: { threadId },
              type: "claude",
              OR: [
                { body: { path: ["origin", "body"], string_starts_with: roleResult + "\n\n" } },
                { body: { path: ["attachment", "origin", "body"], string_starts_with: roleResult + "\n\n" } },
              ],
            },
          }),
        );
      } else
        await until("actual public reply with outstanding acknowledgement", async () => {
          const received = await app.prisma.sessionInput.findFirst({
            where: {
              session: { threadId },
              trigger: "bot_message",
              deliveredAt: null,
              piEntryId: { not: null },
            },
          });
          return (
            received &&
            app.prisma.message.findFirst({
              where: { threadId, piEntryId: received.piEntryId, role: "bot" },
            })
          );
        });
      if (mode === "published")
        await until("role finishing its original native return", async () => {
          const rows = await app.prisma
            .$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event='PgSleep' AND query ILIKE '%DELETE%session_values%'`;
          return rows.length > 0;
        });
      const exited = once(worker, "exit");
      crashedPid = worker.pid;
      process.kill(-worker.pid, "SIGKILL");
      await exited;
      if (mode === "published") {
        await app.prisma.$executeRawUnsafe("DROP TRIGGER delay_role_settlement ON session_values");
        await app.prisma.$executeRawUnsafe("DROP TRIGGER delay_native_ack ON session_inputs");
      }
      allowRetry = true;
      await startWorker();
    }
    if (mode === "crash" || mode === "uncertain") {
      await until("paused role before reply", () => crashPending);
      const obligation = await app.prisma.sessionValue.findFirstOrThrow({
        where: { namespace: "claude-agent-sdk", key: "peerReturn" },
      });
      const prior = await app.prisma.run.findUniqueOrThrow({
        where: { id: obligation.value.runId },
      });
      assert.equal(prior.status, "running");
      assert.equal(prior.sourceMessageId, obligation.value.sourceMessageId);
      assert.equal(obligation.value.callId, undefined);
      const exited = once(worker, "exit");
      crashedPid = worker.pid;
      process.kill(-worker.pid, "SIGKILL");
      await exited;
      if (mode === "uncertain")
        await app.prisma.sessionValue.update({
          where: {
            sessionId_namespace_key: {
              sessionId: obligation.sessionId,
              namespace: obligation.namespace,
              key: obligation.key,
            },
          },
          data: { value: { ...obligation.value, callId: "toolu_unconfirmed" } },
        });
      allowRetry = true;
      await startWorker();
      console.error("WORKER REPLACEMENT", crashedPid, worker.pid);
      if (mode === "uncertain") {
        const finished = await until("uncertain terminal role", () =>
          app.prisma.run.findFirst({ where: { id: prior.id, status: "failed" } }),
        );
        assert.match(finished.error.message ?? JSON.stringify(finished.error), /unconfirmed/);
        assert.equal(
          await app.prisma.sessionEntry.count({
            where: {
              session: { threadId },
              OR: [
                { body: { path: ["attachment", "origin", "kind"], equals: "peer" } },
                { body: { path: ["origin", "kind"], equals: "peer" } },
              ],
            },
          }),
          0,
        );
        console.error("PASSED UNCERTAIN WITHOUT SECOND SEND", finished.id);
      }
    }
    if (mode === "refuse") {
      // A role answer remains visible there even if the model never sends it back to Kruit.
      const target = await until("role created", () =>
        app.prisma.recruitingRole.findFirst({
          where: { title: "Platform Product" },
          select: { sourceThread: { select: { groupId: true, id: true } } },
        }),
      );
      const roleRun = await until("forwarded role turn completed", () =>
        app.prisma.run.findFirst({
          where: { threadId: target.sourceThread.id, trigger: "user", status: "completed" },
        }),
      );
      const roleChat = await rpc("threads/get", { groupId: target.sourceThread.groupId });
      const parent = await rpc("threads/get", { groupId: global.id });
      assert.equal(roleChat.messages.filter((m) =>
        m.runId === roleRun.id && m.blocks.some((b) => b.text === decision)).length, 1);
      assert.equal(JSON.stringify(parent.messages).includes(decision), false);
      assert.equal(supervisorAnswersRequested, 0);
      assert.equal(
        await app.prisma.sessionEntry.count({
          where: {
            session: { threadId },
            OR: [
              { body: { path: ["origin", "kind"], equals: "peer" } },
              { body: { path: ["attachment", "origin", "kind"], equals: "peer" } },
            ],
          },
        }),
        0,
      );
      console.log("PASS ROLE ANSWER WITHOUT FABRICATED RECEIPT", roleRun.id);
    } else if (mode !== "uncertain") {
      await until("peer return", async () =>
        (await app.prisma.message.findMany({ where: { threadId, role: "bot" } })).some((m) =>
          m.blocks.some((b) => b.text === answer),
        ),
      );
      if (mode === "receiver" || mode === "published")
        await until("same native receipt settled", () =>
          app.prisma.sessionInput.findFirst({
            where: {
              session: { threadId },
              payload: { path: ["nativePeer", "id"], string_starts_with: "" },
              deliveredAt: { not: null },
            },
          }),
        );
      const link = await app.prisma.message.findMany({ where: { threadId, role: "bot" } });
      assert.ok(
        link.some((m) =>
          m.blocks.some((b) => b.kind === "role_link" && b.title === "Platform Product"),
        ),
      );
      await until("terminal role with cleared receipt and supervisor reply", async () => {
        const running = await app.prisma.run.count({ where: { status: "running" } });
        return !running && !(await app.prisma.sessionValue.count({ where: { key: "peerReturn" } }));
      });
      const journal = await app.prisma.sessionEntry.findMany({
        where: { type: "claude", customType: "" },
        select: { sessionId: true, body: true },
      });
      const peerOrigin = (r) => r.body.attachment?.origin ?? r.body.origin;
      const receiver = journal.filter((r) => peerOrigin(r)?.body?.split("\n\n", 1)[0] === roleResult);
      assert.equal(receiver.length, 1);
      const receipt = journal.filter(
        (r) => r.body.toolUseResult?.msg_id === peerOrigin(receiver[0]).msg_id,
      );
      if ((mode === "receiver" || mode === "published") && !receipt.length) {
        // The test kills both processes. The recipient's atomically recorded native
        // receipt can survive even if the sender did not finish flushing its mirror.
        const accepted = await app.prisma.sessionInput.findFirstOrThrow({
          where: {
            sessionId: receiver[0].sessionId,
            payload: { path: ["nativePeer", "id"], equals: peerOrigin(receiver[0]).msg_id },
          },
        });
        assert.ok(accepted.deliveredAt);
        assert.equal(accepted.payload.nativePeer.sourceCall, "toolu_send_true");
        assert.ok(accepted.payload.nativePeer.sourceSession);
        assert.ok(accepted.payload.nativePeer.sourceRun);
        assert.equal(accepted.payload.nativePeer.sender, peerOrigin(receiver[0]).name);
      } else {
        assert.equal(receipt.length, 1);
        assert.equal(receipt[0].body.toolUseResult.success, true);
        assert.notEqual(receipt[0].sessionId, receiver[0].sessionId);
      }
      assert.ok(peerOrigin(receiver[0]).verifiedLocal);
      assert.ok(peerOrigin(receiver[0]).verifiedPeerPid > 0);
      const target = await app.prisma.recruitingRole.findFirstOrThrow({
        where: { title: "Platform Product" },
        select: { sourceThread: { select: { groupId: true, id: true } } },
      });
      assert.equal(await app.prisma.run.count({ where: { status: "failed" } }), 0);
      assert.equal(link.filter((m) => m.blocks.some((b) => b.text === answer)).length, 1);
      if (mode === "published") assert.equal(supervisorAnswersRequested, 1);
      if (mode === "receiver") assert.equal(supervisorAnswersRequested, 2);
      if (mode === "duplicate")
        assert.ok(
          journal.some((r) =>
            JSON.stringify(r.body.message?.content ?? []).includes("receipt is already recorded"),
          ),
        );
      await rpc("threads/send", {
        groupId: target.sourceThread.groupId,
        addressing: "coordinator",
        text: "Private direct role request",
      });
      await until("direct role response only", async () =>
        (
          await app.prisma.message.findMany({
            where: { threadId: target.sourceThread.id, role: "bot" },
          })
        ).some((m) => m.blocks.some((b) => b.text === directAnswer)),
      );
      await until(
        "direct settled",
        async () => !(await app.prisma.run.count({ where: { status: "running" } })),
      );
      assert.equal(
        await app.prisma.sessionEntry.count({
          where: {
            sessionId: receiver[0].sessionId,
            OR: [
              { body: { path: ["attachment", "origin", "kind"], equals: "peer" } },
              { body: { path: ["origin", "kind"], equals: "peer" } },
            ],
          },
        }),
        1,
      );
      console.error(
        "PASS RETURN EVIDENCE",
        JSON.stringify({
          mode,
          firstWorker: crashedPid,
          currentWorker: worker.pid,
          nativeReceipt: peerOrigin(receiver[0]).msg_id,
          roleSession: receipt[0]?.sessionId,
          kruitSession: receiver[0].sessionId,
          verifiedSource: peerOrigin(receiver[0]).name,
          kruitReplies: 1,
          roleDirectReplies: 1,
          duplicateDeliveries: 0,
        }),
      );
    }
  }
} catch (e) {
  console.error(
    "Worker log",
    workerLog.split("\n").slice(-18).join("\n").replaceAll(url.href, "<database>"),
  );
  console.error(
    "runs",
    await app?.prisma.run.findMany({
      take: 4,
      orderBy: { createdAt: "desc" },
      select: { status: true, error: true },
    }),
  );
  throw e;
} finally {
  if (worker?.pid) {
    try {
      process.kill(-worker.pid, "SIGKILL");
    } catch {}
  }
  await app?.stop();
  await browserEdge?.close();
  server.close();
  await rm(dir, { recursive: true, force: true });
}

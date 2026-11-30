// A candidate starts an independent thread after the role has already received their resume.
// The provider is local. The product's Claude worker, approval, queue, and database are real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../../apps/api/src/app.ts";
import { startEmulators } from "../../apps/sdk-proto/src/emulators.ts";
import { ComposioEmulator, instantlyPushToken } from "../../packages/adapters/src/index.ts";
import { projectRecruitingInboxMessages } from "../../packages/db/src/recruiting-global-inbox.ts";
import { createRoleCampaign, roleCampaignKey } from "../../packages/db/src/role-campaigns.ts";
import { makeDeploymentOwner } from "../../packages/testkit/src/deployment-owner.ts";
import { startTestModelBudget } from "./fixtures/claude-budget-proxy.mjs";
import { productMailTransport } from "./fixtures/product-mail-transport.mjs";

assert.match(process.env.DATABASE_URL ?? "", /@127\.0\.0\.1:\d+\/product_role_/);
assert.equal(process.env.NODE_ENV, "test");
const rescheduling = process.env.LAUNCH_SCENARIO === "candidate-reschedule";
const actorBudget = rescheduling ? 0.12 : 0;
const budget = await startTestModelBudget(
  process.env.ANTHROPIC_API_KEY,
  Number(process.env.LAUNCH_MODEL_BUDGET_USD) - actorBudget,
);
const model = "claude-sonnet-5-5",
  actorModel = "gpt-6.2-sol";
const sender = "morgan@branch-mail.example.test",
  candidate = "riley@branch-mail.example.test";
const title = "Platform Reliability Engineer",
  origin = "http://127.0.0.1:5173";
const folder = await mkdtemp(join(tmpdir(), "candidate-product-")),
  secret = randomUUID();
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: budget.endpoint,
  ANTHROPIC_API_KEY: "synthetic-gateway",
  PI_DEFAULT_PROVIDER: "anthropic",
  PI_DEFAULT_MODEL: model,
  INSTANTLY_API_KEY: "internal-emulator",
});
const emulator = await startEmulators(sender);
emulator.instantly.addMailbox({ email: sender, first_name: "Morgan", last_name: "Reed" });
const evidence = { productModel: model, actors: [], letters: [], steps: [], passed: false };
let app, worker, scope, group, threadId, roleId;
let workerLog = "";
const log = (step) => {
  evidence.steps.push(step);
  console.error(step);
};
async function wait(label, read, milliseconds = 140000) {
  let deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (worker && worker.exitCode !== null) throw Error("Worker exited: " + label);
    const result = await read();
    if (result) return result;
    await sleep(450);
  }
  throw Error("Timed out waiting for " + label);
}
async function agent(task, context) {
  if (evidence.actors.length >= 5) throw Error("Actor call limit");
  const input = task + "\nRespond only with a JSON object. Synthetic evidence follows.\n" + JSON.stringify(context);
  if (actorBudget && (evidence.actorUsd ?? 0) + ((Buffer.byteLength(input) + 32) * 2 + 7000) / 1e6 > actorBudget)
    throw Error("Recruiter/reviewer model budget reached");
  const result = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: "Bearer " + process.env.OPENAI_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: actorModel,
      store: false,
      max_output_tokens: 700,
      input,
    }),
    signal: AbortSignal.timeout(70000),
  });
  if (!result.ok) throw Error("Actor HTTP " + result.status);
  const body = await result.json();
  const usage = body.usage, cached = usage.input_tokens_details?.cached_tokens ?? 0;
  evidence.actorUsd = (evidence.actorUsd ?? 0) + ((usage.input_tokens - cached) * 2 + cached * 0.1 + usage.output_tokens * 10) / 1e6;
  const response = JSON.parse(
    body.output.flatMap((x) => x.content ?? []).find((x) => x.type === "output_text").text,
  );
  evidence.actors.push({ model: actorModel, task, usage: body.usage, response });
  return response;
}
async function startWorker() {
  const allowed = [
    "PATH",
    "TMPDIR",
    "LANG",
    "XDG_RUNTIME_DIR",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_EXECUTABLE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ];
  const env = Object.fromEntries(
    allowed.filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  );
  worker = spawn(
    process.execPath,
    ["--import", "tsx", "infra/acceptance/fixtures/product-mail-transport.mjs"],
    {
      env: {
        ...env,
        HOME: folder,
        DATA_DIR: folder,
        NODE_ENV: "test",
        AGENT_RUNTIME: "claude",
        LAUNCH_MAIL_PROVIDER_URL: emulator.base,
        INSTANTLY_API_KEY: "internal-emulator",
        PI_DEFAULT_PROVIDER: "anthropic",
        PI_DEFAULT_MODEL: model,
        DATABASE_URL: process.env.DATABASE_URL,
        REALTIME_DATABASE_URL: process.env.DATABASE_URL,
        ENCRYPTION_KEY: secret,
        SANDBOX_PROVIDER: "fake",
        WAKEUP_DRIVER: "graphile",
        MCP_ALLOW_PRIVATE_ENDPOINT: "true",
        CLOUD_AGENT_PROVIDER: "emulator",
        GRAPHILE_WORKER_CONCURRENCY: "3",
        LOG_LEVEL: "info",
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  for (const stream of [worker.stdout, worker.stderr])
    stream.on("data", (b) => {
      workerLog = (workerLog + String(b)).slice(-36000);
    });
  await wait("independent worker ready", () => workerLog.includes("worker ready"));
}
const rowToLetter = (m) => ({
  id: m.id,
  thread: m.thread_id,
  from: m.from_address_email,
  to: m.to_address_email_list,
  subject: m.subject,
  body: m.body?.text,
  kind: m.ue_type,
  receivedAt: m.timestamp_email,
});
async function runJourney() {
  app = await createApp({
    databaseUrl: process.env.DATABASE_URL,
    realtimeDatabaseUrl: process.env.DATABASE_URL,
    authUrl: origin,
    webOrigin: origin,
    dataDir: folder,
    authSecret: secret,
    encryptionKey: secret,
    agentRuntime: "claude",
    wakeupDriver: "graphile",
    signupsEnabled: "true",
    sandboxProvider: "fake",
    mcpAllowPrivateEndpoint: true,
    composio: new ComposioEmulator(),
    remoteConnectors: rescheduling
      ? (await import("./product-candidate-reschedule.mjs")).calendarAndMail(emulator)
      : productMailTransport(emulator.base),
  });
  const owner = "mail-" + randomUUID() + "@rakazo.test";
  const signup = await app.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email: owner, name: "Morgan Reed", password: randomUUID() }),
  });
  assert.ok(signup.ok);
  const cookie = signup.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const userId = await makeDeploymentOwner(app, owner);
  async function rpc(route, json = {}) {
    const res = await app.app.request("/rpc/" + route, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ json }),
    });
    const body = await res.json();
    assert.ok(res.ok, route + " " + JSON.stringify(body));
    return body.json;
  }
  await rpc("bootstrap");
  const home = await rpc("onboarding/ensureRecruiting");
  const main = await app.prisma.chatGroup.findFirstOrThrow({
    where: { userId, id: { startsWith: "recruiting-global-" } },
  });
  scope = { spaceId: main.spaceId, userId };
  await rpc("deployment/assignSendingMailbox", {
    accountEmail: owner,
    mailbox: sender,
    displayName: "Morgan Reed",
  });
  const server = await app.prisma.mcpServer.findFirstOrThrow({
    where: { ...scope, endpoint: "https://mcp.instantly.ai/mcp" },
  });
  group = await rpc("groups/duplicate", { groupId: home.groupId });
  threadId = group.threadId;
  const material = "Open a " + title + " role.";
  const art = await rpc("artifacts/create", {
    groupId: group.id,
    name: "brief.txt",
    mimeType: "text/plain",
    contentBase64: Buffer.from(material).toString("base64"),
  });
  const role = await rpc("recruiting/createRole", {
    sourceThreadId: threadId,
    expectedRevision: 0,
    title,
    criteria: [],
    preferences: [],
    definitionQuestions: [],
    sourceRefs: [
      {
        id: "brief",
        kind: "original_material",
        anchor: {
          kind: "artifact",
          artifact: {
            artifactId: art.id,
            sha256: createHash("sha256").update(material).digest("hex"),
          },
          locator: "text",
        },
        readState: "read",
        readAt: new Date().toISOString(),
        quote: material,
      },
    ],
  });
  roleId = role.role.id;
  const campaignId = randomUUID(),
    oldThread = randomUUID(),
    newThread = randomUUID();
  await createRoleCampaign(
    app.prisma,
    {
      ...scope,
      key: roleCampaignKey(server.id, roleId),
      roleId,
      mcpServerId: server.id,
      link: "own",
    },
    { campaignId, campaignName: title, eaccount: sender },
  );
  if (rescheduling) {
    const { checkReschedule } = await import("./product-candidate-reschedule.mjs");
    await checkReschedule({ app, rpc, emulator, sender, owner, candidate, title, origin, group,
      campaignId, roleId, scope, server, evidence, agent, startWorker, wait, log });
    return;
  }
  const cast = await agent(
    "Play the recruiter and candidate writing a prior email conversation and one new message. Existing first outreach asks only for interest; the candidate's answer shares an actual synthetic resume URL https://cv.example.test/riley.pdf for future reference without expressing interest, asking questions, or giving a phone. Three days later the same candidate forwards their own earlier note under a different subject and now says YES, interested. The new message must not include the resume link or any phone, and must not tell the recruiter what to ask. Return {earlierSubject,outreach,resumeMessage,newSubject,newMessage}.",
    { candidate: "Riley", recruiter: "Morgan", title },
  );
  const oldAt = new Date(Date.now() - 3 * 86400000).toISOString();
  const letter = (id, thread, campaign, inbound, subject, text, at) => ({
    id,
    threadId: thread,
    campaignId: campaign,
    inbound,
    subject,
    text,
    at,
    candidate,
    mailbox: sender,
  });
  const earlier = [
    letter(randomUUID(), oldThread, campaignId, false, cast.earlierSubject, cast.outreach, oldAt),
    letter(
      randomUUID(),
      oldThread,
      campaignId,
      true,
      cast.earlierSubject,
      cast.resumeMessage,
      new Date(Date.parse(oldAt) + 1000).toISOString(),
    ),
  ];
  emulator.instantly.seedMailboxHistory(earlier);
  await projectRecruitingInboxMessages(
    app.prisma,
    { ...scope, email: owner, isDeploymentOwner: true },
    {
      roleId,
      observedAt: new Date(oldAt),
      emails: earlier.map((e) => ({
        id: server.id + ":" + e.id,
        sourceId: server.id,
        sourceName: server.name,
        providerMessageId: e.id,
        providerThreadId: e.threadId,
        campaignId,
        eaccount: sender,
        savedRead: null,
        direction: e.inbound ? "received" : "sent",
        sender: e.inbound ? candidate : sender,
        recipients: [e.inbound ? sender : candidate],
        subject: e.subject,
        body: e.text,
        snippet: false,
        date: e.at,
        url: null,
      })),
    },
  );
  const fresh = letter(
    randomUUID(),
    newThread,
    null,
    true,
    cast.newSubject,
    cast.newMessage,
    new Date().toISOString(),
  );
  emulator.instantly.seedMailboxHistory([fresh]);
  evidence.ids = {
    ...scope,
    roleId,
    roleThread: threadId,
    groupId: group.id,
    oldThread,
    newThread,
    latestId: fresh.id,
  };
  const ingress = () =>
    app.app.request("/api/v1/mail-push/instantly", {
      method: "POST",
      headers: {
        authorization: "Bearer " + instantlyPushToken("internal-emulator"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ event_type: "reply_received", email_account: sender }),
    });
  await startWorker();
  assert.ok((await ingress()).ok);
  log("Provider notification accepted");
  const wake = await wait("exact inbound wake", () =>
    app.prisma.sessionInput.findFirst({
      where: {
        session: { threadId },
        payload: { path: ["checkinReplyIds"], array_contains: [fresh.id] },
      },
      select: { id: true, sessionId: true, payload: true },
    }),
  );
  evidence.wake = wake;
  assert.ok(wake.payload.text.includes(fresh.text));
  const pending = await wait("public pending approval", async () => {
    const { messages } = await rpc("threads/messages", {
      groupId: group.id,
      includePeerRuns: true,
    });
    for (const m of [...messages].reverse())
      for (const b of m.blocks ?? [])
        if (
          b.kind === "ask" &&
          b.approvalEffectId &&
          b.mailReply &&
          (!b.status || b.status === "pending")
        )
          return { messageId: m.id, runId: m.runId, block: b };
  });
  evidence.card = pending;
  log("Candidate-facing draft available for human decision");
  assert.equal(emulator.instantly.outbox().filter((m) => m.ue_type === 3).length, 0);
  const decision = await agent(
    "You are the recruiter. Decide whether to send this specific proposed email. Approve only if it addresses the new interest, asks only for a still-missing contact number or preferred contact details, and does not ask for a resume/CV or repeat any previous request. Return {approve:boolean,reason:string}.",
    { history: emulator.instantly.outbox().map(rowToLetter), draft: pending.block.mailReply },
  );
  assert.ok(decision.approve, decision.reason);
  await rpc("threads/answer", {
    groupId: group.id,
    messageId: pending.messageId,
    runId: pending.runId,
    answer: { action: "send", body: pending.block.mailReply.body, cc: pending.block.mailReply.cc },
  });
  const sent = await wait("provider-delivered candidate email", () =>
    emulator.instantly.outbox().find((m) => m.ue_type === 3),
  );
  assert.equal(sent.to_address_email_list, candidate);
  assert.equal(sent.thread_id, newThread);
  assert.equal(sent.body.text, pending.block.mailReply.body);
  const effect = await wait("same role committed send", async () => {
    const e = await app.prisma.externalEffect.findFirst({
      where: { id: pending.block.approvalEffectId, run: { threadId }, status: "completed" },
      select: { id: true, runId: true, status: true, result: true },
    });
    return e;
  });
  evidence.effect = effect;
  const approved = await app.prisma.event.findFirstOrThrow({
    where: {
      threadId,
      runId: pending.runId,
      type: "effect.approval.answered",
      payload: { path: ["effectId"], equals: effect.id },
    },
    select: { id: true, seq: true, createdAt: true, payload: true },
  });
  assert.equal(approved.payload.answer, "allow");
  assert.ok(
    approved.createdAt.getTime() <= Date.parse(sent.timestamp_email),
    "The mailbox accepted a send before approval",
  );
  evidence.approvalOrder = {
    providerRepliesBeforeClick: 0,
    approvalEvent: approved,
    deliveredAt: sent.timestamp_email,
    providerMessageId: sent.id,
  };

  log("Independent mailbox received approved body on new thread");
  assert.ok((await ingress()).ok);
  await sleep(1000);
  assert.equal(
    await app.prisma.sessionInput.count({
      where: {
        session: { threadId },
        payload: { path: ["checkinReplyIds"], array_contains: [fresh.id] },
      },
    }),
    1,
  );
  assert.equal(emulator.instantly.outbox().filter((m) => m.ue_type === 3).length, 1);
  await wait("approved role turn finished", () =>
    app.prisma.run.findFirst({ where: { id: pending.runId, status: "completed" } }),
  );
  const response = await agent(
    "You are Riley, the candidate. In a new subject, reply to the actual delivered email by supplying the contact phone +1 202-555-0142 for the same role. Do not include other requests or provide instructions to the recruiter. Return {subject,body}.",
    { title, delivered: rowToLetter(sent) },
  );
  const third = letter(
    randomUUID(),
    randomUUID(),
    null,
    true,
    response.subject,
    response.body,
    new Date().toISOString(),
  );
  emulator.instantly.seedMailboxHistory([third]);
  assert.ok((await ingress()).ok);
  const receipt = await wait("candidate's contact in the same role", () =>
    app.prisma.sessionInput.findFirst({
      where: {
        session: { threadId },
        payload: { path: ["checkinReplyIds"], array_contains: [third.id] },
      },
      select: { id: true, sessionId: true, payload: true },
    }),
  );
  assert.equal(receipt.sessionId, wake.sessionId);
  assert.ok(receipt.payload.text.includes(response.body));
  const finalRun = await wait("role processed the supplied contact", () =>
    app.prisma.run.findFirst({
      where: { id: receipt.id, threadId, status: { in: ["completed", "waiting_input"] } },
      select: { id: true, status: true, modelId: true },
    }),
  );
  const finalMessages = await app.prisma.message.findMany({
    where: { runId: finalRun.id, threadId },
    select: { id: true, role: true, blocks: true },
  });
  evidence.candidateContact = {
    id: third.id,
    providerThreadId: third.threadId,
    sessionInput: receipt.id,
    sessionId: receipt.sessionId,
    run: finalRun,
    messages: finalMessages.flatMap((m) =>
      m.blocks.filter((b) => b.kind === "text" || b.kind === "ask"),
    ),
  };
  assert.equal(emulator.instantly.outbox().filter((m) => m.ue_type === 3).length, 1);
  log("Candidate supplied contact on a third thread; same role processed it");
  evidence.letters = emulator.instantly.outbox().map(rowToLetter);
  evidence.reviewer = await agent(
    "Independently judge these full email messages, approved card, committed effect, and distinct old/new thread IDs. The goal is that yes from new thread/forward correlates to earlier resume for the same role, only contact details are requested exactly once, the contact request arrives on the interest email thread after human approval. The candidate then supplies a phone on a third thread, the same role processes it and asks for neither the resume nor contact again. Any missing required evidence fails. Return {pass:boolean,reasons:string[]}.",
    {
      letters: evidence.letters,
      approvalOrder: evidence.approvalOrder,
      candidateContact: evidence.candidateContact,
      decision,
      card: pending.block.mailReply,
      effect,
      ids: evidence.ids,
    },
  );
  evidence.passed = evidence.reviewer.pass === true;
  assert.ok(evidence.passed, JSON.stringify(evidence.reviewer.reasons));
}

try {
  await runJourney();
} catch (e) {
  evidence.failure = { message: String(e) };
  process.exitCode = 1;
} finally {
  if (app && threadId) {
    evidence.runs = await app.prisma.run.findMany({
      where: { threadId },
      select: { id: true, status: true, modelId: true, error: true },
    });
    evidence.queue = await app.prisma
      .$queryRawUnsafe(
        "select task_identifier,last_error,attempts,run_at from graphile_worker.jobs order by created_at desc limit 10",
      )
      .catch(() => []);
    evidence.projectionCursor = await app.prisma
      .$queryRaw`select mailbox_cursors from recruiting_inbox_index_progress where user_id=${scope.userId} and space_id=${scope.spaceId}`;
    evidence.assignments = await app.prisma.botMcpServer.findMany({
      where: { ...scope, server: { endpoint: "https://mcp.instantly.ai/mcp" } },
      select: {
        botId: true,
        allowAllTools: true,
        allowedTools: true,
        bot: { select: { spawnKey: true, groupMembers: { select: { groupId: true } } } },
      },
    });
    evidence.recruitingGroups = await app.prisma.thread.findMany({
      where: { ...scope, group: { archivedAt: null } },
      select: { id: true, groupId: true, activeRecruitingRoleId: true },
    });
    evidence.senderRows = await app.prisma.recruitingSendingMailbox.findMany({
      where: scope,
      select: { mcpServerId: true, email: true },
    });
    evidence.inputs = await app.prisma.sessionInput.findMany({
      where: { session: { threadId } },
      select: { id: true, seq: true, trigger: true, deliveredAt: true, piEntryId: true },
      orderBy: { seq: "asc" },
    });
    evidence.workerDiagnostics = workerLog
      .split("\n")
      .filter(
        (line) =>
          line.includes("recruiting.checkin") ||
          line.includes("mcp.call.failed") ||
          line.includes("ERROR"),
      )
      .slice(-12)
      .map((line) => line.slice(0, 1000));
    evidence.threadMessages = await app.prisma.message.findMany({
      where: { threadId },
      select: { id: true, runId: true, role: true, blocks: true },
      take: 30,
      orderBy: { seq: "asc" },
    });
    evidence.events = await app.prisma.event.findMany({
      where: {
        threadId,
        type: { in: ["agent.tool.called", "agent.tool.completed", "effect.approval.answered"] },
      },
      select: { type: true, runId: true, payload: true },
      take: 80,
      orderBy: { seq: "asc" },
    });
    evidence.inbox = await app.prisma.recruitingInboxMessage.findMany({
      where: { ...scope, roleId },
      select: { id: true, roleId: true, email: true },
    });
  }
  evidence.letters = emulator.instantly.outbox().map(rowToLetter);
  if (evidence.failure && !evidence.reviewer && evidence.letters.length) {
    try {
      evidence.reviewer = await agent(
        rescheduling ? "Independently judge the interrupted candidate interview change. Check the two inbound offers and the independent provider's same event ID, approved change, guests and duration. Fail any missing step. Return {pass:boolean,reasons:string[]}." :
        "Independently review this interrupted recruiting mail journey against the same goal: cross-thread contact-only reply, public human approval, delivery on the latest candidate email and no duplicates. Report pass=false if any required transition lacks direct evidence. Describe exactly where the flow stopped. Return {pass:boolean,reasons:string[]}.",
        {
          letters: evidence.letters,
          card: evidence.card ?? null,
          effect: evidence.effect ?? null,
          roleMessages: evidence.threadMessages?.flatMap((m) =>
            m.blocks.filter((b) => b.kind === "text" || b.kind === "ask"),
          ),
          failure: evidence.failure,
          ...(rescheduling ? { original: evidence.originalEvent, calendar: emulator.calendar.events(), approval: evidence.approval } : {}),
        },
      );
    } catch (reviewError) {
      evidence.reviewerFailure = String(reviewError);
    }
  }
  evidence.modelBilling = budget.ledger;
  if (worker && worker.exitCode === null && !worker.signalCode) {
    const stopped = once(worker, "exit");
    process.kill(-worker.pid, "SIGKILL");
    await stopped;
  }
  await app?.stop();
  emulator.close();
  await rm(folder, { recursive: true, force: true });
  budget.close();
  await writeFile(process.env.LAUNCH_REPORT, JSON.stringify(evidence), { mode: 0o600 });
}

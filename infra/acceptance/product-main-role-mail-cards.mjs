// Code drives the registered SDK tools. The recruiter uses the product's original cards in Chromium.
// Run with a fresh local m1_original_cards_* database, current web build and an output directory as the first argument.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import "./fixtures/handoff-loopback-only.mjs";
import { createApp } from "../../apps/api/src/app.ts";
import { createSendConfirmation } from "../../packages/adapters/src/agent-session/tools/confirmation.ts";
import { connectorDefinitions } from "../../packages/adapters/src/agent-session/tools/connector/catalog.ts";
import { coordinationTools } from "../../packages/adapters/src/agent-session/tools/coordination/index.ts";
import {
  createEffectLedger,
  effectKey,
} from "../../packages/adapters/src/agent-session/tools/effects.ts";
import { buildToolSet } from "../../packages/adapters/src/agent-session/tools/factory.ts";
import {
  ComposioEmulator,
  createArtifactStore,
  McpConnector,
} from "../../packages/adapters/src/index.ts";
import { renderRoleDocumentPdf } from "../../packages/adapters/src/recruiting/roles/role-document-pdf.ts";
import { GMAIL_MCP_ENDPOINT } from "../../packages/core/src/index.ts";
import { createThreadEvents } from "../../packages/db/src/events.ts";
import { createThreadMessage } from "../../packages/db/src/messages.ts";
import { makeDeploymentOwner } from "../../packages/testkit/src/deployment-owner.ts";
import { openMailBrowserOrigin } from "./fixtures/mail-approval-browser.mjs";

const { chromium, expect } = createRequire(
  new URL("../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");
const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, "127.0.0.1");
assert.equal(db.port, "54887");
assert.match(db.pathname, /^\/m1_original_cards_\d+$/);
assert.equal(process.env.NODE_ENV, "test");
// The regular recruiter message admission requires a configured model. This test supplies
// its tool choices directly, so any unexpected model request must stay on loopback and fail.
process.env.ANTHROPIC_API_KEY = "offline-controlled";
process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
const dir = process.argv[2];
assert.ok(dir, "Pass the output directory for this run.");
await mkdir(dir, { recursive: true });
const evidence = {
  scenario: "two original role cards in Kruit",
  driver: "controlled SDK tool arguments; ordinary recruiter in Chromium",
  passed: false,
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const reviseFromMain = process.argv.includes("--revise-from-main");
const revisedBody = "Would you be available for a short conversation about the attached role brief on Tuesday?";
const loseGmailReceipt = process.argv.includes("--lose-gmail-receipt");
const paidSource = process.env.REPLAY_ROLE_REQUESTS
  ? JSON.parse(await readFile(process.env.REPLAY_ROLE_REQUESTS, "utf8"))
  : null;
const stopAndReopen = process.argv.includes("--stop-and-reopen");
const edge = await openMailBrowserOrigin(dir, process.env.LAUNCH_WEB_DIR);
const tokens = new Map();
const inboxes = new Map();
const provider = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (url.pathname.startsWith("/fixture/inbox/") && req.method === "GET") {
    return res.end(
      JSON.stringify(
        inboxes.get(decodeURIComponent(url.pathname.slice("/fixture/inbox/".length))) ?? [],
      ),
    );
  }
  const mailbox = tokens.get(req.headers.authorization);
  if (!mailbox) {
    res.writeHead(403);
    return res.end("{}");
  }
  if (url.pathname.endsWith("/profile")) return res.end(JSON.stringify({ emailAddress: mailbox }));
  const sent = [...inboxes.values()].flat().filter(m => m.from === mailbox);
  const marker = m => Buffer.from(m.raw, "base64url").toString().match(/^Message-ID: ([^\r\n]+)/im)?.[1];
  if (url.pathname.endsWith("/messages") && req.method === "GET") {
    assert.equal(url.searchParams.get("labelIds"), "SENT");
    const matches = sent.filter(m => url.searchParams.get("q") === "rfc822msgid:" + marker(m));
    return res.end(JSON.stringify({ messages: matches.map(({id, threadId}) => ({id, threadId})) }));
  }
  if (req.method === "GET" && url.pathname.includes("/messages/")) {
    const m = sent.find(m => m.id === url.pathname.split("/").pop());
    if (!m) { res.writeHead(404); return res.end("{}"); }
    return res.end(JSON.stringify({id:m.id,threadId:m.threadId,labelIds:["SENT"],internalDate:String(Date.now()),
      payload:{headers:[{name:"Message-ID",value:marker(m)}]} }));
  }
  if (!url.pathname.endsWith("/messages/send") || req.method !== "POST") {
    res.writeHead(404);
    return res.end("{}");
  }
  const chunks = [];
  for await (const b of req) chunks.push(b);
  const { raw } = JSON.parse(Buffer.concat(chunks));
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  const to = mime.match(/^To: ([^\r\n]+)$/im)?.[1]?.trim();
  if (!to || !/@(?:branch-mail\.)?example\.test$/i.test(to)) {
    res.writeHead(422);
    return res.end("{}");
  }
  const id = randomUUID(),
    threadId = randomUUID();
  inboxes.set(to, [...(inboxes.get(to) ?? []), { id, threadId, from: mailbox, to, raw }]);
  if (loseGmailReceipt) return res.destroy();
  res.end(JSON.stringify({ id, threadId }));
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const mailboxBase = `http://127.0.0.1:${provider.address().port}`;
const delivered = async (email) =>
  (await fetch(`${mailboxBase}/fixture/inbox/${encodeURIComponent(email)}`)).json();
let app, browser, page;
try {
  const secret = randomUUID(),
    origin = edge.origin;
  app = await createApp({
    databaseUrl: db.href,
    realtimeDatabaseUrl: db.href,
    authUrl: origin,
    webOrigin: origin,
    dataDir: dir,
    authSecret: secret,
    encryptionKey: secret,
    agentRuntime: "pi",
    wakeupDriver: "graphile",
    signupsEnabled: "true",
    sandboxProvider: "fake",
    composio: new ComposioEmulator(),
  });
  await edge.attach(app.app);
  async function signup(email, password = randomUUID()) {
    const result = await app.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email, name: "Synthetic Recruiter", password }),
    });
    assert.ok(result.ok, await result.text());
    return result.headers
      .getSetCookie()
      .map((row) => row.split(";")[0])
      .join("; ");
  }
  const admin = `${randomUUID()}@example.test`;
  await signup(admin);
  await makeDeploymentOwner(app, admin);
  const recruiter = `${randomUUID()}@example.test`;
  const password = randomUUID();
  const cookie = await signup(recruiter, password);
  async function rpc(route, json = {}) {
    const result = await app.app.request(`/rpc/${route}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ json }),
    });
    const body = await result.json();
    assert.ok(result.ok, `${route} ${JSON.stringify(body)}`);
    return body.json;
  }
  const me = await rpc("me");
  assert.equal(me.isDeploymentOwner, false);
  const actor = { spaceId: me.spaceId, userId: me.userId },
    p = app.prisma;
  const home = await rpc("onboarding/ensureRecruiting");
  const global = await p.chatGroup.findFirstOrThrow({
    where: { userId: me.userId, id: { startsWith: "recruiting-global-" } },
    include: { thread: true, members: true },
  });
  const events = createThreadEvents(p, undefined, { jobs: app.jobs });
  const artifacts = createArtifactStore(dir),
    effects = createEffectLedger(p);
  const services = { effects, confirmation: createSendConfirmation({ prisma: p, effects }) };
  const connector = new McpConnector(
    p,
    {},
    {
      artifacts,
      network: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (input, init) => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          assert.ok(url.pathname.startsWith("/gmail/"), url.pathname);
          const headers = new Headers(init?.headers);
          headers.delete("host");
          return fetch(mailboxBase + url.pathname + url.search, { ...init, headers });
        },
      },
    },
    { providerFor: async (server) => ({ tokens: async () => ({ access_token: server.id }) }) },
  );
  function invoke(definition, input, scope, operationId, invocationId = randomUUID()) {
    const tool = buildToolSet([definition], { services }).tools[0];
    return tool.execute(
      `call-${invocationId}`,
      tool.prepareArguments?.(input) ?? input,
      () => {},
      scope,
      {
        invocationId,
        operationId,
        turnId: "controlled-turn",
        getMemo: async () => undefined,
        setMemo: async () => {},
      },
      { abortSignal: new AbortController().signal },
    );
  }
  const replaceDrafts = new Map();
  async function prepare(title, short, recipient) {
    const group = await rpc("groups/duplicate", { groupId: home.groupId });
    const source = await createThreadMessage(p, {
      threadId: group.threadId,
      role: "user",
      blocks: [{ kind: "text", text: `Open the ${title} role.` }],
    });
    const { role } = await rpc("recruiting/createRole", {
      sourceThreadId: group.threadId,
      expectedRevision: 0,
      title,
      criteria: [],
      preferences: [],
      definitionQuestions: [],
      sourceRefs: [
        {
          id: "definition",
          kind: "original_material",
          anchor: { kind: "message", messageId: source.id, locator: "text:0" },
          readState: "read",
          readAt: new Date().toISOString(),
          quote: `Open the ${title} role.`,
        },
      ],
    });
    const sender =
      stopAndReopen && short === "platform"
        ? await p.chatGroupMember.findFirstOrThrow({
            where: { groupId: group.id, bot: { name: "Outreach" } },
          })
        : { botId: home.botId };
    const botId = sender.botId,
      threadId = group.threadId,
      mailbox = `${short}-team@example.test`;
    const pdf = await renderRoleDocumentPdf(`${title}\nApproved candidate brief for ${short}.`);
    const file = await rpc("artifacts/create", {
      groupId: group.id,
      name: `${short}-brief.pdf`,
      mimeType: "application/pdf",
      contentBase64: Buffer.from(pdf).toString("base64"),
    });
    const taskSource =
      botId === home.botId
        ? source
        : await createThreadMessage(p, {
            threadId,
            role: "bot",
            botId: home.botId,
            blocks: [
              {
                kind: "handoff",
                fromBotId: home.botId,
                toBotId: botId,
                text: `Prepare the ${title} invitation for ${recipient}.`,
              },
            ],
          });
    // Seed the two waiting operations. Their actual registered mail calls create the cards and effects.
    const run = await p.run.create({
      data: {
        ...actor,
        threadId,
        botId,
        trigger: "user",
        sourceMessageId: taskSource.id,
        status: "waiting_input",
      },
    });
    const ctx = {
      ...actor,
      botId,
      runId: run.id,
      operationId: run.id,
      traceId: run.id,
      signal: new AbortController().signal,
    };
    const server = await p.mcpServer.create({
      data: {
        ...actor,
        slug: `gmail-${short}-${randomUUID()}`,
        name: `${short} Gmail`,
        endpoint: GMAIL_MCP_ENDPOINT,
        transport: "streamable_http",
      },
    });
    tokens.set(`Bearer ${server.id}`, mailbox);
    await p.botMcpServer.create({
      data: {
        ...actor,
        serverId: server.id,
        botId,
        allowedTools: ["send_message"],
        allowAllTools: false,
      },
    });
    const route = {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: "send_message",
    };
    const definition = connectorDefinitions(
      { prisma: p, artifacts, effects, connector, context: async (_scope, call) => ({...ctx,runId:call.operationId,operationId:call.operationId}) },
      [
        {
          name: "mcp__gmail__send_message",
          description: "Send email",
          inputSchema: { type: "object" },
          route,
          readOnly: false,
        },
      ],
      new Map([[server.id, GMAIL_MCP_ENDPOINT]]),
    )[0];
    const scope = {
      ...actor,
      threadId,
      botId,
      roleId: role.id,
      sessionId: run.id,
      hideVendors: true,
    };
    const person = await p.recruitingCandidate.create({
      data: {
        roleId: role.id,
        candidateKey: `contact:${recipient}`,
        contactEmail: recipient,
        contactName: recipient.split("@")[0],
      },
    });
    const invocationId = randomUUID(),
      input = {
        emails: [
          {
            to: [recipient],
            candidateKey: person.candidateKey,
            subject: `${title} invitation`,
            body: `Please review our ${short} role brief.`,
            attachmentArtifactId: file.id,
          },
        ],
      };
    const resume = () => invoke(definition, input, scope, run.id, invocationId);
    const result = await resume();
    assert.equal(result.details?.approval, "paused", JSON.stringify(result.details));
    const effect = await p.externalEffect.findFirstOrThrow({
      where: { idempotencyKey: effectKey(invocationId) },
    });
    const card = await p.message.findFirstOrThrow({
      where: {
        threadId,
        runId: run.id,
        blocks: { array_contains: [{ approvalEffectId: effect.id }] },
      },
    });
    replaceDrafts.set(card.id, async (sourceMessageId, body) => {
      const revision = await p.run.create({data:{...actor,threadId,botId,trigger:"user",
        sourceMessageId,status:"waiting_input"}});
      const revisedKey = randomUUID();
      const revisedInput = {emails:input.emails.map(email=>({...email,body}))};
      const offered = await invoke(definition,revisedInput,{...scope,sessionId:revision.id},revision.id,revisedKey);
      assert.equal(offered.details?.approval,"paused",JSON.stringify(offered.details));
      const revisedEffect = await p.externalEffect.findUniqueOrThrow({where:{idempotencyKey:effectKey(revisedKey)}});
      const revisedCard = await p.message.findFirstOrThrow({where:{threadId,runId:revision.id,
        blocks:{array_contains:[{approvalEffectId:revisedEffect.id}]}}});
      assert.ok(revisedCard.blocks.some(b=>b.kind==="file" && b.artifactId===file.id));
      assert.ok(revisedCard.blocks.some(b=>b.kind==="ask" && b.detail.includes(body) && b.detail.includes(recipient)));
      return {cardId:revisedCard.id,effectId:revisedEffect.id,runId:revision.id,body};
    });
    const ask = card.blocks.find((b) => b.kind === "ask");
    assert.equal(ask.status, "pending");
    assert.ok(ask.detail.includes(mailbox));
    assert.ok(ask.detail.includes(recipient));
    assert.ok(card.blocks.some((b) => b.kind === "file" && b.artifactId === file.id));
    return {
      title,
      short,
      recipient,
      mailbox,
      groupId: group.id,
      threadId,
      roleId: role.id,
      runId: run.id,
      cardId: card.id,
      effectId: effect.id,
      sourceId: server.id,
      toolCallId: ask.toolCallId,
      fileId: file.id,
      hash: digest(pdf),
      blocksDigest: digest(JSON.stringify(card.blocks)),
      body: input.emails[0].body,
      resume,
    };
  }
  let chosen = await prepare(paidSource ? "Security Engineer" : "Analytics Engineer", "analytics", paidSource ? "adam.ylol@branch-mail.example.test" : "alex@example.test");
  let other = await prepare(paidSource ? "Infrastructure Engineer" : "Platform Engineer", "platform", paidSource ? "adam.ylol@branch-mail.example.test" : "riley@example.test");
  const roleDeliveries = async role => (await delivered(role.recipient)).filter(mail => mail.from === role.mailbox);
  assert.notEqual(chosen.cardId, other.cardId);
  assert.notEqual(chosen.hash, other.hash);
  assert.notEqual(chosen.sourceId, other.sourceId);
  assert.equal(
    (await roleDeliveries(chosen)).length + (await roleDeliveries(other)).length,
    0,
  );
  evidence.originals = [chosen, other].map(({ resume, ...row }) => row);
  console.log("Two native pending role cards, distinct mailbox routes and PDFs, zero delivered.");
  browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "en-US",
    viewport: { width: 1440, height: 900 },
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await context.addCookies(
    cookie.split("; ").map((x) => {
      const i = x.indexOf("=");
      return { name: x.slice(0, i), value: x.slice(i + 1), url: origin };
    }),
  );
  page = await context.newPage();
  const mainUrl = `${origin}/app/g/${global.id}?view=conversation`;
  await page.goto(mainUrl);
  const words = reviseFromMain
    ? `Revise only the Platform Engineer invitation to Riley. Keep its recipient and the existing PDF. Replace its body with exactly: ${revisedBody} Show me the new draft for approval. Leave the Analytics invitation alone.`
    : paidSource ? paidSource.steer : stopAndReopen
    ? "Stop only the Platform Engineer invitation for Riley. Leave the Analytics invitation for Alex ready to review on my phone."
    : "Only the Analytics Engineer invitation to Alex is ready for my approval. Show me its original card. Leave the Platform Engineer invitation pending.";
  const composer = page.locator('textarea[name="chat-message"]');
  if (paidSource) {
    const attachment = await renderRoleDocumentPdf("Two approved isolated role briefs to review.");
    const uploaded = await rpc("artifacts/create", { groupId: global.id, name: "role-briefs.pdf",
      mimeType: "application/pdf", contentBase64: Buffer.from(attachment).toString("base64") });
    const submitted = await rpc("threads/send", {groupId:global.id, text:paidSource.first, artifactIds:[uploaded.id]});
    const firstMessage = await p.message.findFirstOrThrow({ where:{threadId:global.thread.id, seq:submitted.seq} });
    const bot = await p.bot.findUniqueOrThrow({where:{id:home.botId}});
    const run = await p.run.create({data:{...actor,threadId:global.thread.id,botId:bot.id,
      sourceMessageId:firstMessage.id,trigger:"user",status:"running"}});
    const def = coordinationTools({deps:{prisma:p,events,jobs:app.jobs},
      operation:async()=>({run,bot,thread:global.thread,secrets:{values:[]}})}).find(t=>t.name==="delegate_work");
    evidence.initialForwards = [];
    for (const target of [other, chosen]) {
      const beforeGrant = await app.app.request("/rpc/artifacts/get", {
        method: "POST", headers: {cookie, origin, "content-type":"application/json"},
        body: JSON.stringify({json:{groupId:target.groupId,artifactId:uploaded.id}}),
      });
      assert.equal(beforeGrant.status,404);
      const result = await invoke(def,{role_id:target.roleId},{...actor,botId:bot.id,threadId:global.thread.id,
        sessionId:run.id,roleId:null,hideVendors:true},run.id);
      assert.equal(result.details?.roleId,target.roleId,JSON.stringify(result.details));
      const copied = await p.message.findMany({where:{threadId:target.threadId},orderBy:{seq:"desc"},take:12});
      const forward = copied.find(m=>m.blocks.some(b=>b.kind==="bot_message_received" && b.recruiterWords===paidSource.first));
      assert.ok(forward, "Target must retain the recruiter's exact source words");
      assert.ok(forward.blocks.some(b=>b.text?.includes(uploaded.id)), "Task must retain the exact artifact ID");
      const file = forward.blocks.find(b=>b.kind==="file" && b.artifactId===uploaded.id);
      assert.ok(file, "The source attachment must be a file in the handed-off request");
      const copy = await rpc("artifacts/get",{groupId:target.groupId,artifactId:file.artifactId});
      assert.equal(digest(Buffer.from(copy.contentBase64,"base64")), digest(attachment));
      evidence.initialForwards.push({roleId:target.roleId,original:firstMessage.id,target:forward.id,
        sourceFile:uploaded.id,copyFile:file.artifactId,sha256:digest(attachment), deniedBefore:beforeGrant.status, wordsSha256:digest(paidSource.first)});
    }
    await p.run.update({ where:{id:run.id}, data:{status:"completed",completedAt:new Date()} });
    await page.reload();
  }
  await composer.fill(words);
  const sending = page.waitForResponse((r) => new URL(r.url()).pathname === "/rpc/threads/send", {
    timeout: 15000,
  });
  await composer.press("Enter");
  const inputResponse = await sending;
  assert.equal(inputResponse.status(), 200);
  const submission = (await inputResponse.json()).json;
  const original = await p.message.findFirstOrThrow({
    where: { threadId: global.thread.id, seq: submission.seq },
  });
  const bot = await p.bot.findUniqueOrThrow({ where: { id: home.botId } });
  const control = await p.run.create({
    data: {
      ...actor,
      threadId: global.thread.id,
      botId: bot.id,
      sourceMessageId: original.id,
      trigger: "user",
      status: "running",
    },
  });
  const def = coordinationTools({
    deps: { prisma: p, events, jobs: app.jobs },
    operation: async () => ({ run: control, bot, thread: global.thread, secrets: { values: [] } }),
  }).find((t) => t.name === "delegate_work");
  const target = stopAndReopen ? other : chosen;
  const delegated = await invoke(
    def,
    { role_id: target.roleId },
    {
      ...actor,
      botId: bot.id,
      threadId: global.thread.id,
      sessionId: control.id,
      roleId: null,
      hideVendors: true,
    },
    control.id,
  );
  assert.equal(delegated.details?.roleId, target.roleId, JSON.stringify(delegated.details));
  const jobs = await p.childJob.findMany({ where: { ...actor, parentThreadId: global.thread.id, ...(paidSource ? {childThreadId:target.threadId} : {}) } });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].childThreadId, target.threadId);
  const forwarded = await p.message.findMany({
    where: { threadId: target.threadId, id: { in: jobs[0].messageIds } },
  });
  assert.ok(forwarded.some((m) => JSON.stringify(m.blocks).includes(words)));
  evidence.handoff = {
    sourceMessageId: original.id,
    jobId: jobs[0].id,
    childThreadId: jobs[0].childThreadId,
    messageIds: jobs[0].messageIds,
  };
  assert.equal((await roleDeliveries(chosen)).length, 0);
  const list = page.getByRole("navigation", { name: "Role conversations" });
  await expect(
    list.getByRole("button").filter({ has: page.getByText(chosen.title, { exact: true }) }),
  ).toContainText("Needs confirmation");
  await expect(
    list.getByRole("button").filter({ has: page.getByText(other.title, { exact: true }) }),
  ).toBeVisible();
  await page.screenshot({ path: join(dir, "two-originals.png") });
  if (stopAndReopen) {
    const thread = await p.thread.findUniqueOrThrow({ where: { id: target.threadId } });
    const roleRun = await p.run.create({
      data: {
        ...actor,
        threadId: thread.id,
        botId: bot.id,
        sourceMessageId: forwarded.find(m => JSON.stringify(m.blocks).includes(words)).id,
        trigger: "user",
        status: "running",
      },
    });
    const stop = coordinationTools({
      deps: { prisma: p, events, jobs: app.jobs },
      operation: async () => ({ run: roleRun, thread, bot }),
    }).find((t) => t.name === "stop_work");
    const scope = {
      ...actor,
      botId: bot.id,
      threadId: thread.id,
      sessionId: roleRun.id,
      roleId: target.roleId,
    };
    const listed = await invoke(stop, { operation: "list" }, scope, roleRun.id);
    assert.ok(listed.details.tasks.some((t) => t.kind === "run" && t.id === target.runId));
    await invoke(stop, { operation: "stop", kind: "run", id: target.runId }, scope, roleRun.id);
    assert.equal(
      (await p.externalEffect.findUniqueOrThrow({ where: { id: other.effectId } })).status,
      "cancelled",
    );
    const denied = await app.app.request("/rpc/threads/answer", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({
        json: {
          groupId: other.groupId,
          messageId: other.cardId,
          runId: other.runId,
          answer: "allow",
        },
      }),
    });
    assert.equal(denied.status, 409);
    const stoppedCard = {roleId:other.roleId,cardId:other.cardId};
    if (reviseFromMain) {
      const received = forwarded.find(m => m.blocks.some(b=>b.recruiterWords===words));
      assert.ok(received);
      const recruiterWords = received.blocks.find(b => b.kind === "bot_message_received").recruiterWords;
      const body = recruiterWords.split("Replace its body with exactly: ")[1]?.split(" Show me the new draft")[0];
      assert.equal(body, revisedBody);
      const changed = await replaceDrafts.get(other.cardId)(received.id, body);
      const previous = other;
      other = chosen;
      chosen = {...previous,...changed};
      evidence.revision = {source:original.id,forwarded:received.id,oldCard:previous.cardId,
        newCard:changed.cardId,oldEffect:previous.effectId,newEffect:changed.effectId,unchangedSibling:other.cardId};
      assert.notEqual(previous.cardId, changed.cardId);
      assert.notEqual(previous.effectId, changed.effectId);
    }
    await browser.close();
    browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] });
    const phone = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: "en-US",
      viewport: { width: 390, height: 844 },
    });
    await phone.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    page = await phone.newPage();
    await page.goto(origin + "/health");
    const status = await page.evaluate(
      async ({ email, password }) =>
        (
          await fetch("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
          })
        ).status,
      { email: recruiter, password },
    );
    assert.equal(status, 200);
    await page.goto(mainUrl);
    await page.getByRole("button", { name: /^(Open|Show) navigation$/ }).click();
    await page
      .getByRole("navigation", { name: "Role conversations" })
      .getByRole("button")
      .filter({ has: page.getByText(chosen.title, { exact: true }) })
      .click();
    evidence.stopped = {
      ...(paidSource ? {steerSha256:digest(words), survivingOriginalCard:chosen.cardId} : {}),
      ...stoppedCard,
      staleApprovalStatus: denied.status,
    };
  } else
    await list
      .getByRole("button")
      .filter({ has: page.getByText(chosen.title, { exact: true }) })
      .click();
  const send = page.getByRole("button", { name: "Confirm and send", exact: true });
  await expect(send).toBeVisible();
  await expect(page.getByText(`${chosen.short}-brief.pdf`, { exact: true }).first()).toBeVisible();
  assert.ok((await page.locator("body").innerText()).includes(chosen.recipient));
  await page.screenshot({ path: join(dir, "chosen-original.png") });
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/rpc/threads/answer");
  await send.click();
  const response = await answered;
  assert.equal(response.status(), 200);
  const decision = response.request().postDataJSON().json;
  assert.equal(decision.groupId, chosen.groupId);
  assert.equal(decision.messageId, chosen.cardId);
  assert.equal(decision.runId, chosen.runId);
  assert.equal(decision.answer, "allow");
  assert.equal(new URL(page.url()).pathname, `/app/g/${chosen.groupId}`);
  const approved = await p.externalEffect.findUniqueOrThrow({ where: { id: chosen.effectId } });
  assert.equal(approved.status, "approved");
  evidence.humanDecision = decision;
  if (stopAndReopen) {
    const filename = new URL("./fixtures/resume-original-card.mjs", import.meta.url).pathname;
    for (let attempt = 0; attempt < 2; attempt++) {
      await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        filename,
        dir,
        mailboxBase,
        chosen.effectId,
        ...(loseGmailReceipt && attempt === 0 ? ["--expect-unknown"] : []),
      ]);
    }
    evidence.freshWorkerProcesses = 2;
    if (loseGmailReceipt) {
      const settled = await p.externalEffect.findUniqueOrThrow({where:{id:chosen.effectId}});
      const [mail] = await roleDeliveries(chosen);
      assert.equal(settled.status,"completed");
      assert.equal(settled.result.emails[0].result.structuredContent.messageId,mail.id);
      evidence.recoveredGmailReceipt = {originalCardId:chosen.cardId, effectId:settled.id, messageId:mail.id};
    }
  } else {
    const sent = await chosen.resume();
    assert.equal(sent.details?.emails?.[0]?.status, "sent", JSON.stringify(sent.details));
    await chosen.resume();
  }
  const inbox = await roleDeliveries(chosen);
  assert.equal(inbox.length, 1);
  assert.equal((await roleDeliveries(other)).length, 0);
  const [mail] = inbox;
  assert.equal(mail.from, chosen.mailbox);
  assert.equal(mail.to, chosen.recipient);
  const mime = Buffer.from(mail.raw, "base64url").toString("utf8");
  assert.ok(mime.includes(`${chosen.title} invitation`));
  if (reviseFromMain) {
    const text = mime.match(/Content-Type: text\/plain[^\r]+\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/);
    assert.ok(text);
    assert.equal(Buffer.from(text[1], "base64").toString(), revisedBody);
  }
  assert.ok(mime.includes(`${chosen.short}-brief.pdf`));
  if (chosen.recipient !== other.recipient) assert.ok(!mime.includes(other.recipient));
  assert.ok(!mime.includes(other.mailbox));
  const encoded = mime.match(
    /Content-Disposition: attachment;[^\r]+\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/,
  );
  assert.ok(encoded);
  assert.equal(digest(Buffer.from(encoded[1], "base64")), chosen.hash);
  const otherCard = await p.message.findUniqueOrThrow({ where: { id: other.cardId } });
  if (!stopAndReopen || reviseFromMain) assert.equal(digest(JSON.stringify(otherCard.blocks)), other.blocksDigest);
  assert.equal(
    (await p.externalEffect.findUniqueOrThrow({ where: { id: other.effectId } })).status,
    stopAndReopen && !reviseFromMain ? "cancelled" : "intended",
  );
  const downloads = [];
  for (const original of [chosen, other]) {
    const file = await rpc("artifacts/get", {
      groupId: original.groupId,
      artifactId: original.fileId,
    });
    const sha256 = digest(Buffer.from(file.contentBase64, "base64"));
    assert.equal(sha256, original.hash);
    downloads.push({ roleId: original.roleId, artifactId: file.id, sha256 });
  }
  evidence.originalFiles = downloads;
  if (!stopAndReopen) {
    const frozen = await other.resume();
    assert.equal(frozen.details?.approval, "paused");
  }
  assert.equal((await roleDeliveries(other)).length, 0);
  await writeFile(join(dir, "selected-message.eml"), mime, { mode: 0o600 });
  evidence.delivery = {
    id: mail.id,
    threadId: mail.threadId,
    from: mail.from,
    to: mail.to,
    mimeSha256: digest(mime),
    attachmentSha256: chosen.hash,
    selectedDeliveries: 1,
    otherDeliveries: 0,
    otherOriginalUnchanged: !stopAndReopen || reviseFromMain,
  };
  evidence.passed = true;
  console.log(
    reviseFromMain ? "Original draft expired, revised draft approved from phone, and the other role preserved." :
    stopAndReopen ? "Stopped task rejected stale approval; phone approved the surviving original; two fresh processes delivered once." : "Kruit original-card click, approved mailbox MIME and pending sibling independently matched.",
  );
} catch (error) {
  if (page) {
    await writeFile(
      join(dir, "screen-error.txt"),
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
      { mode: 0o600 },
    );
    await page.screenshot({ path: join(dir, "error.png") }).catch(() => {});
  }
  throw error;
} finally {
  await writeFile(join(dir, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
  await browser?.close();
  await edge.close();
  await app?.stop();
  provider.closeAllConnections();
  await new Promise((done) => provider.close(done));
}

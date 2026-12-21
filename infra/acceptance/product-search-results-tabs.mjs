import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import "./fixtures/handoff-loopback-only.mjs";
import { createApp } from "../../apps/api/src/app.ts";
import {
  ComposioEmulator,
  createArtifactStore,
  EmailEmulator,
} from "../../packages/adapters/src/index.ts";
import {
  callPeopleSearchRun,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
} from "../../packages/providers/exa/people-search-runs.ts";
import { prepareAgentRun } from "../../packages/adapters/src/recruiting/search/research.ts";
import { waitForRecruitingAgentRun } from "../../packages/adapters/src/recruiting-agent-run-wait.ts";
import { boundDirectApprovalRequest } from "../../packages/core/src/action-approval.ts";
import { createThreadEvents } from "../../packages/domain/conversations/events.ts";
import { createThreadMessage } from "../../packages/db/src/messages.ts";
import {
  roleRequestFacts,
  setRoleSearchTarget,
} from "../../packages/domain/search/recruiting-request-progress.ts";
import { makeDeploymentOwner } from "../../packages/testkit/src/deployment-owner.ts";
import { openCandidateMaterialProfile } from "./fixtures/candidate-material-profile-browser.mjs";
import { openMailBrowserOrigin } from "./fixtures/mail-approval-browser.mjs";

import {
  observeSourceStream,
  openSourceReplay,
  openStreamCrm,
  verifyStreamCrmEmail,
} from "./fixtures/source-stream-results.mjs";
import {
  languageTerminal,
  observeSpokenLanguage,
  spokenLanguageScenario,
} from "./fixtures/spoken-language-results.mjs";

const { chromium, expect } = createRequire(
  new URL("../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");
// With NODE_ENV=test, a freshly migrated m7_browsertabs_<digits> DB on 127.0.0.1:54887 and the built web app:
// node --import tsx infra/acceptance/product-search-results-tabs.mjs <evidence-dir> [--spoken-language | --partial-language | --language-recovery | --source-stream]
// Observe the production fetch stream from Chromium without replacing fetch or emitting events.
async function observeAccountChanges(context, page, roleId, record) {
  const session = await context.newCDPSession(page);
  await session.send("Network.enable");
  const accountRequests = new Set();
  const pending = new Map();
  const decode = (id, base64) => {
    if (!base64) return;
    const lines = ((pending.get(id) ?? "") + Buffer.from(base64, "base64").toString()).split("\n");
    pending.set(id, lines.pop());
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const frame = JSON.parse(line.slice(5)).json;
      if (frame?.recruiting?.roleId === roleId) record.roleChangeFrames++;
    }
  };
  session.on("Network.dataReceived", (event) => {
    if (accountRequests.has(event.requestId)) decode(event.requestId, event.data);
  });
  session.on("Network.responseReceived", async ({ requestId, response }) => {
    if (new URL(response.url).pathname !== "/rpc/spaces/subscribe" || response.status !== 200)
      return;
    accountRequests.add(requestId);
    try {
      const { bufferedData } = await session.send("Network.streamResourceContent", { requestId });
      decode(requestId, bufferedData);
      record.observing = true;
    } catch (error) {
      record.observationError = String(error);
    }
  });
}
const dbUrl = new URL(process.env.DATABASE_URL);
assert.equal(dbUrl.hostname, "127.0.0.1");
assert.equal(dbUrl.port, "54887");
assert.match(dbUrl.pathname, /^\/m7_browsertabs_\d+$/);
assert.equal(process.env.NODE_ENV, "test");
const directory = process.argv[2];
const recovery = process.argv.includes("--language-recovery");
const partialLanguage = recovery || process.argv.includes("--partial-language");
const language = partialLanguage || process.argv.includes("--spoken-language");
const scenario = language ? spokenLanguageScenario(recovery) : null;
const sourceStream = process.argv.includes("--source-stream");
const target = sourceStream ? 2 : (scenario?.people.length ?? 1);
if (recovery) {
  // Admit an ordinary chat submission. This fixture runs only the projection worker.
  process.env.ANTHROPIC_API_KEY = "offline-controlled";
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
}
assert.ok(directory);
await mkdir(directory, { recursive: true });
let mobileStream;
const edge = await openMailBrowserOrigin(
  directory,
  process.env.LAUNCH_WEB_DIR,
  sourceStream
    ? (stream, headers) => {
        if (
          headers["x-fixture-device"] === "mobile" &&
          headers[":path"] === "/rpc/spaces/subscribe"
        )
          mobileStream = stream;
      }
    : undefined,
);
const { origin } = edge;
const evidence = { provider: "local synthetic Exa transport", attempts: [], pages: [] };
let app, browser, sourceProvider, crmService;
try {
  const secret = randomUUID() + randomUUID();
  const mails = new EmailEmulator();
  if (sourceStream) crmService = await openStreamCrm(directory);
  app = await createApp({
    databaseUrl: dbUrl.href,
    realtimeDatabaseUrl: dbUrl.href,
    authUrl: origin,
    webOrigin: origin,
    dataDir: directory,
    authSecret: secret,
    encryptionKey: secret,
    agentRuntime: "claude",
    wakeupDriver: "graphile",
    signupsEnabled: "true",
    sandboxProvider: "fake",
    composio: new ComposioEmulator(),
    ...(crmService ? { email: mails, remoteConnectors: crmService.transport } : {}),
  });
  await edge.attach(app.app);
  const signup = async (email) => {
    const res = await app.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email, name: "Synthetic Recruiter", password: randomUUID() }),
    });
    assert.ok(res.ok, "Local sign-up must succeed");
    return res.headers
      .getSetCookie()
      .map((header) => header.split(";")[0])
      .join("; ");
  };
  const address = () => `${randomUUID()}@browser.example.test`;
  const admin = address();
  await signup(admin);
  await makeDeploymentOwner(app, admin);
  const cookie = await signup(crmService?.email ?? address());
  if (crmService) await verifyStreamCrmEmail(app.app, origin, crmService.email, mails);
  async function rpc(route, input = {}) {
    const res = await app.app.request(`/rpc/${route}`, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ json: input }),
    });
    const data = await res.json();
    assert.ok(res.ok, `${route}: ${JSON.stringify(data)}`);
    return data.json;
  }
  const me = await rpc("me");
  assert.equal(me.isDeploymentOwner, false);
  if (crmService) await rpc("bootstrap");
  const { groupId } = await rpc("onboarding/ensureRecruiting");
  const boundRole = await crmService?.openRole(rpc, groupId);
  const group = boundRole?.group ?? (await rpc("groups/duplicate", { groupId }));
  const { prisma, jobs } = app;
  const { threadId } = group;
  const actor = { userId: me.userId, spaceId: me.spaceId };
  browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] });
  async function browserContext(extraHTTPHeaders) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: "en-US",
      extraHTTPHeaders,
    });
    await context.route("**/*", (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    );
    await context.addCookies(
      cookie.split("; ").map((entry) => {
        const sep = entry.indexOf("=");
        return { name: entry.slice(0, sep), value: entry.slice(sep + 1), url: origin };
      }),
    );
    return context;
  }
  const context = await browserContext();
  const statement =
    scenario?.requirement ?? "At least seven years of production systems experience";
  const words = recovery
    ? `请为这个岗位找三位现场系统工程师。硬性条件是${statement}。请保留每个人的资料依据。`
    : `${target === 2 ? "Find two people." : "Find one person."} ${statement}`;
  async function submitFromRoleChat() {
    const chat = await context.newPage();
    try {
      await chat.goto(`${origin}/app/g/${group.id}?view=conversation`);
      const composer = chat.locator('textarea[name="chat-message"]');
      await composer.fill(words);
      const [sent] = await Promise.all([
        chat.waitForResponse((r) => new URL(r.url()).pathname === "/rpc/threads/send"),
        composer.press("Enter"),
      ]);
      assert.equal(sent.status(), 200, await sent.text());
      const { seq } = (await sent.json()).json;
      const original = await prisma.message.findFirstOrThrow({
        where: { threadId, seq, role: "user" },
      });
      assert.ok(original.blocks.some((block) => block.kind === "text" && block.text === words));
      await expect(chat.getByText(words, { exact: true }).first()).toBeVisible();
      await chat.screenshot({ path: join(directory, "recruiter-submission.png") });
      return original;
    } finally {
      await chat.close();
    }
  }
  const source = recovery
    ? await submitFromRoleChat()
    : await createThreadMessage(prisma, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: words }],
      });
  const ref = {
    id: "original",
    kind: "original_material",
    anchor: { kind: "message", messageId: source.id, locator: "text:0" },
    readState: "read",
    readAt: new Date().toISOString(),
    quote: statement,
  };
  const { role } = await rpc(boundRole ? "recruiting/reviseRole" : "recruiting/createRole", {
    ...(boundRole
      ? { roleId: boundRole.workspace.role.id, expectedRevision: boundRole.workspace.role.revision }
      : { sourceThreadId: threadId, expectedRevision: 0 }),
    title: boundRole?.workspace.role.title ?? "Systems Engineer",
    sourceRefs: [ref],
    preferences: [],
    definitionQuestions: [],
    criteria: [
      {
        id: language ? "language" : "experience",
        ...(language ? { verificationMethod: "spoken_language" } : {}),
        priority: "hard",
        expression: { kind: "atom", id: language ? "language" : "experience", statement },
        sourceRefs: [ref],
        definitionQuestions: [],
      },
    ],
  });
  const scope = { ...actor, roleId: role.id, threadId, botId: group.members[0].botId };
  if (boundRole) assert.equal(role.id, boundRole.workspace.role.id);
  await prisma.$transaction((tx) => setRoleSearchTarget(tx, scope, source, { asked: target }));
  if (recovery) {
    const [{ criteria }, request] = await Promise.all([
      prisma.recruitingRoleRevision.findUniqueOrThrow({ where: { id: role.currentRevisionId } }),
      prisma.recruitingSearchRequest.findUniqueOrThrow({
        where: { roleId_sourceMessageId: { roleId: role.id, sourceMessageId: source.id } },
      }),
    ]);
    const [criterion] = criteria;
    assert.equal(criterion.expression.statement, statement);
    assert.equal(criterion.verificationMethod, "spoken_language");
    assert.equal(criterion.sourceRefs[0].anchor.messageId, source.id);
    assert.equal(request.sourceSeq, source.seq);
    assert.equal(request.target, target);
    evidence.recruiterSubmission = {
      words,
      criterion,
      sourceMessageId: source.id,
      sourceSeq: source.seq,
      roleId: role.id,
      roleThread: threadId,
      target: request.target,
      deploymentOwner: me.isDeploymentOwner,
      submittedThrough: "/rpc/threads/send",
    };
  }
  const run = await prisma.run.create({
    data: {
      ...actor,
      threadId,
      botId: scope.botId,
      trigger: "user",
      status: "running",
      sourceMessageId: source.id,
    },
  });
  const server = await prisma.mcpServer.findFirstOrThrow({
    where: { ...actor, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT },
  });
  const route = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: server.revision,
    toolName: "agent_run",
  };
  const creationKey = `m7-${randomUUID()}`;
  const providerId = `agent_run_${randomUUID()}`;
  const args = { query: "Find systems engineers matching the saved requirements", effort: "low" };
  const effect = await prisma.externalEffect.create({
    data: {
      runId: run.id,
      spaceId: actor.spaceId,
      kind: "mcp",
      status: "executing",
      idempotencyKey: creationKey,
      request: boundDirectApprovalRequest(route, args, "__rakazoCatalogTool"),
    },
  });
  let binding;
  const prepared = await prepareAgentRun(
    prisma,
    { ...actor, runId: run.id },
    server,
    "agent_run",
    args,
    {
      creationKey,
      dispatch: { token: creationKey, createdAt: new Date().toISOString() },
      bind(value) {
        binding = value;
      },
    },
  );
  assert.equal(binding.roleId, role.id);
  assert.equal(binding.requestId, source.id);
  if (language) {
    assert.equal(binding.hardCriteria[0].verificationMethod, "spoken_language");
    const row = prepared.outputSchema.properties.people.items;
    assert.ok(row.required.includes("source_profile_text"));
    assert.ok(row.properties.source_profile_text);
    evidence.languageSearchSchema = {
      boundRole: binding.roleId,
      boundRequest: binding.requestId,
      requiredFullSourceText: true,
    };
  }
  const name = "Morgan Synthetic";
  const terminal = language
    ? languageTerminal(providerId, scenario)
    : {
        id: providerId,
        status: "completed",
        costDollars: { total: 0 },
        output: {
          structured: {
            people: [
              {
                name,
                linkedin_url: "https://www.linkedin.com/in/m7-synthetic",
                match_tier: "Strong",
                match_score: 95,
                fit_reasons: "Eight documented years.",
                hard_criteria: [
                  {
                    id: "experience",
                    verification_method: "profile",
                    status: "confirmed",
                    evidence:
                      "The supplied profile records eight years of production systems work.",
                  },
                ],
              },
            ],
          },
          grounding: [
            {
              field: "structured.people[0]",
              citations: [{ url: "https://example.test/synthetic-evidence" }],
            },
          ],
        },
      };
  if (recovery)
    await writeFile(
      join(directory, "synthetic-exa-terminal.json"),
      JSON.stringify(terminal, null, 2),
      { mode: 0o600 },
    );
  const transport = async (url, init) => {
    const method = init?.method ?? "GET";
    evidence.attempts.push(method);
    if (method === "POST") return Response.json({ id: providerId, status: "running" });
    assert.equal(method, "GET");
    assert.ok(new URL(url).pathname.endsWith(`/${providerId}`));
    return Response.json(terminal);
  };
  if (sourceStream) sourceProvider = await openSourceReplay(providerId, directory);
  const provider = (input) =>
    callPeopleSearchRun(input, {
      apiKey: "loopback-fixture",
      fetch: sourceProvider?.fetch ?? transport,
    });
  const created = await provider(prepared);
  await prisma.externalEffect.update({
    where: { id: effect.id },
    data: {
      status: "completed",
      result: { ...created, recruitingSearchBinding: { ...binding, runId: providerId } },
    },
  });
  await prisma.run.update({
    where: { id: run.id },
    data: { status: "completed", completedAt: new Date() },
  });
  const pages = [];
  for (const width of [1440, 390]) {
    const device =
      sourceStream && width === 390
        ? await browserContext({ "x-fixture-device": "mobile" })
        : context;
    const page = await device.newPage();
    pages.push(page);
    const state = { width, stream: 0, roleChangeFrames: 0, candidateReads: 0 };
    await observeAccountChanges(device, page, role.id, state);
    evidence.pages.push(state);
    page.on("response", (res) => {
      const path = new URL(res.url()).pathname;
      if (res.status() === 200 && path === "/rpc/spaces/subscribe") state.stream++;
      if (res.status() === 200 && path === "/rpc/recruiting/readView") {
        const input = res.request().postDataJSON()?.json;
        if (input?.kind === "candidates" && input.roleId === role.id) state.candidateReads++;
      }
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/app/g/${group.id}?view=results`);
    const main = page.getByRole("main");
    if (boundRole) {
      const [customer] = boundRole.before.people;
      await expect(main.getByRole("button", { name: `View ${customer.name}`, exact: true })).toBeVisible();
      await expect(main.getByRole("table").getByRole("rowheader")).toHaveCount(1);
    } else await expect(main.getByText("No candidates yet", { exact: true })).toBeVisible();
    await expect(main.locator("p").filter({ hasText: "0 shortlisted candidates" })).toBeVisible();
    await expect.poll(() => state.stream).toBe(1);
    await expect.poll(() => state.observing).toBe(true);
    await expect.poll(() => state.candidateReads).toBeGreaterThan(0);
    state.initialReads = state.candidateReads;
    await page.screenshot({ path: join(directory, `before-${width}.png`) });
  }
  console.log(
    "Both authenticated tabs have their own account stream and no newly sourced candidates.",
  );
  for (const state of evidence.pages) state.initialRoleChanges = state.roleChangeFrames;
  const facts = async () =>
    (await roleRequestFacts(prisma, actor, [role.id])).get(role.id)?.progress;
  evidence.before = await facts();
  const artifacts = createArtifactStore(directory);
  const events = createThreadEvents(prisma, undefined, { jobs });
  const collect = () =>
    waitForRecruitingAgentRun(
      {
        prisma,
        jobs,
        events,
        artifacts,
        readRun: (runId) => provider({ runId }),
        ...(sourceProvider
          ? {
              readEvents: sourceProvider.readEvents,
              notify: (threadId, seq) => events.notify(threadId, seq),
            }
          : {}),
      },
      { threadId, botId: scope.botId, agentRunId: providerId },
    );
  if (sourceProvider) {
    await observeSourceStream({
      pages,
      observations: evidence.pages,
      prisma,
      scope,
      provider: sourceProvider,
      collect,
      facts,
      disconnectMobile: () => {
        assert.ok(mobileStream);
        mobileStream.close(8);
      },
      rpc,
      group,
      origin,
      boundRole,
      crmService,
      recruiterWords: words,
      directory,
      effectId: effect.id,
      evidence,
    });
    evidence.attempts = sourceProvider.received.map((r) => r.method);
    evidence.after = await facts();
  } else await collect();
  if (language) {
    evidence.language = await observeSpokenLanguage({
      partial: partialLanguage,
      recovery,
      scenario,
      prisma,
      jobs,
      events,
      artifacts,
      dbUrl,
      scope,
      source,
      providerId,
      pages,
      observations: evidence.pages,
      directory,
      facts,
      collect,
      attempts: evidence.attempts,
    });
    evidence.after = await facts();
  } else if (!sourceProvider) {
    evidence.after = await facts();
    assert.equal(evidence.after.remaining, 0);
    assert.equal(evidence.after.counted, 0);
    assert.equal(evidence.after.verifiedAwaitingPresentation, 1);
    const occ = await prisma.recruitingCandidateOccurrence.findFirstOrThrow({
      where: { roleId: role.id },
    });
    evidence.sameTerminal =
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).result
        .recruitingTerminalEffectId === occ.profileSourceEffectId;
    assert.equal(evidence.sameTerminal, true);
    assert.equal(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId: role.id } }),
      1,
    );
    assert.equal(await prisma.recruitingCalibrationRound.count({ where: { roleId: role.id } }), 0);
    await Promise.all(
      pages.map(async (page, index) => {
        const state = evidence.pages[index];
        const main = page.getByRole("main");
        const candidate = main.getByRole("button", { name: `View ${name}`, exact: true });
        await expect(candidate).toBeVisible({ timeout: 15_000 });
        await expect(candidate).toHaveCount(1);
        await expect(main.getByText("Meets requirements", { exact: true })).toBeVisible();
        await expect(main.locator("p").filter({ hasText: "0 shortlisted candidates" })).toBeVisible();
        await expect.poll(() => state.roleChangeFrames).toBeGreaterThan(state.initialRoleChanges);
        assert.ok(state.candidateReads > state.initialReads);
        assert.equal(state.stream, 1);
        state.navigationCount = await page.evaluate(
          () => performance.getEntriesByType("navigation").length,
        );
        assert.equal(state.navigationCount, 1);
        await page.screenshot({ path: join(directory, `after-${state.width}.png`) });
      }),
    );
    const person = terminal.output.structured.people[0];
    const drawer = await openCandidateMaterialProfile(pages[0], person.name);
    await expect(drawer.getByText("Meets requirements", { exact: true })).toBeVisible();
    await expect(drawer.getByText(person.fit_reasons, { exact: true }).first()).toBeVisible();
    await expect(drawer).toContainText(String(person.match_score));
    const identityUrls = await drawer
      .getByRole("link")
      .evaluateAll((links) => links.map((link) => link.href));
    const identityUrl = identityUrls.find((href) => href === person.linkedin_url);
    assert.equal(identityUrl, person.linkedin_url);
    evidence.drawer = {
      identityUrl,
      score: person.match_score,
      reason: person.fit_reasons,
      qualification: "verified",
    };
    await pages[0].screenshot({ path: join(directory, "drawer-profile.png") });
    assert.deepEqual(evidence.attempts, ["POST", "GET"]);
  }
  evidence.passed = true;
  console.log(
    sourceStream
      ? "Both tabs show the two local search results and the existing customer CRM contact. The customer roster remains role-scoped."
      : language
        ? "Both original pages received the scoped spoken-language result. Each namesake kept the original Exa grade."
        : "Both original tabs show the single verified person, without a published list or reload.",
  );
} finally {
  await writeFile(join(directory, "two-tab-evidence.json"), JSON.stringify(evidence, null, 2), {
    mode: 0o600,
  });
  await sourceProvider?.close();
  await browser?.close();
  await edge.close();
  await app?.stop();
  await crmService?.close();
}

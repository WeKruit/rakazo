// Run against a fresh, migrated local m4_material_profiles_<digits> database and a current web build.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import "./fixtures/handoff-loopback-only.mjs";
import { createApp } from "../../apps/api/src/app.ts";
import { adapterContextFor } from "../../packages/adapters/src/agent-session/tools/adapter-context.ts";
import { createSendConfirmation } from "../../packages/adapters/src/agent-session/tools/confirmation.ts";
import { createEffectLedger } from "../../packages/adapters/src/agent-session/tools/effects.ts";
import { buildToolSet } from "../../packages/adapters/src/agent-session/tools/factory.ts";
import { recruitingCatalog } from "../../packages/adapters/src/agent-session/tools/recruiting/catalog.ts";
import { admitCandidateArrival } from "../../packages/adapters/src/candidate-mail-arrival.ts";
import {
  ComposioEmulator,
  createArtifactStore,
  McpConnector,
} from "../../packages/adapters/src/index.ts";
import { renderRoleDocumentPdf } from "../../packages/adapters/src/recruiting/roles/role-document-pdf.ts";
import { GMAIL_MCP_ENDPOINT } from "../../packages/core/src/index.ts";
import { createThreadEvents } from "../../packages/db/src/events.ts";
import { createThreadMessage } from "../../packages/db/src/messages.ts";
import { projectRecruitingInboxMessages } from "../../packages/db/src/recruiting-global-inbox.ts";
import { makeDeploymentOwner } from "../../packages/testkit/src/deployment-owner.ts";
import {
  candidateMaterialsRegion,
  openCandidateMaterialProfile,
  readCandidateMaterialProfile,
} from "./fixtures/candidate-material-profile-browser.mjs";
import { profileQueryCounter } from "./fixtures/candidate-material-query-count.mjs";
import { openMailBrowserOrigin } from "./fixtures/mail-approval-browser.mjs";

const { chromium, expect } = createRequire(
  new URL("../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");
const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.port, "54887");
assert.equal(database.username, "acceptance");
assert.match(database.pathname, /^\/m4_material_profiles_\d+$/);
assert.equal(process.env.NODE_ENV, "test");
const dir = process.argv[2];
assert.ok(dir, "Supply a directory for the screenshots and JSON evidence.");
await mkdir(dir, { recursive: true });
const edge = await openMailBrowserOrigin(dir, process.env.LAUNCH_WEB_DIR);
const { origin } = edge;
const suffix = randomUUID().slice(0, 8);
const mailbox = `hiring-${suffix}@example.test`;
const filename = "Resume.pdf";
const mimeType = "application/pdf";
const originals = new Map();
const evidence = {
  driver:
    "Ordinary recruiter, production API/PostgreSQL and Chromium. Synthetic Gmail reads; tool arguments supplied by the fixture.",
  recruiterIsDeploymentOwner: null,
  queries: [],
  inbox: [],
  beforeFiling: [],
  reviewedOriginals: [],
  profiles: [],
  passed: false,
};
const queryCounter = process.argv.includes("--query-volume") ? profileQueryCounter() : null;
let app, browser, page;
try {
  const secret = randomUUID() + randomUUID();
  app = await createApp({
    databaseUrl: database.href,
    realtimeDatabaseUrl: database.href,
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
  assert.equal(
    await app.prisma.user.count(),
    0,
    "Use an empty, freshly migrated acceptance database.",
  );
  await edge.attach(app.app);
  browser = await chromium.launch({ headless: true, args: ["--disable-background-networking"] });
  const context = await browser.newContext({
    baseURL: origin,
    locale: "en-US",
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 950 },
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const post = (view, path, data) =>
    view.evaluate(
      async ({ path, data }) => {
        const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        });
        const body = await response.json();
        if (!response.ok) throw Error(`${path} HTTP ${response.status} ${JSON.stringify(body)}`);
        return body;
      },
      { path, data },
    );
  const signup = async (view, email) => {
    await view.goto(`${origin}/health`);
    await post(view, "/api/auth/sign-up/email", {
      email,
      name: "Synthetic Recruiter",
      password: randomUUID(),
    });
  };
  // Only the bootstrapping account owns the deployment. Its session never enters the recruiter's browser.
  const admin = await browser.newContext({ ignoreHTTPSErrors: true });
  const adminEmail = `operator-${suffix}@example.test`;
  await signup(await admin.newPage(), adminEmail);
  await makeDeploymentOwner(app, adminEmail);
  await admin.close();
  page = await context.newPage();
  await signup(page, `recruiter-${suffix}@example.test`);
  const rpc = async (method, json = {}) => (await post(page, `/rpc/${method}`, { json })).json;
  const me = await rpc("me");
  evidence.recruiterIsDeploymentOwner = me.isDeploymentOwner;
  assert.equal(me.isDeploymentOwner, false);
  const home = await rpc("onboarding/ensureRecruiting");
  const { prisma, jobs } = app;
  const actor = { userId: me.userId, spaceId: me.spaceId };
  const server = await prisma.mcpServer.create({
    data: {
      ...actor,
      name: "Acceptance mailbox",
      slug: `profile-mail-${suffix}`,
      transport: "streamable_http",
      endpoint: GMAIL_MCP_ENDPOINT,
    },
  });
  await prisma.botMcpServer.create({
    data: {
      ...actor,
      botId: home.botId,
      serverId: server.id,
      allowAllTools: false,
      allowedTools: ["get_thread"],
    },
  });
  const artifacts = createArtifactStore(dir);
  const events = createThreadEvents(prisma, undefined, { jobs });
  // Only Gmail's provider response is synthetic. The connector verifies the role, bot assignment,
  // mailbox, original message, sender and received bytes before it creates a product artifact.
  const token = randomUUID();
  const connector = new McpConnector(
    prisma,
    {},
    {
      artifacts,
      network: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (input, init) => {
          const url = new URL(input);
          assert.equal(url.origin, "https://gmail.googleapis.com");
          assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
          assert.equal(init?.method ?? "GET", "GET");
          if (url.pathname === "/gmail/v1/users/me/profile")
            return Response.json({ emailAddress: mailbox });
          const message = originals.get(url.pathname);
          assert.ok(
            message && url.searchParams.get("format") === "full",
            "Expected the candidate's exact Gmail message",
          );
          return Response.json(message);
        },
      },
    },
    { providerFor: async () => ({ tokens: async () => ({ access_token: token }) }) },
  );
  const effects = createEffectLedger(prisma);
  const services = { effects, confirmation: createSendConfirmation({ prisma, effects }) };
  const catalog = recruitingCatalog({
    prisma,
    artifacts,
    connector,
    events,
    jobs,
    adapterContext: (call) => adapterContextFor({ prisma })(call.scope, call),
  });
  const person = (name, slug) => ({
    name,
    email: `${slug}-${suffix}@example.test`,
    url: `https://www.linkedin.com/in/${slug}-${suffix}`,
    key: `sourced:linkedin:/in/${slug}-${suffix}`,
  });
  const ari = person(`Ari Hart ${suffix}`, "ari");
  const sam = person(`Sam Nolan ${suffix}`, "sam");
  async function newRole(title, people) {
    const group = await rpc("groups/duplicate", { groupId: home.groupId });
    const text = `Open the ${title} role and register the supplied contacts.`;
    const source = await createThreadMessage(prisma, {
      threadId: group.threadId,
      role: "user",
      blocks: [{ kind: "text", text }],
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
          id: "brief",
          kind: "original_material",
          anchor: { kind: "message", messageId: source.id, locator: "text:0" },
          readState: "read",
          readAt: new Date().toISOString(),
          quote: text,
        },
      ],
    });
    const run = await prisma.run.create({
      data: {
        ...actor,
        botId: home.botId,
        threadId: group.threadId,
        sourceMessageId: source.id,
        status: "running",
        trigger: "user",
      },
    });
    const scope = {
      ...actor,
      botId: home.botId,
      threadId: group.threadId,
      roleId: role.id,
      sessionId: run.id,
      hideVendors: true,
    };
    const { tools } = buildToolSet(await catalog.load(scope, []), { services });
    const invoke = async (name, input) => {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} must be available to this role`);
      const invocationId = randomUUID();
      const result = await tool.execute(
        invocationId,
        tool.prepareArguments?.(input) ?? input,
        () => {},
        scope,
        {
          invocationId,
          operationId: run.id,
          turnId: `fixture-${invocationId}`,
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        { abortSignal: new AbortController().signal },
      );
      return result.details;
    };
    const csv = [
      "Name,Profile,Email",
      ...people.map((p) => [p.name, p.url, p.email].join(",")),
    ].join("\r\n");
    const file = await rpc("artifacts/create", {
      groupId: group.id,
      name: "Contacts.csv",
      mimeType: "text/csv",
      contentBase64: Buffer.from(csv).toString("base64"),
    });
    await invoke("recruiting_research", {
      operation: "import_csv",
      roleId: role.id,
      expectedRoleRevision: role.revision,
      artifactId: file.id,
      mapping: { name: "Name", linkedinUrl: "Profile", email: "Email" },
    });
    return { roleId: role.id, title, groupId: group.id, threadId: group.threadId, invoke };
  }
  const first = await newRole(`Platform Engineering ${suffix}`, [ari, sam]);
  const formerMember = person(`Jules Turner ${suffix}`, "jules");
  const second = await newRole(`Research Engineering ${suffix}`, [ari, formerMember]);
  async function receive(role, p, channel, slug, firstSubmission = true) {
    const value = `@${slug}-${suffix}`;
    const portfolioUrl = `https://materials.example.test/${slug}-${suffix}`;
    const subject = `Application ${slug}-${suffix}`;
    const body = `Here is my current résumé for ${role.title}. My portfolio is ${portfolioUrl}. Please use ${channel} at ${value} for this role.`;
    const id = randomUUID(),
      thread = randomUUID();
    const bytes = Buffer.from(await renderRoleDocumentPdf(`${p.name}\n${subject}\n${role.title}`));
    const receipt = {
      id: `${server.id}:${id}`,
      sourceId: server.id,
      sourceName: server.name,
      providerMessageId: id,
      providerThreadId: thread,
      eaccount: mailbox,
      savedRead: null,
      direction: "received",
      sender: p.email,
      recipients: [mailbox],
      subject,
      body,
      snippet: false,
      receivedFiles: [{ name: filename, mimeType }],
      date: new Date().toISOString(),
      url: null,
    };
    // Observations of earlier provider sends identify the proper conversation even when the same
    // recruiter knows this person through two roles. The fixture performs no send.
    const sentId = randomUUID();
    await projectRecruitingInboxMessages(prisma, me, {
      roleId: role.roleId,
      observedAt: new Date(),
      emails: [
        {
          ...receipt,
          id: `${server.id}:${sentId}`,
          providerMessageId: sentId,
          subject: `Invitation ${slug}`,
          direction: "sent",
          sender: mailbox,
          recipients: [p.email],
          body: `Please send your materials for ${role.title}.`,
          date: new Date(Date.now() - 120000).toISOString(),
          receivedFiles: [],
        },
      ],
    });
    originals.set(`/gmail/v1/users/me/messages/${id}`, {
      id,
      threadId: thread,
      labelIds: ["INBOX"],
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: p.email },
          { name: "To", value: mailbox },
          { name: "Subject", value: subject },
        ],
        parts: [
          {
            partId: "0",
            mimeType: "text/plain",
            body: { size: Buffer.byteLength(body), data: Buffer.from(body).toString("base64url") },
          },
          {
            partId: "1",
            filename,
            mimeType,
            body: { size: bytes.length, data: bytes.toString("base64url") },
          },
        ],
      },
    });
    await admitCandidateArrival({ prisma, events }, me, undefined, server.id, receipt);
    const stored = await prisma.recruitingInboxMessage.findFirstOrThrow({
      where: {
        ...actor,
        roleId: role.roleId,
        sourceId: server.id,
        direction: "received",
        email: { path: ["providerMessageId"], equals: id },
      },
    });
    assert.equal(stored.email.body, body);
    if (firstSubmission) {
      // The original is durable before the agent has classified or filed its materials.
      const before = await rpc("recruiting/notes/materials", {
        roleId: role.roleId,
        candidateKeys: [p.key],
      });
      assert.deepEqual(before, { status: "no_archived_materials", items: [] });
      const beforeView = await context.newPage();
      await beforeView.goto(`/app/g/${role.groupId}?view=results`);
      const beforePanel = await openCandidateMaterialProfile(beforeView, p.name);
      const emptyState = beforePanel.getByText(
        "No email materials are filed for this candidate in this role.",
        { exact: true },
      );
      await expect(emptyState).toBeVisible();
      evidence.beforeFiling.push({
        inboxId: stored.id,
        roleId: role.roleId,
        status: before.status,
        visible: await emptyState.innerText(),
      });
      await beforeView.screenshot({ path: join(dir, `before-filing-${slug}.png`) });
      await beforeView.close();
    }
    const original = { sourceId: server.id, providerMessageId: id };
    const { files } = await role.invoke("recruiting_notes", {
      ...original,
      operation: "read_mail_files",
    });
    assert.equal(files.length, 1);
    assert.equal(files[0].name, filename);
    const materialReceiptIds = [];
    for (const material of [
      {
        category: "resume",
        currentResume: true,
        source: { kind: "attachment", artifactId: files[0].id },
      },
      { category: "portfolio", source: { kind: "url", url: portfolioUrl } },
      {
        category: "contact",
        preferredContact: true,
        channel,
        source: { kind: "text", text: value },
      },
    ]) {
      const saved = await role.invoke("recruiting_notes", {
        ...original,
        operation: "archive_material",
        ownerEmail: p.email,
        ...material,
      });
      assert.equal(saved.inboxId, stored.id);
      assert.equal(saved.candidateKey, p.key);
      assert.ok(saved.materialReceiptId, "Each archived item must be independently identifiable.");
      materialReceiptIds.push(saved.materialReceiptId);
    }
    const reviewed = await role.invoke("recruiting_notes", {
      ...original,
      operation: "resolve_mail_materials",
      suppliedCategories: [], instructionsToAssistant: null,
      outcome: "archived",
      materialReceiptIds,
    });
    assert.equal(reviewed.outcome, "archived");
    assert.deepEqual([...reviewed.materialReceiptIds].sort(), [...materialReceiptIds].sort());
    const profile = await rpc("recruiting/notes/materials", {
      roleId: role.roleId,
      candidateKeys: [p.key],
    });
    const fromOriginal = profile.items.filter((item) => item.inboxId === stored.id);
    assert.deepEqual(fromOriginal.map((item) => item.materialReceiptId).sort(), [...materialReceiptIds].sort());
    evidence.reviewedOriginals.push({ inboxId: stored.id, items: fromOriginal.length, outcome: reviewed.outcome });
    return {
      role,
      p,
      subject,
      body,
      providerMessageId: id,
      inboxId: stored.id,
      fileId: files[0].id,
      expected: {
        resume: { name: filename, bytes },
        portfolioUrl,
        contact: { channel, value },
        subject,
      },
    };
  }
  const wrongRole = await rpc("recruiting/notes/materials", {
    roleId: second.roleId,
    candidateKeys: [sam.key],
  });
  assert.deepEqual(wrongRole, { status: "identity_unresolved", items: [] });
  evidence.crossRoleStatus = wrongRole.status;
  // Simulate a role membership being withdrawn after Results rendered and before the drawer opened.
  const staleView = await context.newPage();
  await staleView.goto(`/app/g/${second.groupId}?view=results`);
  await expect(
    staleView.getByRole("main").getByRole("button", { name: `View ${formerMember.name}`, exact: true }),
  ).toBeVisible();
  await prisma.recruitingCandidate.delete({
    where: {
      roleId_candidateKey: {
        roleId: second.roleId,
        candidateKey: formerMember.key.slice("sourced:".length),
      },
    },
  });
  const [changed, stalePanel] = await Promise.all([
    staleView.waitForResponse(
      (res) => new URL(res.url()).pathname === "/rpc/recruiting/notes/materials",
    ),
    openCandidateMaterialProfile(staleView, formerMember.name),
  ]);
  assert.deepEqual((await changed.json()).json, { status: "identity_unresolved", items: [] });
  const unresolvedState = stalePanel.getByText(
    "We couldn’t match this profile to one candidate in this role.",
    { exact: true },
  );
  await expect(unresolvedState).toBeVisible();
  evidence.unresolvedProfile = {
    roleId: second.roleId,
    visible: await unresolvedState.innerText(),
  };
  await staleView.screenshot({ path: join(dir, "identity-unresolved.png") });
  await staleView.close();
  const cases = [
    await receive(first, ari, "Matrix", "platform-ari"),
    await receive(first, sam, "Signal", "platform-sam"),
    await receive(second, ari, "Telegram", "research-ari"),
  ];
  const inbox = await context.newPage();
  // Each letter is independently reopened in the ordinary account Inbox, including its full body.
  await inbox.goto("/app?view=inbox&role=all");
  for (const c of cases) {
    const thread = inbox
      .getByRole("list", { name: "Email threads" })
      .getByRole("button")
      .filter({ hasText: c.subject });
    await thread.click();
    const article = inbox
      .getByTestId("email-conversation")
      .getByRole("article", { name: c.subject, exact: true });
    const original = article.getByText(c.body, { exact: true });
    const sender = article.locator("dd").filter({ hasText: c.p.email });
    await expect(original).toBeVisible();
    await expect(sender).toHaveText(c.p.email);
    await expect(article.locator("dd").filter({ hasText: mailbox })).toHaveText(mailbox);
    evidence.inbox.push({
      role: c.role.title,
      owner: await sender.innerText(),
      subject: await article.getAttribute("aria-label"),
      body: await original.innerText(),
      providerMessageId: c.providerMessageId,
      inboxId: c.inboxId,
      originalAttachment: {
        name: c.expected.resume.name,
        bytes: c.expected.resume.bytes.length,
        sha256: createHash("sha256").update(c.expected.resume.bytes).digest("hex"),
      },
    });
  }
  await inbox.close();
  const verify = async (c, action, label) => {
    const [res] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/rpc/recruiting/notes/materials" &&
          res.request().postDataJSON()?.json?.roleId === c.role.roleId,
      ),
      action(),
    ]);
    assert.equal(res.status(), 200);
    const request = res.request().postDataJSON().json;
    assert.deepEqual(request.candidateKeys, [c.p.key]);
    const { status, items } = (await res.json()).json;
    assert.equal(status, "available");
    assert.equal(items.length, 3);
    assert.ok(
      items.every(
        (item) =>
          item.inboxId === c.inboxId &&
          item.providerMessageId === c.providerMessageId &&
          item.sourceId === server.id &&
          item.candidateKey === c.p.key,
      ),
    );
    assert.equal(items.find((item) => item.currentResume)?.source.artifactId, c.fileId);
    await expect(
      page
        .getByTestId("recruiting-detail-panel")
        .getByRole("heading", { name: c.p.name, exact: true }),
    ).toBeVisible();
    const [file, observed] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === "/rpc/artifacts/get"),
      readCandidateMaterialProfile(page, c.expected),
    ]);
    assert.equal(file.status(), 200);
    const target = file.request().postDataJSON().json;
    assert.deepEqual(target, { groupId: c.role.groupId, artifactId: c.fileId });
    assert.deepEqual(
      Buffer.from((await file.json()).json.contentBase64, "base64"),
      c.expected.resume.bytes,
    );
    const region = candidateMaterialsRegion(page);
    const source = region.getByRole("link").filter({ hasText: c.subject });
    await expect(source).toHaveCount(1);
    const [mailPage] = await Promise.all([
      context.waitForEvent("page"),
      source.click({ modifiers: ["ControlOrMeta"] }),
    ]);
    const originalArticle = mailPage.getByTestId("email-conversation").getByRole("article", { name: c.subject, exact: true });
    await expect(originalArticle.getByText(c.body, { exact: true })).toBeVisible();
    await expect(originalArticle.locator("dd").filter({ hasText: c.p.email })).toHaveText(c.p.email);
    await mailPage.screenshot({ path: join(dir, `${label}-source.png`) });
    await mailPage.close();
    for (const other of cases.filter((other) => other !== c)) {
      await expect(region).not.toContainText(other.expected.contact.value);
      await expect(region).not.toContainText(other.subject);
    }
    evidence.queries.push({
      action: label,
      roleId: request.roleId,
      candidateKeys: request.candidateKeys,
      inboxId: c.inboxId,
      download: target,
    });
    evidence.profiles.push({
      action: label,
      role: c.role.title,
      owner: c.p.email,
      subject: c.subject,
      ...observed,
    });
    await page.screenshot({ path: join(dir, `${label}.png`) });
  };
  await page.goto(`/app/g/${first.groupId}?view=results`);
  await verify(cases[0], () => openCandidateMaterialProfile(page, ari.name, { filed: true }), "open");
  await verify(cases[0], () => page.reload(), "reload");
  await page
    .getByTestId("recruiting-detail-panel")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await verify(cases[1], () => openCandidateMaterialProfile(page, sam.name, { filed: true }), "switch-person");
  await verify(cases[0], () => openCandidateMaterialProfile(page, ari.name, { filed: true }), "return-to-person");
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page
    .getByRole("navigation", { name: "Role conversations" })
    .getByRole("button")
    .filter({ has: page.getByText(second.title, { exact: true }) })
    .click();
  await page
    .getByRole("navigation", { name: "Recruiting workspace" })
    .getByRole("link", { name: "Candidates", exact: true })
    .click();
  await verify(cases[2], () => openCandidateMaterialProfile(page, ari.name, { filed: true }), "switch-role");
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
  if (queryCounter) {
    await page.goto("/health");
    evidence.readVolume = [];
    for (let n = 1; n <= 20; n++) {
      if (n > 1) await receive(first, ari, "Matrix", `volume-${n}`, false);
      if (![1, 5, 10, 20].includes(n)) continue;
      const { result, statements } = await queryCounter.measure(() =>
        rpc("recruiting/notes/materials", { roleId: first.roleId, candidateKeys: [ari.key] }),
      );
      assert.equal(result.status, "available");
      assert.equal(result.items.length, n * 3);
      assert.ok(statements > 0);
      evidence.readVolume.push({ originals: n, items: result.items.length, statements });
    }
    assert.equal(
      new Set(evidence.readVolume.map((row) => row.statements)).size,
      1,
      "More originals in the same role/mailbox must not add database round trips.",
    );
  }
  const removed = cases[1];
  await rpc("artifacts/remove", { artifactId: removed.fileId });
  const replay = await first.invoke("recruiting_notes", {
    operation: "read_mail_files",
    sourceId: server.id,
    providerMessageId: removed.providerMessageId,
  });
  assert.equal(replay.files.length, 0);
  await page.goto(`/app/g/${first.groupId}?view=results`);
  const removedPanel = await openCandidateMaterialProfile(page, sam.name);
  const removedText = removedPanel.getByText(/Removed from Files/);
  await expect(removedText).toBeVisible();
  const historical = await rpc("recruiting/notes/materials", {
    roleId: first.roleId,
    candidateKeys: [sam.key],
  });
  assert.equal(historical.status, "available"); // The original contact and portfolio still exist.
  const deletedFile = historical.items.find((item) => item.source.kind === "removed_attachment");
  assert.equal(deletedFile?.providerMessageId, removed.providerMessageId);
  assert.equal(deletedFile.currentResume, false);
  assert.equal("artifactId" in deletedFile.source, false);
  assert.ok(historical.items.some((item) => item.preferredContact && item.channel === "Signal"));
  evidence.deletedFile = {
    display: await removedText.innerText(),
    replayFiles: replay.files.length,
    receipt: deletedFile.inboxId,
    currentResume: deletedFile.currentResume,
  };
  await page.screenshot({ path: join(dir, "removed-from-files.png") });
  evidence.passed = true;
  console.log(
    "Three original emails and five candidate profile reads passed in Chromium.",
    join(dir, "material-evidence.json"),
  );
} catch (error) {
  evidence.failure = String(error);
  if (page && !page.isClosed())
    await page.screenshot({ path: join(dir, "failure.png") }).catch(() => {});
  throw error;
} finally {
  queryCounter?.restore();
  await writeFile(join(dir, "material-evidence.json"), JSON.stringify(evidence, null, 2), {
    mode: 0o600,
  });
  await browser?.close();
  await edge.close();
  await app?.stop();
}

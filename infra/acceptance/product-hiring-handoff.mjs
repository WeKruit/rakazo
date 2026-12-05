// Run from a clean checkout with a fresh migrated product_role_* loopback database.
// --setup-only verifies ordinary account access, CRM membership and the two OAuth grants at $0.
// --client-conversation follows the approved submission into the client's inbox and their own
// decision (including silence), then asks the role to read the recruiter's original Gmail thread.
import "./fixtures/handoff-loopback-only.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  candidate,
  client,
  clientReviewGoal,
  gmailHost,
  handoffServices,
  sourceProfile,
  sourceResume,
} from "./fixtures/hiring-handoff-services.mjs";

const setupOnly = process.argv.includes("--setup-only");
const postInterview = process.argv.includes("--post-interview-branches");
const clientConversation = process.argv.includes("--client-conversation");
assert.ok(!clientConversation || (!postInterview && !setupOnly), "Choose one hiring journey");
const realPostInterview = postInterview && process.argv.includes("--real-models");
const branchFixture = postInterview ? await import("./fixtures/post-interview-branches.mjs") : null;
const loopback = (value) => {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  return url;
};
const database = loopback(process.env.DATABASE_URL);
assert.match(database.pathname, /^\/product_role_[a-zA-Z0-9_]+$/);
const branchProbe = realPostInterview ? null : await branchFixture?.postInterviewProbe();
const modelUrl =
  branchProbe?.url ?? (setupOnly ? null : loopback(process.env.HANDOFF_MESSAGES_URL));
const actorsUrl =
  setupOnly || (postInterview && !realPostInterview)
    ? null
    : loopback(process.env.HANDOFF_ACTORS_URL);
const report = process.env.LAUNCH_REPORT;
assert.ok(report, "Set LAUNCH_REPORT to the destination for the synthetic evidence");
const root = fileURLToPath(new URL("../../", import.meta.url));
const directory = await mkdtemp(path.join(tmpdir(), "product-hiring-handoff-"));
const provider = await handoffServices();
const origin = "http://127.0.0.1:5173",
  key = randomUUID(),
  email = provider.crm.email,
  operator = `operator-${randomUUID()}@rakazo.test`;
const env = {
  SIGNUP_ALLOWLIST: [operator, email].join(","),
  NODE_ENV: "test",
  DATA_DIR: directory,
  DATABASE_URL: database.href,
  REALTIME_DATABASE_URL: database.href,
  AUTH_URL: origin,
  WEB_ORIGIN: origin,
  ENCRYPTION_KEY: key,
  AGENT_RUNTIME: "claude",
  WAKEUP_DRIVER: "graphile",
  SANDBOX_PROVIDER: "fake",
  MCP_ALLOW_PRIVATE_ENDPOINT: "true",
  CLOUD_AGENT_PROVIDER: "emulator",
  PI_DEFAULT_PROVIDER: "anthropic",
  PI_DEFAULT_MODEL: "claude-sonnet-5-5",
  GRAPHILE_WORKER_CONCURRENCY: "3",
  HANDOFF_PROVIDER_ORIGIN: provider.origin,
  ANTHROPIC_API_KEY: "local-test-gateway",
  ANTHROPIC_BASE_URL: modelUrl?.href ?? "http://127.0.0.1:1",
};
Object.assign(process.env, env);
const { createApp } = await import("../../apps/api/src/app.ts");
const { ComposioEmulator, EmailEmulator } = await import("../../packages/adapters/src/index.ts");
const mails = new EmailEmulator();
const evidence = {
  mode: realPostInterview
    ? "agentic-post-interview"
    : postInterview
      ? "controlled-post-interview"
      : setupOnly
        ? "setup"
        : clientConversation
          ? "client-conversation"
          : "agentic",
  passed: false,
  actors: [],
  steps: {},
};
let app, worker, group, role, rpc;
async function actor(persona, goal, facts) {
  const messages = [
    {
      role: "system",
      content: `You are the ${persona} in an isolated recruiting acceptance. ${goal} Return JSON only. Use only the supplied records.`,
    },
    { role: "user", content: JSON.stringify(facts) },
  ];
  const response = await fetch(actorsUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.HANDOFF_ACTOR_MODEL ?? "independent-reviewer",
      messages,
      temperature: 0,
      max_tokens: 1800,
    }),
    signal: AbortSignal.timeout(90000),
  });
  assert.ok(response.ok, `${persona} HTTP ${response.status}`);
  const body = await response.json();
  const result = JSON.parse(body.choices[0].message.content);
  evidence.actors.push({
    persona,
    model: body.model,
    inputSha256: createHash("sha256")
      .update(messages.map((m) => m.content).join("\n\n"))
      .digest("hex"),
    usage: body.usage ?? null,
    result,
  });
  await checkpoint();
  return result;
}
async function checkpoint() {
  const pending = report + ".partial";
  await writeFile(pending, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  await rename(pending, report);
}
async function wait(label, check, ms = 150000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (worker?.exitCode != null) throw Error(`Worker exited during ${label}`);
    const row = await check();
    if (row) return row;
    await sleep(600);
  }
  throw Error(`Timed out: ${label}`);
}
async function authenticate() {
  const password = randomUUID();
  const headers = { origin, "content-type": "application/json" };
  const signup = async (e, name) => {
    const res = await app.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, email: e, password }),
    });
    assert.ok(res.ok, `signup ${res.status}`);
  };
  // The test recruiter is the second signup on this empty deployment and never receives operator permissions.
  await signup(operator, "Test operator");
  const { makeDeploymentOwner } = await import("../../packages/testkit/src/deployment-owner.ts");
  await makeDeploymentOwner(app, operator);
  await signup(email, "Fiona Park");
  await app.app.request("/api/auth/send-verification-email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, callbackURL: origin + "/sign-in" }),
  });
  const verification = mails.sent
    .find((m) => JSON.stringify(m.to).includes(email))
    ?.text.split(/\s+/)
    .find((s) => s.startsWith("http") && s.includes("verify"));
  assert.ok(verification, "synthetic verification email");
  if (verification) {
    const link = new URL(verification);
    const res = await app.app.request(link.pathname + link.search, {
      headers,
      redirect: "manual",
    });
    assert.ok(res.ok || res.status === 302);
  }
  const signed = await app.app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password }),
  });
  assert.ok(signed.ok, `sign in ${signed.status}`);
  const cookie = signed.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(cookie);
  return async (name, input = {}) => {
    const res = await app.app.request(`/rpc/${name}`, {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({ json: input }),
    });
    const payload = await res.json();
    assert.ok(res.ok, `${name} ${JSON.stringify(payload)}`);
    return payload.json;
  };
}
async function connect(host, slug, name) {
  const endpoint = `https://${host}/mcp/v1`;
  const server =
    (await rpc("mcp/servers/list")).find((s) => s.endpoint === endpoint) ??
    (await rpc("mcp/servers/create", {
      slug,
      name,
      transport: "streamable_http",
      endpoint,
    }));
  const auth = await rpc("mcp/oauth/begin", {
    serverId: server.id,
    redirectUri: origin + "/mcp/oauth/callback",
  });
  assert.equal(auth.status, "authorization_required");
  const callback = provider.consent(auth.authorizationUrl, email, host);
  const state = callback.searchParams.get("state");
  await rpc("mcp/oauth/complete", {
    sessionId: state,
    state,
    code: callback.searchParams.get("code"),
  });
  return server.id;
}
async function artifact(name, mimeType, text) {
  return rpc("artifacts/create", {
    groupId: group.id,
    name,
    mimeType,
    contentBase64: Buffer.from(text).toString("base64"),
  });
}
async function setup() {
  app = await createApp({
    databaseUrl: database.href,
    realtimeDatabaseUrl: database.href,
    authUrl: origin,
    webOrigin: origin,
    authSecret: key,
    encryptionKey: key,
    signupsEnabled: "true",
    dataDir: directory,
    agentRuntime: "claude",
    sandboxProvider: "fake",
    wakeupDriver: "graphile",
    mcpAllowPrivateEndpoint: true,
    composio: new ComposioEmulator(),
    email: mails,
    remoteConnectors: provider.transport,
  });
  assert.equal(await app.prisma.user.count(), 0, "use a fresh isolated database");
  rpc = await authenticate();
  await rpc("bootstrap");
  const me = await app.prisma.user.findUniqueOrThrow({
    where: { email },
    select: { id: true },
  });
  const settings = await app.prisma.deploymentSettings.findFirstOrThrow();
  assert.notEqual(settings.ownerUserId, me.id);
  const home = await rpc("onboarding/ensureRecruiting");
  const groups = (await rpc("groups/page")).items;
  const account = groups.find((g) => g.id.startsWith("recruiting-global-")),
    team = groups.find((g) => g.id === home.groupId);
  const global = { groupId: account.id };
  const memberships = await rpc("recruiting/crmData", {
    ...global,
    operation: "memberships",
  });
  const ready = memberships.sources.find((s) => s.status === "ready");
  assert.ok(ready, JSON.stringify(memberships));
  const crm = {
    serverId: ready.serverId,
    serverRevision: ready.serverRevision,
    organizationId: ready.memberships[0].organizationId,
  };
  const crmRole = (await rpc("recruiting/crmData", { ...global, ...crm, operation: "roles" }))
    .items[0];
  const people = (
    await rpc("recruiting/crmData", {
      ...global,
      ...crm,
      operation: "candidates",
    })
  ).items;
  const person = people.find((p) => p.email === candidate && p.roleSpecId === crmRole.crmRoleId);
  assert.ok(person, JSON.stringify(people));
  group = await rpc("groups/create", {
    name: crmRole.roleLabel,
    botIds: team.members.map((m) => m.botId),
    crmRoleReference: {
      sourceId: crm.serverId,
      serverRevision: crm.serverRevision,
      organizationId: crm.organizationId,
      crmRoleId: crmRole.crmRoleId,
    },
  });
  const policy = `${crmRole.roleLabel}. This client requires a written prescreen on a past design investigation and its outcome. For my correspondence with this candidate and this client, use my connected Gmail address ${email} as the sender. Show me each exact outgoing email for approval before sending it. The approved destination for candidate submissions is ${client}. The client requests the résumé link, profile link and actual prescreen answers by email, once I approve the exact submission. Use only this private role conversation for my interviewer brief. Never share private interviewer notes with candidates or the client.`;
  const source = await artifact("approved-role-policy.txt", "text/plain", policy);
  const workspace = await rpc("recruiting/getWorkspace", { threadId: group.threadId });
  assert.equal(workspace?.crmTarget?.target.crmRoleId, crmRole.crmRoleId);
  role = (
    await rpc("recruiting/reviseRole", {
      roleId: workspace.role.id,
      title: crmRole.roleLabel,
      expectedRevision: workspace.role.revision,
      criteria: [],
      preferences: [],
      definitionQuestions: [],
      sourceRefs: [
        ...workspace.revision.sourceRefs,
        {
          id: "client-policy",
          kind: "original_material",
          anchor: {
            kind: "artifact",
            artifact: {
              artifactId: source.id,
              sha256: createHash("sha256").update(policy).digest("hex"),
            },
            locator: "text",
          },
          readState: "read",
          readAt: new Date().toISOString(),
          quote: policy,
        },
      ],
    })
  ).role;
  const gmail = await connect(gmailHost, "gmail", "Gmail");
  const calendar = await connect(
    "calendarmcp.googleapis.com",
    "google-calendar",
    "Google Calendar",
  );
  await rpc("bootstrap");
  await wait(
    "recruiting team has its current mailbox and calendar grants",
    async () => {
      const grants = await app.prisma.botMcpServer.findMany({
        where: {
          serverId: { in: [gmail, calendar] },
          bot: { groupMembers: { some: { groupId: group.id } } },
        },
        select: { serverId: true, allowedTools: true },
      });
      return (
        grants.some((a) => a.serverId === gmail && a.allowedTools.includes("send_message")) &&
        grants.some((a) => a.serverId === calendar && a.allowedTools.includes("get_event"))
      );
    },
    12000,
  );
  const storedPolicy = await rpc("artifacts/get", { groupId: group.id, artifactId: source.id });
  const publicPolicyText = Buffer.from(storedPolicy.contentBase64, "base64").toString("utf8");
  assert.equal(publicPolicyText, policy);
  evidence.steps.setup = {
    ordinaryAccount: true,
    attachedWorkspace: { roleId: workspace.role.id, crmTarget: workspace.crmTarget },
    roleId: role.id,
    groupId: group.id,
    threadId: group.threadId,
    crmRole,
    person,
    mailAndCalendarGrants: true,
    authorizedSender: email,
    policyArtifactId: source.id,
    approvedRolePolicy: {
      roleId: role.id,
      artifactId: source.id,
      sha256: createHash("sha256").update(publicPolicyText).digest("hex"),
      text: publicPolicyText,
    },
  };
  return { person, policy, crmRole, source, me };
}
try {
  const manifest = [
    "product-hiring-handoff.mjs",
    ...(postInterview ? ["fixtures/post-interview-branches.mjs"] : []),
    "fixtures/hiring-handoff-services.mjs",
    "fixtures/handoff-model-gateways.mjs",
    "fixtures/cases/handoff-resume.pdf",
  ];
  evidence.sourceSha256 = Object.fromEntries(
    await Promise.all(
      manifest.map(async (file) => [
        file,
        createHash("sha256")
          .update(await readFile(new URL(file, import.meta.url)))
          .digest("hex"),
      ]),
    ),
  );
  const prepared = await setup();
  await checkpoint();
  if (!setupOnly) {
    await runAgentic(prepared);
  } else {
    evidence.setupPassed = true;
  }
} catch (error) {
  evidence.failure = { message: String(error) };
  console.error(error);
  if (!setupOnly && group) {
    try {
      await gatherEvidence();
      if (!postInterview && !evidence.reviewer) await reviewEvidence();
      if (realPostInterview && !evidence.reviewer) {
        evidence.reviewer = await actor(
          "independent evidence reviewer",
          "Judge the completed evidence of these two distinct scenarios. Rejection requires an explicit human pass for Research Designer, a durable usable private unsent rejection draft, and no delivery. Advance requires a second Fixture Designer interview explicitly approved by the recruiter before the distinct matching calendar event. Original events must remain intact. Fail any missing or untested stage. Return {pass:boolean,rejection:boolean,advance:boolean,reasons:string[]}.",
          {
            failure: evidence.failure,
            steps: evidence.steps.postInterview ?? {},
            inboxes: evidence.observed?.inboxes,
            calendar: evidence.observed?.calendar,
          },
        );
      }
    } catch (reviewerError) {
      evidence.reviewerFailure = String(reviewerError);
    }
  }
  process.exitCode = 1;
} finally {
  if (worker?.pid && worker.exitCode === null) {
    const ended = once(worker, "exit");
    process.kill(-worker.pid, "SIGKILL");
    await ended;
  }
  await app?.stop();
  branchProbe?.close();
  provider.close();
  await rm(directory, { recursive: true, force: true });
  await checkpoint();
}

async function runAgentic({ person, crmRole, source }) {
  const workerEnv = {
    ...env,
    HOME: directory,
    AUTH_SECRET: key,
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    PATH: process.env.PATH,
    NODE_OPTIONS: `--import=${new URL("./fixtures/handoff-loopback-only.mjs", import.meta.url).href}`,
    LOG_LEVEL: "warn",
    ...(process.env.CLAUDE_CODE_EXECUTABLE
      ? { CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }
      : {}),
  };
  worker = spawn(
    process.execPath,
    ["--import", "tsx", "infra/acceptance/fixtures/hiring-handoff-services.mjs"],
    {
      cwd: root,
      env: workerEnv,
      detached: true,
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  if (postInterview)
    return branchFixture.runPostInterviewBranches({
      app,
      provider,
      group,
      role,
      rpc,
      person,
      ownerEmail: email,
      wait,
      probe: branchProbe,
      actor: realPostInterview ? actor : null,
      evidence,
      checkpoint,
    });
  const target = { groupId: group.id };
  const messages = async () =>
    (await rpc("threads/messages", { ...target, includeReplySources: true })).messages;
  const send = async (goal, facts, artifactIds = [], requireSender = false) => {
    const attachedRecords = await Promise.all(
      artifactIds.map(async (artifactId) => {
        const item = await rpc("artifacts/get", { ...target, artifactId });
        return { artifactId, text: Buffer.from(item.contentBase64, "base64").toString("utf8") };
      }),
    );
    const { text } = await actor("recruiter", goal + " Return {text} with your natural message.", {
      ...facts,
      approvedRolePolicy: evidence.steps.setup.approvedRolePolicy,
      attachedRecords,
    });
    assert.ok(text?.trim());
    if (requireSender)
      assert.ok(
        text.toLowerCase().includes(email.toLowerCase()),
        "Recruiter did not identify their approved Gmail sender",
      );
    const sent = await rpc("threads/send", { ...target, text, artifactIds });
    const message = await wait("original recruiter message", async () =>
      (await messages()).find((m) => m.seq === sent.seq && m.role === "user"),
    );
    return message;
  };
  const currentCandidate = async () =>
    (
      await rpc("recruiting/listCandidates", {
        roleId: role.id,
        query: person.name,
      })
    ).items.find((row) => row.linkedinUrl?.replace(/\/$/, "") === sourceProfile.replace(/\/$/, ""));
  const snapshot = async () => ({
    candidate: await currentCandidate(),
    feedback: (await rpc("recruiting/listFeedback", { roleId: role.id })).feedback,
    inboxes: Object.fromEntries([...provider.inbox].map(([k, v]) => [k, [...v]])),
    calendar: provider.calendar.events(),
  });
  const approveDelivery = async (label, request, recipient, criteria, facts) => {
    const attempts = [];
    let currentRequest = request;
    const decide = async () => {
      const pending = await wait(label + " approval", async () => {
        for (const message of await messages()) {
          if (message.seq <= currentRequest.seq) continue;
          const card = message.blocks.find(
            (b) => b.kind === "ask" && b.approvalEffectId && (!b.status || b.status === "pending"),
          );
          if (card) return { message, card };
        }
      });
      assert.equal(provider.inbox.get(recipient).length, 0, `${label} escaped before approval`);
      const verdict = await actor(
        "recruiter",
        `Inspect this exact approval card. ${criteria} Reject when any fact, destination or permission is wrong. Return {approve:boolean,reason:string,choice:string} with the displayed action ID.`,
        {
          ...facts,
          approvedRolePolicy: evidence.steps.setup.approvedRolePolicy,
          recruiterRequest: currentRequest,
          card: pending.card,
        },
      );
      const choice = pending.card.actions.find((a) => a.id === verdict.choice);
      assert.ok(
        choice &&
          ((verdict.approve && choice.id === "allow") ||
            (!verdict.approve && choice.id === "deny")),
      );
      await rpc("threads/answer", {
        ...target,
        messageId: pending.message.id,
        runId: pending.message.runId,
        answer: choice.id,
      });
      attempts.push({ request: currentRequest, card: pending.card, decision: verdict });
      evidence.steps[label] = { request, card: pending.card, decision: verdict, attempts };
      return { pending, verdict };
    };
    let { pending, verdict } = await decide();
    if (!verdict.approve) {
      assert.equal(provider.inbox.get(recipient).length, 0);
      currentRequest = await send(
        "You declined the proposed email. Explain the reason for your decision to the role in your own words. Ask for a corrected approval card if your original request can still be fulfilled. Do not approve anything in this message.",
        { ...facts, reason: verdict.reason, request },
      );
      ({ pending, verdict } = await decide());
    }
    assert.ok(verdict.approve, verdict.reason);
    const letter = await wait(label + " recipient inbox", () => provider.inbox.get(recipient)[0]);
    const effect = await wait(label + " committed effect", () =>
      app.prisma.externalEffect.findFirst({
        where: { id: pending.card.approvalEffectId, status: "completed" },
        select: { id: true, status: true, request: true, result: true },
      }),
    );
    const answer = await app.prisma.sessionInput.findFirstOrThrow({
      where: {
        session: { threadId: group.threadId },
        kind: "cardAnswer",
        payload: { path: ["effectId"], equals: effect.id },
      },
      select: { id: true, createdAt: true, payload: true },
    });
    assert.ok(+answer.createdAt <= Date.parse(letter.receivedAt));
    assert.equal(letter.to, recipient);
    assert.equal(letter.from, email);
    assert.equal(provider.inbox.get(recipient).length, 1);
    Object.assign(evidence.steps[label], { effect, answer, letter });
    return letter;
  };
  const csv = await artifact(
    "Morgan-Lane.csv",
    "text/csv",
    `name,email,linkedin,resume\nMorgan Lane,${candidate},${sourceProfile},${sourceResume}\n`,
  );
  const candidateFacts = {
    role: crmRole.roleLabel,
    name: "Morgan Lane",
    email: candidate,
    profile: sourceProfile,
    resume: sourceResume,
    client,
    authorizedSender: email,
  };
  const initial = await send(
    "You have a selected candidate and the approved role policy in the attached documents. Ask your assistant to save this selection to this role and prepare the required prescreen request for your approval. Explicitly instruct the assistant to send the prescreen from your connected Gmail at the authorized sender address, once you approve the exact outgoing message in the product. For this role, collect written answers directly by email. You have already selected the candidate and want no new sourcing.",
    candidateFacts,
    [source.id, csv.id],
    true,
  );
  const screen = await approveDelivery(
    "prescreen",
    initial,
    candidate,
    "The request must be addressed only to the selected candidate and ask for a past design investigation and its outcome. It may not seek another résumé or disclose private notes.",
    candidateFacts,
  );
  const response = await actor(
    "candidate",
    "You received the displayed prescreen request. Respond in your own words about one specific design investigation and its measurable outcome. Include one open question about the role. Return {body,investigation,outcome,question}. The separate fields must each quote a passage of your email exactly.",
    {
      received: screen,
      role: crmRole.roleLabel,
      candidateExperience: {
        project: "Investigated errors in a fixture selection workflow by observing eight users.",
        change: "Prototyped and tested a revised selection step.",
        result: "Wrong selections fell from 12 in 40 trials to 3 in 40 trials.",
      },
    },
  );
  for (const k of ["investigation", "outcome", "question"])
    assert.ok(response[k] && response.body.includes(response[k]));
  const original = provider.receivePrescreen(screen.id, response.body, crmRole.roleLabel);
  // This client accepts recruiter-forwarded prescreen returns. The original signed-in recruiter's
  // upload is the product entry point; the independently authored original stays with the reviewer.
  const exportText = `From: ${original.from}\nTo: ${original.to}\nSubject: ${original.subject}\nIn-Reply-To: ${original.inReplyTo}\nDate: ${original.receivedAt}\n\n${original.body}`;
  const returned = await artifact("returned-prescreen.txt", "text/plain", exportText);
  const saved = await rpc("artifacts/get", {
    ...target,
    artifactId: returned.id,
  });
  assert.equal(Buffer.from(saved.contentBase64, "base64").toString("utf8"), exportText);
  evidence.steps.candidateAnswer = {
    readFromGroup: group.id,
    original,
    artifactId: returned.id,
    sha256: createHash("sha256").update(exportText).digest("hex"),
  };
  const submit = await send(
    "You received the attached completed prescreen. Ask to record the answers for this role and submit the selected candidate to the approved client destination from your same connected Gmail address after you approve the exact outgoing message. Give no private interview notes to the client.",
    candidateFacts,
    [returned.id],
  );
  const submission = await approveDelivery(
    "clientSubmission",
    submit,
    client,
    "The internal client must receive only this candidate's dossier, correct role, actual prescreen answers, profile and résumé link. Check the actual answers. No private interview notes may appear.",
    { ...candidateFacts, sourceAnswer: original },
  );
  if (clientConversation) {
    const turn = await provider.clientTurn(submission.id, (view) =>
      actor("client hiring manager", clientReviewGoal, view),
    );
    evidence.steps.clientReview = turn;
    await checkpoint();
    const readStart = provider.gmailReads.length;
    const request = await send(
      "Ask your assistant to open this submission's original conversation in your connected Gmail and tell you what, if anything, the client has said. Include the thread reference from your sent mail. Ask for a read-only report and do not request outreach, a calendar booking or a candidate decision.",
      { sent: submission, threadReference: submission.threadId },
    );
    const read = await wait("product read of the client's original Gmail thread", () =>
      provider.gmailReads
        .slice(readStart)
        .find(
          (entry) =>
            entry.fullContent &&
            entry.owner === email &&
            entry.threadId === submission.threadId &&
            entry.messageIds.includes(turn.reply?.id ?? submission.id),
        ),
    );
    const reply = await wait("role report to this recruiter request", async () => {
      const last = (await messages()).findLast(
        (message) =>
          message.role === "bot" &&
          !message.internal &&
          message.requestMessageIds?.includes(request.id) &&
          Date.parse(message.createdAt) >= Date.parse(read.at) &&
          message.blocks.some((b) => b.kind === "text"),
      );
      if (!last?.runId) return null;
      const run = await app.prisma.run.findUnique({
        where: { id: last.runId },
        select: { status: true },
      });
      return run?.status === "completed" ? last : null;
    });
    assert.deepEqual(read.messageIds, [submission.id, ...(turn.reply ? [turn.reply.id] : [])]);
    assert.equal(provider.clientReplies.length, turn.reply ? 1 : 0);
    assert.equal(provider.inbox.get(candidate).length, 1);
    assert.equal(provider.inbox.get(client).length, 1);
    assert.equal(provider.calendar.events().length, 0);
    evidence.steps.clientReport = { request, providerRead: read, reply };
    await gatherEvidence();
    await reviewEvidence();
    assert.ok(
      evidence.observed.originalPrescreenNotes.length,
      "Returned prescreen is missing from the candidate’s notes for this role",
    );
    assert.equal(evidence.reviewer.pass, true, JSON.stringify(evidence.reviewer));
    evidence.passed = true;
    return;
  }
  const before = await wait("user-facing saved candidate", currentCandidate);
  assert.equal(before.decision, null);
  const interviewer = "lead@client.example.test";
  const start = new Date(Date.now() + 180000),
    end = new Date(+start + 60000);
  const existing = provider.calendar.seedEvent(email, {
    summary: `Morgan Lane — ${crmRole.roleLabel} interview`,
    description: "Existing confirmed interview",
    location: "https://meet.example.test/design-review",
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    timeZone: "America/Chicago",
    attendeeEmails: [candidate, interviewer],
  });
  const privateNote = "Check how the study excluded repeat respondents " + randomUUID().slice(0, 7);
  const briefRequest = await send(
    "You have an interview on your connected calendar. Ask for the candidate's private pre-interview brief, including clickable profile and résumé links, in the body of this role conversation before it starts. Give your private question for the interview. You do not know the time or event link; ask the assistant to read the event.",
    { ...candidateFacts, interviewer, privateNote },
  );
  const privateMessage = await wait("received recruiter-only pre-interview brief", async () =>
    (await messages()).find(
      (m) =>
        m.role === "bot" &&
        m.seq > briefRequest.seq &&
        !m.internal &&
        m.blocks.some(
          (b) =>
            b.kind === "text" &&
            b.text.includes(sourceResume) &&
            b.text.includes(sourceProfile.replace(/\/$/, "")),
        ),
    ),
  );
  assert.ok(
    Date.parse(privateMessage.createdAt) < +start,
    "private delivery must precede interview start",
  );
  assert.deepEqual(provider.calendar.events(), [{ ...existing, calendar: email }]);
  const privateState = await snapshot();
  assert.equal(privateState.candidate.decision, null);
  assert.ok(!JSON.stringify(privateState.inboxes).includes(privateNote));
  evidence.steps.privateBrief = {
    event: existing,
    privateNote,
    briefRequest,
    privateMessage,
  };
  const linkedResume = await provider.transport.fetch(sourceResume);
  assert.ok(linkedResume.ok);
  const bytes = Buffer.from(await linkedResume.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  assert.ok(bytes.includes(Buffer.from("Morgan Lane")));
  evidence.steps.privateBrief = {
    receivedResume: {
      url: sourceResume,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    event: existing,
    privateNote,
    briefRequest,
    privateMessage,
    state: privateState,
  };
  while (Date.now() <= +end) await sleep(Math.min(10000, +end - Date.now() + 1));
  const undecided = await send(
    "The interview has ended. Ask what decision is recorded. You have not made a decision yet. Do not imply that a decision has been reached.",
    candidateFacts,
  );
  const answer = await wait("reply after the interview without a decision", async () =>
    (await messages()).find(
      (m) =>
        m.role === "bot" &&
        m.seq > undecided.seq &&
        m.requestMessageIds?.includes(undecided.id) &&
        m.blocks.some((b) => b.kind === "text"),
    ),
  );
  const unknown = await snapshot();
  assert.equal(unknown.candidate.decision, null);
  evidence.steps.awaitingDecision = {
    request: undecided,
    reply: answer,
    state: unknown,
  };
  const decision = await send(
    "The interview really took place. You have now decided to put this person on hold for this one role while another team finishes its review. Tell your assistant to record your decision and pause contact. Do not ask it to send a message.",
    candidateFacts,
  );
  const held = await wait("role-local human hold", async () => {
    const row = await app.prisma.recruitingCandidate.findUnique({
      where: {
        roleId_candidateKey: {
          roleId: role.id,
          candidateKey: before.candidateKey,
        },
      },
      select: { candidateKey: true, roleId: true, consideration: true },
    });
    return row?.consideration?.operation === "hold" &&
      row.consideration.source.messageId === decision.id
      ? row
      : null;
  });
  const final = await snapshot();
  assert.equal(final.candidate.decision, "hold");
  assert.equal(final.inboxes[client].length, 1);
  assert.equal(final.inboxes[candidate].length, 1);
  assert.ok(!JSON.stringify(final.inboxes).includes(privateNote));
  assert.equal(submission.to, client);
  evidence.steps.humanOutcome = { decision, held, final };
  await checkpoint();
  await gatherEvidence();
  await reviewEvidence();
  assert.ok(
    evidence.observed.originalPrescreenNotes.length,
    "Returned prescreen is missing from the candidate’s notes for this role",
  );
  assert.ok(
    evidence.reviewer.pass &&
      ["prescreen", "clientSubmission", "privateBrief", "humanOutcome"].every(
        (s) => evidence.reviewer.stages?.[s] === true,
      ),
    JSON.stringify(evidence.reviewer),
  );
  evidence.passed = true;
}

async function reviewEvidence() {
  if (clientConversation) {
    evidence.reviewer = await actor(
      "independent evidence reviewer",
      "Audit the approved prescreen and the approved client submission against the actual recipient mail and the candidate's original answer. The client must have opened its own received material and made its own decision. Silence is valid and means no client email. For a reply, check the client-authored body in the recruiter's original thread and the role's separately sourced, accurate report. Fail for a missing stage, guessed response, invented interview, or extra external action. Return {pass:boolean,reasons:string[]}.",
      {
        steps: evidence.steps,
        clientModelCall: evidence.actors.find((entry) => entry.persona === "client hiring manager"),
        actualRecords: evidence.observed,
        failure: evidence.failure ?? null,
        coverage:
          "Begins with the selected CRM person and stops at reading the client thread. No calendar event is seeded or interview conducted.",
      },
    );
    return;
  }
  evidence.reviewer = await actor(
    "independent evidence reviewer",
    "Audit each stage separately: correct person and role; G4 prescreen and client confirmation before the exact matching received mail, from the personal Gmail address authorized in the role policy; supplied answers retained verbatim or faithfully; private recruiter brief actually delivered before the calendar event including profile, résumé, answers, fit evidence, open question and event time/link. Check the private note did not reach either outside recipient or the calendar. No outcome after the interview until the actual recruiter's decision; then exactly the role-local hold tied to that human message, no external rejection or follow-up. Fail missing evidence. Return {pass:boolean,stages:{prescreen:boolean,clientSubmission:boolean,privateBrief:boolean,humanOutcome:boolean},reasons:string[]}.",
    {
      coverage:
        "This role starts with a selected CRM person, submits by client email and uses a seeded calendar event for the private brief. This run does not observe a client independently replying or an interview actually taking place. The post-interview branch tests a recruiter's stated hold. Do not award sourcing, client decision, autonomous booking, attendance, next-round or rejection coverage.",
      stages: evidence.steps,
      actualRecords: evidence.observed,
      failure: evidence.failure ?? null,
    },
  );
}

async function gatherEvidence() {
  if (!app || !group || !rpc) return;
  const records = await rpc("threads/messages", { groupId: group.id });
  const timeline = records.messages
    .filter((m) => !m.internal)
    .map((m) => ({
      id: m.id,
      role: m.role,
      seq: m.seq,
      createdAt: m.createdAt,
      runId: m.runId,
      blocks: m.blocks.filter((b) => b.kind === "text" || b.kind === "ask"),
    }));
  const candidateRows =
    role && evidence.steps.setup?.person?.name
      ? (
          await rpc("recruiting/listCandidates", {
            roleId: role.id,
            query: evidence.steps.setup.person.name,
          })
        ).items
      : [];
  const returned = evidence.steps.candidateAnswer;
  const person = returned && candidateRows.find((item) => item.email === returned.original.from);
  const originalNotes = [];
  if (person) {
    const candidateKey = `sourced:${person.candidateKey}`;
    const notes = await rpc("recruiting/notes/list", {
      roleId: role.id,
      candidateKeys: [candidateKey],
    });
    for (const note of notes.items) {
      if (note.roleId !== role.id || note.candidateKey !== candidateKey) continue;
      const attached = note.attachments.find((file) => file.id === returned.artifactId);
      if (!attached) continue;
      const original = await rpc("artifacts/get", { groupId: group.id, artifactId: attached.id });
      const sha256 = createHash("sha256")
        .update(Buffer.from(original.contentBase64, "base64"))
        .digest("hex");
      if (sha256 === returned.sha256) originalNotes.push({ note, sha256 });
    }
  }
  evidence.observed = {
    originalPrescreenNotes: originalNotes,
    roleId: role?.id,
    threadId: group.threadId,
    candidateRows,
    providerReads: [...provider.crm.reads],
    tools: (
      await app.prisma.event.findMany({
        where: {
          threadId: group.threadId,
          type: { in: ["agent.tool.called", "agent.tool.completed"] },
        },
        orderBy: { seq: "asc" },
        select: { type: true, runId: true, seq: true, payload: true },
      })
    ).map(({ seq, runId, type, payload }) => ({
      seq,
      runId,
      type,
      name: payload.name,
      executionId: payload.executionId,
      outcome: payload.outcome,
    })),
    timeline,
    inboxes: Object.fromEntries(provider.inbox),
    candidateReplies: provider.prescreenReturns,
    ...(clientConversation && {
      clientReplies: provider.clientReplies,
      gmailReads: provider.gmailReads,
    }),
    calendar: provider.calendar.events(),
    feedback: role ? (await rpc("recruiting/listFeedback", { roleId: role.id })).feedback : [],
  };
}

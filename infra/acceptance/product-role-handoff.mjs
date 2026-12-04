import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Run from the workspace with "node --import tsx infra/acceptance/product-role-handoff.mjs".
// Supply a fully migrated, dedicated, loopback DATABASE_URL named product_role_*.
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
const { createApp } = await import("../../apps/api/src/app.ts");
const { makeDeploymentOwner } = await import("../../packages/testkit/src/deployment-owner.ts");
const { startModelEmulator } = await import("../../packages/testkit/src/model-emulator.ts");
const { ComposioEmulator } = await import("../../packages/adapters/src/index.ts");

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = await mkdtemp(path.join(os.tmpdir(), "product-role-handoff-"));
const origin = "http://127.0.0.1:5173";
const key = randomUUID();
const tag = randomUUID().slice(0, 8);
const text =
  "For Riley Chen, draft a first email using my attached brief. Preserve  two spaces and this line break.\nAsk about their queue migration.";
const choice = "Platform Engineer";
const other = "Data Engineer";
const filename = "riley-brief.txt";
const brief = `Private synthetic file marker ${tag}. The queue was moved to NATS.`;
const final = `Read the brief. Receipt ${tag}.`;
const ack = "The Platform role confirmed the attached brief.";
const ids = { ask: `ask-${tag}`, give: `give-${tag}`, read: `read-${tag}` };
let role, unchosen, artifact;
// Product advertises the saved role titles and IDs on the native delegate_work schema.
function savedRoleId(request, title) {
  const field = request.tools.find((tool) => tool.function.name === "delegate_work")?.function
    .parameters.properties.role_id;
  return field?.enum?.find((id) => field.description.includes(`${id} = ${JSON.stringify(title)}`));
}
const protocol = await startModelEmulator({
  apiKey: "loopback-model-fixture",
  steps: [
    {
      expect(req) {
        const input = JSON.stringify(req.messages);
        assert.ok(input.includes(text.replace("\n", "\\n")));
        for (const saved of [role, unchosen]) {
          assert.equal(
            savedRoleId(req, saved.title),
            saved.id,
            "saved role absent from advertised tool schema",
          );
        }
      },
      response: {
        type: "tool",
        id: ids.ask,
        name: "ask_user",
        arguments: { question: "Which saved role is this for?", options: [other, choice] },
      },
    },
    {
      expect(req) {
        const answered = req.messages.findLast(
          (m) => m.role === "tool" && m.tool_call_id === ids.ask,
        );
        assert.ok(answered, "the selected role must be the result of the original ask_user call");
        assert.ok(JSON.stringify(answered.content).includes(choice));
      },
      response: (req) => ({
        type: "tool",
        id: ids.give,
        name: "delegate_work",
        arguments: { role_id: savedRoleId(req, choice) },
      }),
    },
    {
      expect(req) {
        const current = req.messages
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        for (const fact of [text, choice, artifact.id, filename])
          assert.ok(
            current.includes(fact) || current.includes(fact.replace("\n", "\\n")),
            `missing role input ${fact}`,
          );
      },
      response: () => ({
        type: "tool",
        id: ids.read,
        name: "artifact_read",
        arguments: { artifactId: artifact.id },
      }),
    },
    {
      expect(req) {
        const result = req.messages.findLast((m) => m.role === "tool");
        assert.equal(result?.tool_call_id, ids.read);
        assert.equal(JSON.parse(result.content).text, brief);
      },
      response: { type: "text", text: final },
    },
    {
      expect(req) {
        assert.ok(
          JSON.stringify(req.messages.filter((m) => m.role === "user")).includes(final),
          "missing returned role result",
        );
      },
      response: { type: "text", text: ack },
    },
  ],
});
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
  AGENT_RUNTIME: "pi",
  WAKEUP_DRIVER: "graphile",
  CLOUD_AGENT_PROVIDER: "emulator",
  GRAPHILE_WORKER_CONCURRENCY: "3",
  LOG_LEVEL: "info",
};
async function until(label, read) {
  for (let n = 0; n < 220; n++) {
    const value = await read();
    if (value) return value;
    if (worker?.exitCode != null) throw Error(`Worker exited ${worker.exitCode} during ${label}`);
    await delay(200);
  }
  throw Error(`Timed out waiting for ${label}`);
}
const progress = (x) => console.error(`product role handoff — ${x}`);
try {
  app = await createApp({
    databaseUrl: url.href,
    realtimeDatabaseUrl: url.href,
    authUrl: origin,
    webOrigin: origin,
    dataDir: dir,
    sandboxProvider: "fake",
    agentRuntime: "pi",
    wakeupDriver: "graphile",
    signupsEnabled: "true",
    composio: new ComposioEmulator(),
    encryptionKey: key,
  });
  const isolation = `import net from 'node:net';(${loopbackOnly.toString()})(net)`;
  worker = spawn(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(isolation)}`,
      "--import",
      "tsx",
      "apps/worker/src/index.ts",
    ],
    { cwd: root, env: workerEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [worker.stdout, worker.stderr])
    stream.on("data", (s) => {
      workerLog = (workerLog + String(s)).slice(-14000);
    });
  await until("Graphile worker readiness", () => workerLog.includes("worker ready"));
  progress("independent Graphile worker ready");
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
  const home = await rpc("onboarding/ensureRecruiting");
  await rpc("models/connect", protocol.connection);
  await rpc("bots/update", {
    botId: home.botId,
    modelProvider: protocol.model.provider,
    modelId: protocol.model.id,
  });
  const global = await app.prisma.chatGroup.findFirstOrThrow({
    where: { userId, id: { startsWith: "recruiting-global-" } },
    include: { thread: true },
  });
  async function seedRole(title) {
    const group = await rpc("groups/duplicate", { groupId: home.groupId });
    const material = `Synthetic saved role: ${title}`;
    const evidence = await rpc("artifacts/create", {
      groupId: group.id,
      name: "role.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from(material).toString("base64"),
    });
    const workspace = await rpc("recruiting/createRole", {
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
          anchor: {
            kind: "artifact",
            artifact: {
              artifactId: evidence.id,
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
    return { id: workspace.role.id, threadId: group.threadId, title };
  }
  unchosen = await seedRole(other);
  role = await seedRole(choice);
  artifact = await rpc("artifacts/create", {
    groupId: global.id,
    name: filename,
    mimeType: "text/plain",
    contentBase64: Buffer.from(brief).toString("base64"),
  });
  const sent = await rpc("threads/send", {
    groupId: global.id,
    addressing: "coordinator",
    text,
    artifactIds: [artifact.id],
  });
  const source = await app.prisma.message.findFirstOrThrow({
    where: { threadId: global.thread.id, seq: sent.seq },
  });
  assert.ok(source.blocks.some((b) => b.kind === "text" && b.text === text));
  assert.ok(
    source.blocks.some(
      (b) => b.kind === "file" && b.artifactId === artifact.id && b.name === filename,
    ),
  );
  progress("sent source with attached file to global");
  const card = await until("the original role-choice card", async () => {
    const latest = await app.prisma.message.findMany({
      where: { threadId: global.thread.id, role: "bot" },
      orderBy: { seq: "desc" },
      take: 8,
    });
    return latest.find((m) =>
      m.blocks.some((b) => b.toolCallId === ids.ask && b.actions?.length === 2),
    );
  });
  const picked = card.blocks
    .find((b) => b.toolCallId === ids.ask)
    .actions.find((a) => a.label === choice);
  await rpc("threads/answer", {
    groupId: global.id,
    messageId: card.id,
    runId: card.runId,
    answer: picked.id,
  });
  progress("pressed the persisted Platform choice card");
  await until("coordinator received the role result", async () =>
    (
      await app.prisma.message.findMany({
        where: { threadId: global.thread.id, role: "bot" },
        orderBy: { seq: "desc" },
        take: 8,
      })
    ).find((m) => m.blocks.some((b) => b.text === ack)),
  );
  protocol.assertComplete();
  const jobs = await app.prisma.childJob.findMany({
    where: { userId, parentThreadId: global.thread.id },
  });
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.childThreadId, role.threadId);
  assert.equal(job.status, "completed");
  assert.equal(job.output, final);
  const wrongCount = await app.prisma.childJob.count({
    where: { userId, childThreadId: unchosen.threadId },
  });
  assert.equal(wrongCount, 0);
  const targetRequest = await app.prisma.message.findUniqueOrThrow({
    where: { id: job.messageIds[0] },
  });
  const jobText = targetRequest.blocks.map((b) => b.text ?? "").join("\n");
  for (const fact of [text, choice, filename, artifact.id])
    assert.ok(jobText.includes(fact), `saved receiving request missing ${fact}`);
  const cardReceipt = await app.prisma.sessionInput.findFirstOrThrow({
    where: {
      kind: "cardAnswer",
      session: { threadId: global.thread.id },
      payload: { path: ["toolCallId"], equals: ids.ask },
    },
  });
  assert.ok(cardReceipt.deliveredAt);
  assert.equal(cardReceipt.payload.text, choice);
  assert.equal(cardReceipt.payload.runId, card.runId);
  const toolEvents = await app.prisma.event.findMany({
    where: { threadId: { in: [global.thread.id, role.threadId] }, type: "agent.tool.called" },
  });
  const storedIds = toolEvents.map((e) => e.payload.executionId);
  for (const [id, name, threadId] of [
    [ids.ask, "ask_user", global.thread.id],
    [ids.give, "delegate_work", global.thread.id],
    [ids.read, "artifact_read", role.threadId],
  ]) {
    assert.equal(
      toolEvents.filter(
        (e) => e.threadId === threadId && e.payload.executionId === id && e.payload.name === name,
      ).length,
      1,
      "expected a single tool invocation at its owner",
    );
  }
  const fileEntry = await app.prisma.sessionEntry.findFirstOrThrow({
    where: {
      session: { threadId: role.threadId },
      body: { path: ["message", "toolCallId"], equals: ids.read },
    },
  });
  const fileResult = JSON.parse(fileEntry.body.message.content[0].text);
  assert.equal(fileResult.artifact.id, artifact.id);
  assert.equal(fileResult.text, brief);
  const received = await app.prisma.sessionInput.findFirstOrThrow({
    where: { session: { threadId: role.threadId }, messageId: targetRequest.id },
  });
  assert.ok(received.deliveredAt);
  const parentReturn = await app.prisma.sessionInput.findFirstOrThrow({
    where: {
      session: { threadId: global.thread.id },
      payload: { path: ["wakeKey"], equals: `child-job:${job.id}` },
    },
  });
  assert.ok(parentReturn.deliveredAt);
  assert.ok(parentReturn.payload.text.includes(job.output));
  assert.equal(parentReturn.payload.internal, true);
  const piReturn = await app.prisma.sessionEntry.findFirstOrThrow({
    where: {
      session: { threadId: global.thread.id },
      body: { path: ["message", "rakazoInputId"], equals: parentReturn.id },
    },
  });
  assert.equal(piReturn.body.message.rakazoMessageId, parentReturn.messageId);
  const proof = {
    runtime: "Pi AgentHarness with separate product Graphile worker",
    inference: "loopback scripted model protocol",
    source: { id: source.id, text, artifactId: artifact.id, filename },
    roles: [unchosen, role],
    choice: {
      messageId: card.id,
      runId: card.runId,
      option: picked.label,
      toolCallId: ids.ask,
      answerInputId: cardReceipt.id,
    },
    child: {
      jobId: job.id,
      status: job.status,
      requestMessageId: targetRequest.id,
      deliveredInputId: received.id,
      request: jobText,
      readCallId: ids.read,
      fileEntryId: fileEntry.id,
      fileRead: fileResult.text,
      output: job.output,
    },
    parentReturn: {
      inputId: parentReturn.id,
      piEntryId: piReturn.id,
      returnedText: parentReturn.payload.text,
      reply: ack,
    },
    wrongRoleJobs: wrongCount,
    tools: storedIds,
  };
  console.log(JSON.stringify(proof, null, 2));
} catch (e) {
  if (app) {
    const runs = await app.prisma.run.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { status: true, error: true, threadId: true },
    });
    console.error("recent run states", JSON.stringify(runs));
  }
  console.error(
    "worker log tail",
    workerLog.split("\n").slice(-9).join("\n").replaceAll(url.href, "<database>"),
  );
  try {
    protocol.assertComplete();
  } catch (error) {
    console.error(error.message);
  }
  throw e;
} finally {
  if (worker && worker.exitCode === null && !worker.signalCode) {
    const exited = once(worker, "exit");
    worker.kill("SIGTERM");
    const timer = setTimeout(() => worker.kill("SIGKILL"), 6500);
    timer.unref();
    await exited;
    clearTimeout(timer);
  }
  await app?.stop();
  await protocol.close();
  await rm(dir, { recursive: true, force: true });
}

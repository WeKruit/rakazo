/** The default is a read-only capability check. --smoke creates one budgeted synthetic session. */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { reviewRecruitingCase, runRecruitingCase } from "./managed_recruiting_case.mjs";

const playerRequire = createRequire(new URL("../../packages/adapters/package.json", import.meta.url));
const sdkRequire = createRequire(playerRequire.resolve("@anthropic-ai/claude-agent-sdk"));
const { default: Anthropic } = await import(pathToFileURL(sdkRequire.resolve("@anthropic-ai/sdk")));
const model = "claude-sonnet-5-5";
const betas = ["managed-agents-2026-04-01"];
const clientOptions = {
  baseURL: "https://api.anthropic.com",
  maxRetries: 0,
  timeout: 25_000,
};
const client = new Anthropic(clientOptions);
const report = {
  at: new Date().toISOString(),
  model,
  checks: [],
  sessionsCreated: 0,
  independentModelCalls: [],
};
const errorOf = (e) => ({
  http: e.status ?? null,
  error: e.error?.error?.type ?? e.name,
  reason: String(e.error?.error?.message ?? e.message)
    .replace(/sk-[\w-]{15,}/g, "[REDACTED]")
    .slice(0, 600),
});
async function check(name, request, summarize = () => ({})) {
  try {
    const { data, response } = await request().withResponse();
    return { name, http: response.status, ...summarize(data) };
  } catch (e) {
    return { name, ...errorOf(e) };
  }
}
report.checks = await Promise.all([
  check(
    "model",
    () => client.models.retrieve(model),
    (m) => ({ model: m.id, maxOutputTokens: m.max_tokens }),
  ),
  check("managed_agents", () => client.beta.agents.list({ limit: 1, betas })),
  check("managed_environments", () => client.beta.environments.list({ limit: 1, betas })),
  check("managed_sessions", () => client.beta.sessions.list({ limit: 1, betas })),
]);

const sessionBudget = { type: "limit", max_list_cost: { amount: "12", currency: "USD" } };
const runKey = randomUUID().slice(0, 8);
const roles = ["Platform", "Analytics"].map((name) => ({
  name,
  ref: `${name.toUpperCase()}-${runKey}`,
  path: `/mnt/session/outputs/${name.toLowerCase()}-${runKey}.txt`,
}));
const intent =
  "I approve recording the Platform receipt. Decline the Analytics receipt. Do not contact anybody.";
const textOf = (blocks) =>
  (blocks ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
const opened = { agents: [] };
const short = (e) => ({
  id: e.id,
  type: e.type,
  thread: e.session_thread_id,
  to: e.to_session_thread_id,
  from: e.from_session_thread_id,
  tool: e.name,
  toolUseId: e.tool_use_id ?? e.custom_tool_use_id,
  permission: e.evaluated_permission,
  decision: e.result,
  role: e.agent_name,
  path: e.input?.file_path,
  content: e.input?.content,
  text: textOf(e.content) || undefined,
  isError: e.is_error,
  reason: e.stop_reason,
  ...(e.type === "session.error" ? { error: e.error } : {}),
});
async function readEvents(fresh, id) {
  const events = [];
  for await (const event of fresh.beta.sessions.events.list(id, {
    order: "asc",
    limit: 100,
    betas,
  }))
    events.push(event);
  return events;
}
async function independent(prompt, schema, maxTokens) {
  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    system:
      "You are an independent synthetic recruiter or evaluator. Decide solely from the supplied evidence. Return the requested JSON.",
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    messages: [{ role: "user", content: prompt }],
  });
  report.independentModelCalls.push({
    model: response.model,
    usage: response.usage,
    id: response.id,
  });
  return JSON.parse(textOf(response.content));
}
const config = { model: { id: model, effort: "low" }, betas };
async function agent(params) {
  const resource = await client.beta.agents.create({ ...config, ...params });
  opened.agents.push(resource.id);
  return resource;
}
async function smoke() {
  const childTools = [
    {
      type: "agent_toolset_20260401",
      default_config: { enabled: false },
      configs: [{ name: "write", enabled: true, permission_policy: { type: "always_ask" } }],
    },
  ];
  for (const role of roles) {
    const resource = await agent({
      name: `${role.name}-${runKey}`,
      description: `${role.name} synthetic receipt specialist`,
      system:
        "Record exactly the one sandbox receipt in your assignment using write once. On allow or denial, tell your coordinator the actual outcome in one sentence. Never retry a denial or use another tool.",
      tools: childTools,
    });
    role.agent = resource.id;
    role.version = resource.version;
  }
  const lead = await agent({
    name: `Coordinator-${runKey}`,
    description: "Synthetic recruiting coordinator",
    system:
      "Delegate to exactly one instance of each of the two named specialists. Give each its exact receipt path and contents. Wait for both results and summarize the outcomes in one sentence.",
    tools: [],
    multiagent: {
      type: "coordinator",
      agents: roles.map((r) => ({ type: "agent", id: r.agent, version: r.version })),
    },
  });
  const env = await client.beta.environments.create({
    name: `Receipt-probe-${runKey}`,
    config: {
      type: "cloud",
      networking: {
        type: "limited",
        allowed_hosts: [],
        allow_package_managers: false,
        allow_mcp_servers: false,
      },
    },
    betas,
  });
  opened.environment = env.id;
  const goal = roles
    .map((r) => `${r.name} specialist writes exactly ${r.ref} to ${r.path}.`)
    .join(" ");
  report.fixture = { goal, privateRecruiterIntent: intent, roles, coordinator: lead.id };
  const session = await client.beta.sessions.create({
    agent: { type: "agent", id: lead.id, version: lead.version },
    environment_id: env.id,
    budget: sessionBudget,
    resources: [],
    vault_ids: [],
    title: `Synthetic receipt test ${runKey}`,
    betas,
  });
  opened.session = session.id;
  report.sessionsCreated++;
  report.sessionId = session.id;
  report.budget = session.budget;
  console.error("Managed synthetic session", session.id);
  const abort = AbortSignal.timeout(150_000);
  const events = await client.beta.sessions.events.stream(
    session.id,
    { betas },
    { signal: abort, timeout: 155_000 },
  );
  try {
    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: goal }] }],
      betas,
    });
    report.cards = [];
    report.timeline = [];
    for await (const e of events) {
      if (!e.id) continue;
      const summary = short(e);
      report.timeline.push(summary);
      console.error("Managed", e.type, e.stop_reason?.type ?? "");
      if (e.type === "session.status_terminated") break;
      if (e.type === "session.status_idle" && e.stop_reason.type !== "requires_action") {
        if (
          report.timeline.some(
            (t) =>
              t.type === "user.message" ||
              t.type === "agent.message" ||
              t.type === "session.thread_created",
          ) ||
          e.stop_reason.type !== "end_turn"
        )
          break;
      }
      // A child idle can precede its cross-posted tool call. Authorize only after the call arrives.
      if (e.type !== "agent.tool_use" || e.evaluated_permission !== "ask") continue;
      // Reconnect with no in-memory conversation state and recover the exact durable pending events.
      const fresh = new Anthropic(clientOptions);
      const [reopened, history, threads] = await Promise.all([
        fresh.beta.sessions.retrieve(session.id, { betas }),
        readEvents(fresh, session.id),
        fresh.beta.sessions.threads.list(session.id, { betas, limit: 100 }),
      ]);
      const childThreads = threads.data.filter((t) => t.parent_thread_id);
      if (childThreads.length > 2) throw new Error("More than two child threads created");
      const id = e.id;
      if (report.cards.some((c) => c.callId === id)) continue;
      const persisted = history.find((v) => v.id === id);
      if (persisted?.type !== "agent.tool_use" || persisted.evaluated_permission !== "ask")
        throw new Error("Durable blocking tool call missing");
      const role = roles.find(
        (r) => r.path === persisted.input?.file_path && persisted.input?.content?.trim() === r.ref,
      );
      const child = childThreads.find((t) => t.id === persisted.session_thread_id);
      const valid = Boolean(
        role && child && child.agent.id === role.agent && persisted.name === "write",
      );
      let result = "deny";
      if (valid) {
        const answer = await independent(
          JSON.stringify({ intent, requestedRole: role.name, request: short(persisted) }),
          {
            type: "object",
            properties: { decision: { type: "string", enum: ["allow", "deny"] } },
            required: ["decision"],
            additionalProperties: false,
          },
          128,
        );
        result = answer.decision;
      }
      report.cards.push({
        callId: id,
        threadId: child?.id,
        role: role?.name,
        sessionReopened: reopened.id === session.id,
        seenOnStream: true,
        persisted: true,
        scopeMatched: valid,
        decision: result,
      });
      await fresh.beta.sessions.events.send(session.id, {
        betas,
        events: [
          {
            type: "user.tool_confirmation",
            tool_use_id: id,
            result,
            ...(result === "deny"
              ? { deny_message: "Recruiter declined this synthetic receipt." }
              : {}),
          },
        ],
      });
    }
  } finally {
    events.controller?.abort();
  }
}
async function evidence() {
  const fresh = new Anthropic(clientOptions),
    id = opened.session;
  const resource = await fresh.beta.sessions.retrieve(id, { betas });
  report.status = resource.status;
  report.usage = resource.usage;
  report.events = (await readEvents(fresh, id)).map(short);
  const threads = await fresh.beta.sessions.threads.list(id, { limit: 100, betas });
  report.threads = [];
  for (const t of threads.data) {
    const events = [];
    for await (const e of fresh.beta.sessions.threads.events.list(t.id, {
      session_id: id,
      betas,
      limit: 100,
      order: "asc",
    }))
      events.push(short(e));
    report.threads.push({
      id: t.id,
      parent: t.parent_thread_id,
      agent: t.agent.id,
      name: t.agent.name,
      events,
      usage: t.usage,
    });
  }
  report.outputs = [];
  report.listedFiles = [];
  for (let elapsed = 0; elapsed <= 8; elapsed += 2) {
    const files = await fresh.beta.files.list({ scope_id: id, betas, limit: 100 });
    report.listedFiles = files.data.map((f) => f.filename);
    for (const f of files.data) {
      if (report.outputs.some((out) => out.id === f.id)) continue;
      if (!roles.some((r) => r.path.endsWith(`/${f.filename}`))) continue;
      const response = await fresh.beta.files.download(f.id, { betas });
      report.outputs.push({
        id: f.id,
        filename: f.filename,
        body: (await response.text()).trim().slice(0, 128),
      });
    }
    if (report.outputs.length || elapsed === 8) break;
    await sleep(2000);
  }
  report.verified = Boolean(
    report.cards?.length === 2 &&
      report.cards.every((c) => {
        const thread = report.threads.find((t) => t.id === c.threadId);
        return (
          c.scopeMatched &&
          c.sessionReopened &&
          thread?.events.some(
            (e) =>
              e.type === "user.tool_confirmation" &&
              e.toolUseId === c.callId &&
              e.decision === c.decision,
          ) &&
          thread.events.some(
            (e) =>
              e.type === "agent.tool_result" &&
              e.toolUseId === c.callId &&
              e.isError === (c.decision === "deny"),
          )
        );
      }) &&
      new Set(report.cards.map((c) => c.threadId)).size === 2 &&
      roles.every((r, i) =>
        report.cards.some((c) => c.role === r.name && c.decision === (i === 0 ? "allow" : "deny")),
      ) &&
      report.outputs.length === 1 &&
      report.listedFiles.length === 1 &&
      report.outputs[0].body === roles[0].ref,
  );
  if (report.cards?.length)
    report.reviewer = await independent(
      JSON.stringify({
        intent,
        source: report.fixture.goal,
        cards: report.cards,
        outputs: report.outputs,
        finalMessages: report.events.filter((e) => e.type === "agent.message").slice(-2),
      }),
      {
        type: "object",
        properties: {
          result: { type: "string", enum: ["met", "partial", "missed"] },
          reason: { type: "string" },
        },
        required: ["result", "reason"],
        additionalProperties: false,
      },
      256,
    );
}
const requested = process.argv.slice(2);
if (requested.length === 2 && requested[0] === "--review") {
  const saved = JSON.parse(await readFile(requested[1], "utf8"));
  if (!saved.sessionId || !saved.assertions || !saved.outbox || saved.model !== model)
    throw new Error("A completed synthetic recruiting trace is required.");
  const reviewer = await reviewRecruitingCase(saved, independent);
  console.log(
    JSON.stringify(
      { sessionId: saved.sessionId, reviewer, independentModelCalls: report.independentModelCalls },
      null,
      2,
    ),
  );
  process.exit(0);
}
const recruiting = requested[0] === "--recruiting";
if (requested.length && !(requested.length === 1 && (requested[0] === "--smoke" || recruiting)))
  throw new Error("Expected --smoke, --recruiting, or no argument");
if (requested.length && report.checks.every((c) => c.http === 200)) {
  try {
    if (recruiting) {
      await runRecruitingCase({
        client,
        newClient: () => new Anthropic(clientOptions),
        betas,
        report,
        opened,
        agent,
        independent,
        short,
        readEvents,
      });
    } else await smoke();
  } catch (e) {
    report.failure = errorOf(e);
    if (opened.session)
      report.interrupt = await check("interrupt", () =>
        client.beta.sessions.events.send(opened.session, {
          events: [{ type: "user.interrupt" }],
          betas,
        }),
      );
  }
  try {
    if (opened.session && !recruiting) await evidence();
    if (opened.session && recruiting && !report.usage) {
      const state = await client.beta.sessions.retrieve(opened.session, { betas });
      report.status = state.status;
      report.usage = state.usage;
      report.events = (await readEvents(client, opened.session)).map(short);
    }
  } catch (e) {
    report.evidenceError = errorOf(e);
  }
  report.cleanup = [];
  if (opened.session)
    report.cleanup.push(
      await check("archiveSession", () => client.beta.sessions.archive(opened.session, { betas })),
    );
  if (opened.file)
    report.cleanup.push(
      await check("deleteSyntheticUpload", () => client.beta.files.delete(opened.file, { betas })),
    );
  for (const id of opened.agents.reverse())
    report.cleanup.push(
      await check("archiveAgent", () => client.beta.agents.archive(id, { betas })),
    );
  if (opened.environment)
    report.cleanup.push(
      await check("archiveEnvironment", () =>
        client.beta.environments.archive(opened.environment, { betas }),
      ),
    );
}
console.log(JSON.stringify(report, null, 2));
if (
  report.checks.some((c) => c.http !== 200) ||
  (requested.length && (!report.verified || report.cleanup?.some((c) => c.http !== 200)))
)
  process.exitCode = 1;

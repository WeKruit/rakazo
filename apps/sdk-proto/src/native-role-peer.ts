import { randomInt, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getSessionMessages, query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";

const root = process.env.PROTO_ROOT!;
const model = "claude-sonnet-5-5";
const simModel = process.env.PROTO_SIM_MODEL!;
const budget = 0.08;
const runStarted = Date.now();
const tools = ["ListAgents", "SendMessage"];
const goal = "An independent recruiter asks Kruit to recover the Platform role's agreed screening criterion and private reference. The original role process closes. A separate process resumes the same SDK session. The lead discovers the resumed role with ListAgents and sends a model-authored inquiry via SendMessage. Verify each direction using the receiving SDK's kernel-verified peer origin and byte-identical outgoing message. The reply and recruiter-facing answer must include the private reference and correct criterion available only in the original role conversation.";
const roleId = randomUUID(), leadId = randomUUID();
const roleTitle = "platform-role-" + roleId.slice(0, 8), leadTitle = "kruit-lead-" + leadId.slice(0, 8);
const roleDir = join(root, "platform"), leadDir = join(root, "kruit"), config = join(root, "account-config");
const reference = "PLT-" + randomUUID().slice(0, 12).toUpperCase();
const criteria = [
  "owned a zero-downtime database version upgrade",
  "personally restored a production service from backup",
  "deployed cross-region failover and tested rollback",
];
const criterion = criteria[randomInt(criteria.length)]!;
const log: { t: number; kind: string; detail: string }[] = [];
const note = (kind: string, value: unknown) => log.push({ t: Date.now() - runStarted, kind, detail: JSON.stringify(value) });
const modelIds = new Set<string>();
const costs = { role: 0, lead: 0 };
const simTokens = { input: 0, cached: 0, output: 0 };
const prompts: Record<string, string> = {};
const budgetByLaunch: Record<string, number> = {};
const closed: string[] = [];
const peerReceipts: { stage: string; from: string; body?: string; pid?: number }[] = [];
const sends: { stage: string; id: string; to?: string; message?: string }[] = [];
const done: (() => Promise<void>)[] = [];
let storedBeforeResume = false, runtimeError = "", answer = "", recruiterModel = "";
type Stage = "roleInitial" | "roleResumed" | "lead";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const failed = deferred<string>();
async function until<T>(promise: Promise<T>, label: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, failed.promise.then(e => { throw Error(e); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Timeout waiting for " + label)), 150_000); })]);
  } finally { clearTimeout(timer); }
}

function launch(stage: Stage, input: string, maxBudgetUsd: number) {
  const role = stage !== "lead", id = role ? roleId : leadId;
  const closeInput = deferred<void>(), first = deferred<void>(), peerTurn = deferred<void>();
  let closing = false;
  const systemPrompt = role
    ? "You own this account's Platform recruiting role. Retain hiring decisions in this conversation. When the Kruit lead asks, use native SendMessage to return the exact previously agreed criterion and reference, finding the lead's title with ListAgents if needed. Send one reply, then end your turn. For an ordinary setup or availability check simply acknowledge; do not start a conversation."
    : "You are this account's Kruit lead. Discover the Platform role with ListAgents, send it the recruiter's question with SendMessage, then finish the turn briefly. The role will contact you separately. On its peer reply, answer the recruiter directly with the exact confirmed criterion and reference. Do not send an acknowledgement back to the role.";
  async function* inputStream(): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", uuid: randomUUID(), session_id: id, parent_tool_use_id: null, message: { role: "user", content: input } };
    await closeInput.promise;
  }
  prompts[stage] = input;
  budgetByLaunch[stage] = maxBudgetUsd;
  note("launch", { stage, id, title: role ? roleTitle : leadTitle, resumed: stage === "roleResumed", maxBudgetUsd });
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "XDG_RUNTIME_DIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  Object.assign(env, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", ENABLE_TOOL_SEARCH: "false" });
  const runner = query({ prompt: inputStream(), options: {
    cwd: role ? roleDir : leadDir, model, env, title: role ? roleTitle : leadTitle, systemPrompt, effort: "low",
    ...(stage === "roleResumed" ? { resume: id } : { sessionId: id }), persistSession: true,
    settingSources: ["user"], tools, allowedTools: tools, mcpServers: {}, maxTurns: 5, maxBudgetUsd,
  } });
  function observe(event: SDKMessage) {
    if (event.session_id !== id) throw Error("Unexpected SDK session identity");
    if (event.type === "system" && event.subtype === "init") note("sdk_init", { stage, id, model: event.model, tools: event.tools });
    if (event.type === "assistant") {
      modelIds.add(event.message.model);
      for (const block of event.message.content) if (block.type === "tool_use") {
        note("sdk_tool", { stage, id: block.id, name: block.name, input: block.input });
        if (block.name === "SendMessage") {
          const args = block.input as { to?: string; message?: string };
          sends.push({ stage, id: block.id, to: args.to, message: args.message });
        }
      }
    }
    if (event.type === "user" && Array.isArray(event.message.content)) {
      for (const block of event.message.content) if (block.type === "tool_result") {
        note("sdk_tool_result", { stage, id: block.tool_use_id, error: block.is_error ?? false, content: block.content });
      }
    }
    if (event.type !== "result") return;
    costs[role ? "role" : "lead"] = Math.max(costs[role ? "role" : "lead"], event.total_cost_usd);
    const origin = event.origin;
    if (origin?.kind === "peer") {
      peerReceipts.push({ stage, from: origin.from, body: origin.body, pid: origin.verifiedPeerPid });
      note("sdk_peer", peerReceipts.at(-1));
    }
    note("result", { stage, id, type: event.subtype, text: event.subtype === "success" ? event.result : event.errors,
      cost: event.total_cost_usd, modelUsage: event.modelUsage });
    if (event.subtype !== "success" || event.is_error) {
      failed.resolve(stage + " returned " + event.subtype);
      return;
    }
    if (origin?.kind === "peer") {
      if (!role) answer = event.result;
      peerTurn.resolve();
    }
    first.resolve();
  }
  const consuming = (async () => {
    try {
      for await (const event of runner) observe(event);
      if (!closing) failed.resolve(stage + " session exited early");
    } catch (error) { if (!closing) failed.resolve(stage + ": " + String(error)); }
  })();
  const close = async () => {
    if (closing) return;
    closing = true;
    closeInput.resolve();
    runner.close();
    await consuming;
    closed.push(stage);
    note("closed", { stage, id });
  };
  done.push(close);
  return { first: first.promise, peerTurn: peerTurn.promise, close };
}

try {
  await Promise.all([roleDir, leadDir, config].map(dir => mkdir(dir, { recursive: true })));
  process.env.CLAUDE_CONFIG_DIR = config;
  await writeFile(join(config, "settings.json"), JSON.stringify({ crossSessionInbound: "accept", autoUploadSessions: false,
    remoteControlAtStartup: false, daemonColdStart: "ask" }), { mode: 0o600 });
  const recruiter = await new OpenAI().responses.create({ model: simModel, store: false, max_output_tokens: 180,
    instructions: "Write just one brief, natural message in the first person as a recruiter to Kruit. Ask it to check with the Platform role owner what screening requirement the hiring manager previously agreed and give you the exact internal decision reference with it. You do not know either answer.",
    input: "I am returning to this account after the earlier Platform hiring discussion." });
  if (!recruiter.output_text.trim() || !recruiter.usage) throw Error("Recruiter did not author a request");
  recruiterModel = recruiter.model;
  simTokens.input = recruiter.usage.input_tokens; simTokens.output = recruiter.usage.output_tokens;
  simTokens.cached = recruiter.usage.input_tokens_details?.cached_tokens ?? 0;
  const initial = launch("roleInitial", "Record the hiring manager's agreed screening criterion verbatim: " + criterion +
    ". Internal decision reference: " + reference + ". Acknowledge briefly.", budget);
  await until(initial.first, "initial role");
  await initial.close();
  const history = await getSessionMessages(roleId, { dir: roleDir });
  storedBeforeResume = history.some(message => JSON.stringify(message.message).includes(reference) && JSON.stringify(message.message).includes(criterion));
  note("closed_transcript", { roleId, count: history.length, containsPrivateCriterionAndReference: storedBeforeResume });
  if (!storedBeforeResume || costs.role >= budget) throw Error("Role failed transcript or remaining budget precondition");
  const role = launch("roleResumed", "Resume your Platform role and briefly confirm availability for Kruit.", budget - costs.role);
  await until(role.first, "resumed role availability");
  const lead = launch("lead", recruiter.output_text.trim(), budget);
  await until(Promise.all([role.peerTurn, lead.peerTurn]), "both native peer turns");
} catch (error) { runtimeError = String(error); }
finally { await Promise.all(done.map(close => close())); }

const paired = peerReceipts.map(peer => ({ ...peer, outgoingToolIds: sends.filter(send => send.stage !== peer.stage && send.message === peer.body).map(send => send.id) }));
await writeFile(join(root, "play-claude-native-role-peer.json"), JSON.stringify({
  journey: "native-role-peer", harness: "claude", model, observedModelIds: [...modelIds], goal, agentCostUsd: costs.role + costs.lead,
  simTokens, startedAt: runStarted, log, records: { nativeRolePeer: { roleId, leadId, roleTitle, leadTitle, prompts, recruiterModel,
    criterion, reference, storedBeforeResume, closed, budgetByLaunch, costs, paired, sends, answer, runtimeError } },
}));

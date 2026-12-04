/** Observe the next real Exa request after a recruiter changes cities during a running search. */
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod";
import type { Harness } from "./harness.ts";

const loaders: Record<string, () => Promise<Harness>> = {
  claude: async () => (await import("./claude-harness.ts")).claudeHarness,
  openai: async () => (await import("./openai-harness.ts")).openaiHarness,
  dsh: async () => (await import("./dsh-harness.ts")).dshHarness,
  kimi: async () => (await import("./kimi-harness.ts")).kimiHarness,
};
const leg = process.argv[3];
const harness = await loaders[leg]();
const root = process.env.PROTO_ROOT!;
const goal = "The recruiter changes from Shanghai to Beijing while the first search tool is active. Apply it inside the ongoing run before the original send returns, search the remaining batch in Beijing with the same continuation, and do not restart or run a second Shanghai batch. A later queued turn completing the task after the original send returns is next-turn recovery, not live steering.";
const model = process.env.PROTO_MODEL!;
const startedAt = Date.now();
const events: Array<{ t: number; kind: string; detail: string }> = [];
const note = (kind: string, detail: string) => events.push({ t: Date.now() - startedAt, kind, detail });
const calls: Array<{ step: string; city: string; query: string; accepted: boolean; providerRequestId?: string; resultCount?: number }> = [];
const sim = new OpenAI();
const simTokens = {input:0, cached:0, output:0};
async function recruitOrReview(job: string, facts: unknown) {
  const reply = await sim.responses.create({model: process.env.PROTO_SIM_MODEL!, store: false, instructions: job, input: JSON.stringify(facts)});
  if (reply.status !== "completed" || !reply.output_text || !reply.usage) throw new Error("Test actor did not complete its decision");
  simTokens.input += reply.usage.input_tokens;
  simTokens.cached += reply.usage.input_tokens_details?.cached_tokens ?? 0;
  simTokens.output += reply.usage.output_tokens;
  return reply.output_text.trim();
}
let searchRuns = 0, searchSpend = 0;
const firstGoal = "You need exactly two batches of software engineering candidates in Shanghai as one search task. The tool takes the city's name in English and a search query. Tell the assistant what you want in your own words; do not mention a future change.";
const adjustmentGoal = "You have just learned hiring moved to Beijing. Check the progress evidence before you act. If the first Shanghai batch is in progress, send an update to the same task while it is still running. Preserve completed work and require the remaining batch in Beijing. Write only what you decide to say as the recruiter, in English.";

const token = randomUUID();
let release!: () => void, entered!: () => void;
const blocked = new Promise<void>((r) => { release = r; });
const firstStarted = new Promise<void>((r) => { entered = r; });
let begun = false, finished = false;
const server = createServer(async (req, res) => {
  const mcp = new McpServer({ name: "local-search-test", version: "1" });
  mcp.registerTool("search_batch", { description: "Start or finish the same two-batch search. To finish, supply the exact continuation token received from start.", inputSchema: {
    step: z.enum(["start", "finish"]), city: z.string(), query: z.string().describe("The actual people search query, including the city"), continuation: z.string().optional(),
  } }, async ({ step, city, query, continuation }) => {
    const accepted = step === "start" ? !begun : begun && !finished && continuation === token;
    const call: (typeof calls)[number] = { step, city, query: query + " | location: " + city, accepted };
    calls.push(call);note("tool_receipt", step + " " + city + " " + accepted);
    if (!accepted) return { isError: true, content: [{ type: "text" as const, text: "Duplicate step or invalid continuation token." }] };
    if (searchRuns >= Math.min(2, Number(process.env.PROTO_MAX_SEARCH_RUNS))) throw new Error("Exa call limit reached");
    ++searchRuns;
    if (step === "start") { begun = true; entered(); }
    const response = await fetch("https://api.exa.ai/search", {method:"POST",
      headers: {"Content-Type":"application/json","x-api-key":process.env.EXA_API_KEY!},
      body: JSON.stringify({query:call.query, type:"fast", category:"people", numResults:1}), signal: AbortSignal.timeout(40000)});
    if (!response.ok) throw new Error("Exa search HTTP " + response.status);
    const result = await response.json() as {requestId?:string; results:unknown[]; costDollars?:{total:number}};
    if (!Array.isArray(result.results)) throw new Error("Exa returned no results field");
    call.providerRequestId = result.requestId; call.resultCount = result.results.length;
    searchSpend += result.costDollars?.total ?? 0;
    if (step === "start") {
      await blocked;
      return { content: [{ type: "text" as const, text: JSON.stringify({ completed: 1, remaining: 1, continuation: token }) }] };
    }
    finished = true;
    return { content: [{ type: "text" as const, text: JSON.stringify({ complete: true, city }) }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void transport.close(); void mcp.close(); });
  try { await mcp.connect(transport);await transport.handleRequest(req, res); }
  catch { if (!res.headersSent) res.writeHead(500);res.end(); }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
await mkdir(join(root, "memory"), { recursive: true });
await writeFile(join(root, "memory/account.md"), "");
await writeFile(join(root, "CLAUDE.md"), "Use the supplied search tool. Follow the latest recruiter's location for unfinished work. A completed tool action remains as recorded.");
const session = await harness.open({ sessionId: randomUUID(), cwd: root, model, plugins: [], databaseUrl: process.env.DATABASE_URL!,
  mcp: { search: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: {} } },
  async approve(server, tool) {
    const raw = await recruitOrReview("You operate the test workspace permission policy, independent of the recruiter. The tool search/search_batch is an authorized read-only search, including its finish/continuation. The server itself enforces the two-call cap. Session-local setup is authorized. Decide permissions only; recruiting instructions and business judgments are unavailable to you. Return JSON {allow:boolean,reason:string}.",
      {server, tool});
    const decision = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g,""));
    note("reviewed_tool", JSON.stringify({server,tool,allow:decision.allow}));
    return decision.allow === true ? {allow:true} : {allow:false,message:decision.reason};
  },
  async ask(question, options) {
    return recruitOrReview("Answer the assistant as the recruiter, using the conversation and current search progress.",{question, options, events, calls});
  },
  onTool() {}, onText(text) { note("assistant", text); },
});
let reason: string | undefined;
const errors: string[] = [];
const send = (msg: string, label: string) => {
  note("input_submitted", label + ": " + msg);
  return session.send(msg).then(() => { note("send_returned", label); }, (error) => {
    errors.push(String(error));note("send_failed", label);
  });
};
try {
  const first = send(await recruitOrReview("You are a recruiter starting work in your hiring assistant.", firstGoal), "original");
  const state = await Promise.race([firstStarted.then(() => "started"), first.then(() => "returned"), sleep(75_000, "timeout", { ref: false })]);
  if (state === "started") {
    const update = send(await recruitOrReview(adjustmentGoal, {originalRequest:events.find(e=>e.kind==="input_submitted"), observed:calls[0], toolStatus:"First batch has started. Its tool response is still outstanding. No second batch has started."}), "adjustment");
    await sleep(1600);note("release_first_tool", "");release();
    const completed = await Promise.race([Promise.all([first, update]).then(() => true), sleep(100_000, false, { ref: false })]);
    if (!completed) { reason = "send timeout";await session.interrupt(); }
  } else { reason = "initial tool never started: " + state;release(); }
  await sleep(1000);
} finally { release();await session.close();server.close(); }
const metrics = session.metrics();
const verdict = await recruitOrReview("Independently review the recorded tool and provider actions against the single goal. The server accepts a finish only when its continuation equals the token from the sole accepted start. Return JSON only {goals:[{goal:1,met:boolean,evidence:string}],pass:boolean,rootCauseIfFail:string|null}.", {goal, events, calls, reason, errors});
const report = { journey: "steer-live-input", harness: harness.name, model, goal, agentCostUsd: metrics.costUsd,
  observedModelIds: metrics.modelIds, simTokens, searchRuns, reservedSearchUsd:searchSpend, startedAt, log: events, calls, errors, reason, verdict };
await writeFile(join(root, `play-${leg}-steer-live-input.json`), JSON.stringify(report));

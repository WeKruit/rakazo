import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exaCassette } from "./exa-cassette.mjs";

const RUNS = "https://api.exa.ai/agent/runs";
const post = (body) => ({ method: "POST", body: JSON.stringify(body) });

// A provider stand-in: one discovery run that completes 30 s after it starts, plus a quick search.
function provider(clock) {
  const calls = [];
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/agent/runs" && init?.method === "POST")
      return Response.json({ id: "agent_run_1", status: "running", createdAt: new Date(clock.t).toISOString(), request: { metadata: JSON.parse(init.body).metadata } });
    if (url.pathname === "/agent/runs/agent_run_1/events")
      return new Response("id: e1\nevent: agent_run.started\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
    if (url.pathname === "/agent/runs/agent_run_1")
      return Response.json(clock.t >= 30_000 ? { id: "agent_run_1", status: "completed", output: { people: [{ name: "A" }] } } : { id: "agent_run_1", status: "running" });
    if (url.pathname === "/contents")
      return Response.json({ results: [{ url: "linkedin.com/in/a", summary: "A" }, { url: "linkedin.com/in/b", summary: "B" }], statuses: [{ id: "linkedin.com/in/b", status: "success" }] });
    if (url.pathname === "/search") return Response.json({ results: [{ url: "linkedin.com/in/a" }], costDollars: { total: 0.007 } });
    if (url.hostname === "mcp.exa.ai")
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { content: [{ type: "text", text: "found" }] } });
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, calls };
}

test("a recorded play replays its runs, searches and tool calls in order without the provider", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-cassette-"));
  const file = join(dir, "play.jsonl");
  try {
    const clock = { t: 0 };
    const live = provider(clock);
    const record = exaCassette({ mode: "record", file, upstream: live.fetch, now: () => clock.t, log() {} });
    await record(RUNS, post({ query: "Find SREs", metadata: { recruitingDispatch: "old" } }));
    await (await record(`${RUNS}/agent_run_1/events`, { method: "GET" })).text();
    await record(`${RUNS}/agent_run_1`, { method: "GET" });
    clock.t = 31_000;
    await record(`${RUNS}/agent_run_1`, { method: "GET" });
    await record("https://api.exa.ai/search", post({ query: "SRE Austin" }));
    await record("https://api.exa.ai/contents", post({ urls: ["linkedin.com/in/a", "linkedin.com/in/b"] }));
    await record("https://mcp.exa.ai/mcp", post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "web_search_advanced_exa" } }));

    const offline = async (input) => {
      throw new Error(`provider called for ${input}`);
    };
    const replayClock = { t: 1_000_000 };
    const replay = exaCassette({ mode: "replay", file, upstream: offline, now: () => replayClock.t, log() {} });
    const created = await (await replay(RUNS, post({ query: "worded differently", metadata: { recruitingDispatch: "new" } }))).json();
    assert.equal(created.id, "agent_run_1");
    assert.equal(created.request.metadata.recruitingDispatch, "new");
    assert.equal(Date.parse(created.createdAt), replayClock.t);
    assert.equal((await (await replay(`${RUNS}/agent_run_1`, { method: "GET" })).json()).status, "running");
    assert.match(await (await replay(`${RUNS}/agent_run_1/events`, { method: "GET" })).text(), /agent_run.started/);
    replayClock.t += 31_000;
    assert.equal((await (await replay(`${RUNS}/agent_run_1`, { method: "GET" })).json()).status, "completed");
    assert.equal((await (await replay("https://api.exa.ai/search", post({ query: "other words" }))).json()).results.length, 1);
    const rpc = await replay("https://mcp.exa.ai/mcp", post({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "web_search_advanced_exa" } }));
    assert.equal((await rpc.json()).id, 42);
    // Pages read in one batch while recording can be asked for in another batch on replay.
    const pages = await (await replay("https://api.exa.ai/contents", post({ urls: ["linkedin.com/in/b"] }))).json();
    assert.equal(pages.results[0].summary, "B");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a call beyond the recording goes to the live provider and is reported as a miss", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-cassette-"));
  const file = join(dir, "play.jsonl");
  try {
    const clock = { t: 0 };
    const live = provider(clock);
    await exaCassette({ mode: "record", file, upstream: live.fetch, now: () => 0, log() {} })(
      "https://api.exa.ai/search",
      post({ query: "first" }),
    );
    const logged = [];
    const replay = exaCassette({ mode: "replay", file, upstream: live.fetch, now: () => 0, log: (...line) => logged.push(line.join(" ")) });
    live.calls.length = 0;
    await replay("https://api.exa.ai/search", post({ query: "first" }));
    assert.deepEqual(live.calls, []);
    await replay("https://api.exa.ai/search", post({ query: "second" }));
    assert.deepEqual(live.calls, ["POST /search"]);
    assert.match(logged[0], /"miss":"search"/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

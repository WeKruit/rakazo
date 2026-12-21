import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  admitSearchDispatch,
  admitQuickPeopleSearch,
  boundedSearchBody,
  recordSearchConnectFailure,
  isAcceptanceExaDiscovery,
  reserveAcceptanceSearchTargets,
  startTestModelBudget,
} from "./claude-budget-proxy.mjs";

test("the live quick people request shares deep search slots and refuses extra features", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-quick-"));
  try {
    const request = { category: "people", query: "role", numResults: 3, contents: { text: true } };
    for (const change of [{ type: "deep" }, { category: "company" }, { contents: { summary: true } },
      { contents: { text: true, highlights: true } }, { numResults: -1 }, { numResults: 7 }, { numResults: 0.2 }]) {
      assert.equal(admitQuickPeopleSearch(dir, { ...request, ...change }, 6, true), false);
    }
    assert.equal(admitQuickPeopleSearch(dir, request, 6, false), false);
    assert.equal(admitQuickPeopleSearch(dir, request, 6, true), true);
    assert.ok(admitSearchDispatch(dir, { outputSchema: { properties: { people: { maxItems: 3 } } } }, 6, true));
    assert.equal(admitQuickPeopleSearch(dir, request, 6, true), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the acceptance budget caps metered searches without changing fixed effort or allowing add-ons", () => {
  const source = { query: "a role", budget: { maxCostDollars: 100 } };
  assert.deepEqual(boundedSearchBody(source, 1), { query: "a role", budget: { maxCostDollars: 1 } });
  assert.equal(source.budget.maxCostDollars, 100);
  assert.deepEqual(boundedSearchBody(source, 150), source);
  assert.equal(boundedSearchBody({ effort: "ultra" }, 2).budget.maxCostDollars, 2);
  assert.deepEqual(boundedSearchBody({ effort: "low" }, 1), { effort: "low" });
  for (const body of [null, { effort: "other" }, { dataSources: [{}] }, { budget: { maxEmails: 1 } }])
    assert.equal(boundedSearchBody(body, 1), null);
  assert.equal(boundedSearchBody(source, 0), null);
});

test("the product's buffered MCP discovery works and a paid tool call is never discovery", async () => {
  const url = "https://mcp.exa.ai/mcp";
  const wire = (...methods) =>
    new TextEncoder().encode(
      JSON.stringify(methods.map((method) => ({ jsonrpc: "2.0", id: 1, method }))),
    ).buffer;
  assert.equal(await isAcceptanceExaDiscovery(url, { body: wire("initialize") }), true);
  assert.equal(await isAcceptanceExaDiscovery(url, { body: wire("tools/list") }), true);
  assert.equal(
    await isAcceptanceExaDiscovery(url, { body: wire("tools/list", "tools/call") }),
    false,
  );
  assert.equal(await isAcceptanceExaDiscovery(url, { body: "not JSON" }), false);
});

test("logical dispatch seats survive retries and ambiguous deliveries stay locked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-retry-"));
  const request = (token, n) => ({ metadata: { recruitingDispatch: token }, outputSchema: { properties: { people: { maxItems: n } } } });
  try {
    const first = request("one", 10);
    const admission = admitSearchDispatch(dir, first, 20, true);
    assert.ok(admission.first);
    assert.equal(admitSearchDispatch(dir, first, 20, true), null);
    recordSearchConnectFailure(admission, { cause: { code: "ECONNREFUSED" } });
    assert.equal(admitSearchDispatch(dir, request("one", 3), 20, true), null);
    const retry = admitSearchDispatch(dir, first, 20, false);
    assert.equal(retry.first, false);
    recordSearchConnectFailure(retry, { cause: { code: "ECONNRESET" } });
    assert.equal(admitSearchDispatch(dir, first, 20, true), null);
    assert.ok(admitSearchDispatch(dir, request("two", 10), 20, true));
    assert.equal(admitSearchDispatch(dir, request("three", 1), 20, true), null);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("one target allowance covers every paid call and restart in the round", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-round-"));
  const request = (n) => ({ outputSchema: { properties: { people: { maxItems: n } } } });
  try {
    for (const n of [10, 3, 1, 1, 1]) assert.ok(reserveAcceptanceSearchTargets(dir, request(n), 20));
    assert.equal(reserveAcceptanceSearchTargets(dir, request(5), 20), false);
    assert.equal((await readdir(dir)).length, 16);
    assert.ok(reserveAcceptanceSearchTargets(dir, request(4), 20));
    assert.equal(reserveAcceptanceSearchTargets(dir, request(1), 20), false);
    assert.equal(reserveAcceptanceSearchTargets(dir, {}, 20), false);
    assert.equal(reserveAcceptanceSearchTargets(dir, request(1), 26), false);
    assert.equal((await readdir(dir)).length, 20);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const localFetch = globalThis.fetch;
const body = {
  model: "claude-sonnet-5-5",
  messages: [{ role: "user", content: "test" }],
  max_tokens: 300,
};
const measured = () =>
  Response.json({ model: body.model, usage: { input_tokens: 500, output_tokens: 0 } });
async function until(read) {
  for (let n = 0; n < 500; n++) {
    if (read()) return;
    await delay(5);
  }
  assert.fail("Expected proxy state was never reached");
}
async function proxy(t, limit, upstream) {
  let sent = 0,
    counted = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "api.anthropic.com");
    if (new URL(url).pathname.endsWith("/count_tokens")) {
      counted++;
      return Response.json({ input_tokens: 1000 });
    }
    return upstream(++sent, init);
  });
  const handle = await startTestModelBudget("local-test-only", limit);
  t.after(() => handle.close());
  return {
    ledger: handle.ledger,
    counts: () => ({ sent, counted }),
    post: (extra = {}, signal) =>
      localFetch(`${handle.endpoint}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({ ...body, ...extra }),
        signal,
      }),
  };
}
test("parallel requests wait for real settlement and recheck reservations atomically", async (t) => {
  const first = Promise.withResolvers(),
    second = Promise.withResolvers();
  const f = await proxy(t, 0.007, (n) =>
    n === 1 ? first.promise : n === 2 ? second.promise : measured(),
  );
  const a = f.post();
  await until(() => f.counts().sent === 1);
  const b = f.post();
  const c = f.post();
  await until(() => f.ledger.waiting === 2);
  assert.equal(f.counts().sent, 1);
  first.resolve(measured());
  await until(() => f.counts().sent === 2);
  assert.equal(f.ledger.waiting, 1);
  assert.equal(f.ledger.reservedUsd, 0.005);
  second.resolve(measured());
  for (const res of await Promise.all([a, b, c])) assert.equal(res.status, 200);
  assert.equal(f.ledger.estimatedUsd, 0.003);
  assert.equal(f.ledger.denied, 0);
  assert.equal(f.ledger.reservedUsd, 0);
});
test("genuine over-budget and unknown usage never reach the provider again", async (t) => {
  const first = Promise.withResolvers();
  const f = await proxy(t, 0.007, () => first.promise);
  assert.equal((await f.post({ max_tokens: 1000 })).status, 402);
  const a = f.post();
  await until(() => f.counts().sent === 1);
  const b = f.post();
  await until(() => f.ledger.waiting === 1);
  first.resolve(Response.json({ model: body.model, usage: { input_tokens: 1 } }));
  assert.equal((await a).status, 200);
  assert.equal((await b).status, 402);
  assert.equal(f.ledger.estimatedUsd, 0.005);
  assert.equal(f.ledger.denied, 2);
  assert.equal(f.counts().sent, 1);
});
test("reservation uses the highest applicable input price at each cache-control location", async (t) => {
  const f = await proxy(t, 0.1, () => Response.json({ model: body.model }));
  for (const [patch, usd] of [
    [
      {
        tools: [
          { name: "tool", input_schema: { properties: { cache_control: { type: "string" } } } },
        ],
      },
      0.002,
    ],
    [{ cache_control: { type: "ephemeral" } }, 0.0025],
    [
      { system: [{ type: "text", text: "abc", cache_control: { type: "ephemeral", ttl: "5m" } }] },
      0.0025,
    ],
    [{ tools: [{ name: "tool", cache_control: { type: "ephemeral", ttl: "1h" } }] }, 0.004],
    [
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "abc", cache_control: { type: "ephemeral", ttl: "1h" } },
            ],
          },
        ],
      },
      0.004,
    ],
    [{ cache_control: { type: "ephemeral", ttl: "unknown" } }, 0.004],
    [{ tools: [{ type: "web_search_20250305" }] }, 0.0025],
    [{ tools: [{ type: "unrecognized_provider_tool" }] }, 0.004],
    [
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                content: [
                  { type: "text", text: "ok", cache_control: { type: "ephemeral", ttl: "1h" } },
                ],
              },
            ],
          },
        ],
      },
      0.004,
    ],
  ]) {
    const before = f.ledger.estimatedUsd;
    assert.equal((await f.post({ ...patch, max_tokens: 0 })).status, 200);
    assert(Math.abs(f.ledger.estimatedUsd - before - usd) < 1e-10);
  }
});
test("canceled queued requests release their place and an interrupted billable stream keeps its reserve", async (t) => {
  const started = Promise.withResolvers();
  const f = await proxy(t, 0.007, async (_n, { signal }) => {
    const stream = new ReadableStream({
      start(c) {
        started.resolve(c);
        signal.addEventListener("abort", () => c.error(Error("aborted")), { once: true });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const active = new AbortController(),
    queued = new AbortController();
  const a = f.post({}, active.signal).catch(() => null);
  await started.promise;
  const b = f.post({}, queued.signal);
  await until(() => f.ledger.waiting === 1);
  queued.abort();
  await assert.rejects(b);
  await until(() => f.ledger.waiting === 0);
  active.abort();
  await a;
  await until(() => f.ledger.reservedUsd === 0);
  assert.equal(f.ledger.estimatedUsd, 0.005);
  assert.equal(f.counts().sent, 1);
  assert.equal(f.ledger.denied, 0);
});
test("a final SSE receipt settles actual usage and broken or ambiguous responses retain their reservation", async (t) => {
  const frames = [
    {
      type: "message_start",
      message: {
        model: body.model,
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 400,
          cache_read_input_tokens: 200,
          cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 100 },
        },
      },
    },
    { type: "message_delta", usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
  const sse = (events) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  const f = await proxy(
    t,
    0.08,
    (n) =>
      [
        sse(frames),
        sse(frames.slice(0, -1)),
        sse([...frames.slice(0, -1), { type: "error" }, frames.at(-1)]),
        new Response("slow down", { status: 429 }),
        new Response("unknown", { status: 503 }),
        Response.json({ usage: { input_tokens: -2, output_tokens: 0 } }),
      ][n - 1],
  );
  const options = { cache_control: { type: "ephemeral", ttl: "1h" } },
    paid = 0.00157;
  const charges = [paid, 0.007, 0.007, 0, 0.007, 0.007];
  const statuses = [200, 200, 200, 429, 503, 200];
  for (const [i, charge] of charges.entries()) {
    const before = f.ledger.estimatedUsd;
    const res = await f.post(options);
    await res.text();
    assert.equal(res.status, statuses[i]);
    assert(Math.abs(f.ledger.estimatedUsd - before - charge) < 1e-10);
    assert.equal(f.ledger.reservedUsd, 0);
  }
});

test("a shared-stage model lease requires its enrollment credential before contacting the provider", async () => {
  const gateway = await startTestModelBudget("unused", 1, false, undefined, "test-account-token");
  try {
    const res = await fetch(gateway.endpoint + "/v1/messages", { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    const health = gateway.endpoint + "/lease-health";
    assert.equal((await fetch(health)).status, 401);
    assert.equal((await fetch(health, {headers: {"x-api-key":"test-account-token"}})).status, 204);
    assert.equal((await fetch(health, {headers: {"x-api-key":"foreign-token"}})).status, 401);
    assert.equal(gateway.ledger.requested, 0);
    assert.equal(gateway.ledger.estimatedUsd, 0);
  } finally { gateway.close(); }
});

// ref-11 (12-06): the default rose to 25 people but a hard 20 guard refused every search.
test("a paid test holds up to 25 requested people by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exa-targets-"));
  const ask = (n) => ({ outputSchema: { properties: { people: { maxItems: n } } } });
  try {
    for (const n of [10, 5, 5, 5]) assert.equal(reserveAcceptanceSearchTargets(dir, ask(n)), true);
    assert.equal(reserveAcceptanceSearchTargets(dir, ask(1)), false);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a Tab lease reserves a full context and rejects provider services before forwarding", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    return url.endsWith("/count_tokens") ? Response.json({ input_tokens: 1 }) : measured();
  });
  const key = "loopback-fixture";
  const gateway = await startTestModelBudget("unused", 4, false, undefined, key, { tab: true });
  t.after(() => gateway.close());
  const post = extra => localFetch(gateway.endpoint + "/v1/messages", {
    method: "POST", headers: { "x-api-key": key }, body: JSON.stringify({ ...body, ...extra }),
  });
  for (const extra of [{tools:[{type:"web_search_20250305"}]}, {mcp_servers:[{}]}, {service_tier:"priority"}])
    assert.equal((await post(extra)).status, 400);
  assert.equal(calls, 0);
  assert.equal((await post({})).status, 402);
  assert.equal(gateway.ledger.requested, 0);
  assert.equal(gateway.ledger.denied, 1);
});

test("a bounded profile check is charged once even if the response is lost", async t => {
  const gateway = await startTestModelBudget("unused", 0.012);
  t.after(gateway.close);
  let requests = 0;
  const check = async () => {
    requests++;
    throw new Error("Response lost");
  };
  const url = "https://api.typesafe.ai/v1/systemone";
  const init = { method: "POST" };
  assert.equal((await gateway.profileCheck(check, url + "/other", init)).status, 403);
  await assert.rejects(gateway.profileCheck(check, url, init), /Response lost/);
  assert.equal((await gateway.profileCheck(check, url, init)).status, 402);
  assert.equal(requests, 1);
  assert.equal(gateway.ledger.estimatedUsd, 0.012);
  assert.equal(gateway.ledger.profileChecks, 1);
});

test("a reply check consumes a permanent reservation from the same Tab budget", async () => {
  const gateway = await startTestModelBudget("unused", 0.012, false, undefined, "actor", { tab: true });
  const reserve = (key) => fetch(gateway.endpoint + "/lease-reply-check", {
    method: "POST", headers: { "x-api-key": key },
  }).then(r => r.status);
  try {
    assert.equal(await reserve("different"), 401);
    assert.deepEqual((await Promise.all([reserve("actor"), reserve("actor")])).sort(), [204, 402]);
    assert.equal(gateway.ledger.estimatedUsd, 0.012);
    assert.equal(gateway.ledger.replyChecks, 1);
    assert.equal(gateway.ledger.denied, 1);
    assert.equal(gateway.ledger.requested, 0);
  } finally {
    gateway.close();
  }
});

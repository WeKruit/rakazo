// Model-only test proxy. Reserve the worst-case charge before forwarding so parallel
// product workers share the same authorized test budget. No access token is logged.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { exaCassette } from "./exa-cassette.mjs";

// Integer tenths of a microdollar per token. Convert to dollars only for the public ledger.
const unitsPerDollar = 10_000_000;
// Per model, from platform.claude.com/docs/en/about-claude/pricing (Opus 5.5 is twice Sonnet 5.5).
const RATES = {
  "claude-sonnet-5-5": { input: 20, output: 100, write5m: 25, write1h: 40, read: 1 },
  "claude-opus-5-5": { input: 40, output: 200, write5m: 50, write1h: 80, read: 2 },
};
const tokens = (value) => Number.isSafeInteger(value) && value >= 0;

async function exaRequestJson(input, init) {
  const body = init?.body;
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body))
    return new Response(body).json().catch(() => null);
  if (body === undefined && input instanceof Request)
    return input
      .clone()
      .json()
      .catch(() => null);
  return null;
}

export async function isAcceptanceExaDiscovery(input, init) {
  const rpc = await exaRequestJson(input, init);
  const batch = Array.isArray(rpc) ? rpc : [rpc];
  const discovery = ["initialize", "notifications/initialized", "tools/list", "ping"];
  return batch.length > 0 && batch.every((item) => discovery.includes(item?.method));
}

// A target count bounds volume, not dollars. Fixed research tiers cost at most $1
// without add-ons. Metered tiers accept a smaller ceiling (https://exa.ai/docs/admin/pricing).
export function boundedSearchBody(body, ceiling) {
  if (!body || !Number.isSafeInteger(ceiling) || ceiling < 1 || body.dataSources?.length)
    return null;
  if (Object.keys(body.budget ?? {}).some((key) => key !== "maxCostDollars")) return null;
  if (["minimal", "low", "medium", "high", "xhigh"].includes(body.effort)) return body;
  if (![undefined, "auto", "ultra"].includes(body.effort)) return null;
  const requested = body.budget?.maxCostDollars ?? ceiling;
  if (!Number.isFinite(requested) || requested <= 0) return null;
  return { ...body, budget: { maxCostDollars: Math.min(requested, ceiling) } };
}

// Slots are shared by the entire isolated acceptance round, including restarted workers.
// Every requested person uses a slot even if Exa returns fewer people or the response is lost.
export function reserveAcceptanceSearchTargets(directory, body, limit = 25) {
  return reserveTargets(directory, body?.outputSchema?.properties?.people?.maxItems, limit);
}

// The product races a text-only /search request against the long-running search.
// Admit just that request shape and debit both paths against the same round.
export function admitQuickPeopleSearch(directory, body, limit, mayStart) {
  if (!mayStart || body?.category !== "people" || typeof body.query !== "string" ||
      typeof (body.objective ?? "") !== "string" || body.contents?.text !== true ||
      Object.keys(body.contents).length !== 1 ||
      Object.keys(body).some(key => !["category", "query", "objective", "numResults", "contents"].includes(key)))
    return false;
  return reserveTargets(directory, body.numResults, limit);
}

function reserveTargets(directory, requested, limit) {
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 25 ||
    !Number.isInteger(requested) ||
    requested < 1 ||
    requested > limit
  )
    return false;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const held = [];
  for (let i = 0; i < limit && held.length < requested; i++) {
    const path = join(directory, String(i));
    try {
      closeSync(openSync(path, "wx", 0o600));
      held.push(path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  if (held.length === requested) return true;
  // This request will never be sent. Keep allocations for every request already forwarded.
  for (const path of held) unlinkSync(path);
  return false;
}

// Admit a retry only after a confirmed failure to establish a connection. A lost HTTP
// response leaves the original dispatch locked, including across a worker restart.
export function admitSearchDispatch(directory, body, targetLimit, mayStart) {
  const token = body?.metadata?.recruitingDispatch;
  if (!token) {
    if (!mayStart || !reserveAcceptanceSearchTargets(directory, body, targetLimit)) return null;
    return { first: true };
  }
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const key = join(directory, hash(token));
  const fingerprint = hash(JSON.stringify(body));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const retry = key + ".retry";
  const active = key + ".active";
  try {
    if (readFileSync(retry, "utf8") !== fingerprint) return null;
    unlinkSync(retry);
    return { first: false, active, retry };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!mayStart) return null;
  try {
    writeFileSync(active, fingerprint, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  if (reserveAcceptanceSearchTargets(directory, body, targetLimit)) return { first: true, active, retry };
  unlinkSync(active);
  return null;
}

export function recordSearchConnectFailure(admission, error) {
  if (admission?.retry && ["EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(error?.cause?.code))
    writeFileSync(admission.retry, readFileSync(admission.active), { flag: "wx", mode: 0o600 });
}

// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
function inputRate(body, rate) {
  let highest = rate.input;
  function inspect(block) {
    if (!block || typeof block !== "object") return;
    if (Array.isArray(block)) {
      for (const part of block) inspect(part);
      return;
    }
    const control = block.cache_control;
    if (control != null) {
      const short =
        control.type === "ephemeral" &&
        (control.ttl === undefined || control.ttl === "5m") &&
        Object.keys(control).every((key) => ["type", "ttl", "scope"].includes(key));
      highest = Math.max(highest, short ? rate.write5m : rate.write1h);
    }
    if (Array.isArray(block.content)) inspect(block.content);
  }
  inspect(body);
  inspect(body.system);
  inspect(body.messages);
  inspect(body.tools);
  // A provider-operated tool can cache its own results even without an explicit breakpoint.
  for (const tool of body.tools ?? []) {
    if (!tool.type || tool.type === "custom") continue;
    const knownServerCache = /^(web_search|web_fetch|code_execution)_\d{8}$/.test(tool.type);
    highest = Math.max(highest, knownServerCache ? rate.write5m : rate.write1h);
  }
  return highest;
}

function usageCharge(usage, inputPrice, rate) {
  if (!tokens(usage?.input_tokens) || !tokens(usage.output_tokens)) return null;
  const written = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const short = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  if (![written, read, short, long].every(tokens) || short + long > written) return null;
  if (
    inputPrice > rate.input &&
    (usage.cache_creation_input_tokens == null || usage.cache_read_input_tokens == null)
  )
    return null;
  const unknownWriteRate = inputPrice === rate.write5m ? rate.write5m : rate.write1h;
  return (
    usage.input_tokens * rate.input +
    usage.output_tokens * rate.output +
    read * rate.read +
    short * rate.write5m +
    long * rate.write1h +
    (written - short - long) * unknownWriteRate
  );
}

export async function startTestModelBudget(
  apiKey,
  limitUsd,
  captureProtocol = false,
  observeMessages,
  clientToken,
  { tab = false } = {},
) {
  const limit = Math.floor(limitUsd * unitsPerDollar);
  if (!apiKey || !Number.isSafeInteger(limit) || limit <= 0)
    throw Error("A test model key and a positive budget are required");
  let settled = 0,
    held = 0;
  const waiting = new Set();
  const ledger = {
    ...(tab ? { replyChecks: 0 } : { profileChecks: 0 }),
    requested: 0,
    denied: 0,
    responseModels: {},
    get reservedUsd() {
      return held / unitsPerDollar;
    },
    get estimatedUsd() {
      return settled / unitsPerDollar;
    },
    get waiting() {
      return waiting.size;
    },
  };
  // Checking availability and taking a reservation happen without yielding between the two.
  function admit(amount, signal) {
    return new Promise((resolve) => {
      function check() {
        if (!signal.aborted && settled + amount <= limit && settled + held + amount > limit) return;
        waiting.delete(check);
        signal.removeEventListener("abort", check);
        const allowed = !signal.aborted && settled + amount <= limit;
        if (allowed) held += amount;
        resolve(allowed);
      }
      waiting.add(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  }
  const stop = new AbortController();
  // https://docs.typesafe.ai/models — at most 263k tokens per check at $0.042/M.
  // A lost response is still a billable request.
  function chargeCheck(signal) {
    const amount = 120_000;
    if (signal?.aborted || stop.signal.aborted || settled + held + amount > limit) {
      ledger.denied++;
      return false;
    }
    settled += amount;
    return true;
  }
  const protocolFrames = [];
  const server = createServer(async (req, res) => {
    let phase = "read-request";
    let reserve = null;
    let charge = 0;
    let rate = RATES["claude-sonnet-5-5"];
    const disconnected = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) disconnected.abort();
    });
    const signal = AbortSignal.any([disconnected.signal, stop.signal]);
    try {
      if (clientToken && req.headers["x-api-key"] !== clientToken) {
        res.writeHead(401).end();
        return;
      }
      const path = new URL(req.url, "http://localhost").pathname;
      if (clientToken && req.method === "GET" && path === "/lease-health") {
        if (tab) res.setHeader("x-lease-reply-check", "1");
        res.writeHead(204).end();
        return;
      }
      if (tab && clientToken && req.method === "POST" && path === "/lease-reply-check") {
        if (!chargeCheck(signal)) {
          res.writeHead(402).end();
          return;
        }
        ledger.replyChecks++;
        res.writeHead(204).end();
        return;
      }
      if (req.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(path)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = [];
      for await (const part of req) bytes.push(part);
      const body = JSON.parse(Buffer.concat(bytes).toString());
      if (
        !Object.hasOwn(RATES, body.model) ||
        (tab && (
          body.mcp_servers?.length || body.container || body.context_management?.edits?.length ||
          (body.service_tier && !["auto", "standard_only"].includes(body.service_tier)) ||
          body.tools?.some(tool => tool.type && tool.type !== "custom" &&
            !/^tool_search_tool_(regex|bm25)_\d{8}$/.test(tool.type))
        )) ||
        body.speed === "fast" ||
        (body.inference_geo && body.inference_geo !== "global")
      ) {
        res.writeHead(400).end();
        return;
      }
      const headers = new Headers({
        "x-api-key": apiKey,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      });
      if (req.headers["anthropic-beta"])
        headers.set("anthropic-beta", req.headers["anthropic-beta"]);
      phase = "count-input";
      if (path.endsWith("/count_tokens")) {
        const result = await fetch(`https://api.anthropic.com${path}`, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify(body),
        });
        res
          .writeHead(result.status, { "content-type": "application/json" })
          .end(await result.text());
        return;
      }
      // Input count uses the provider, prior to a billable messages request.
      const {
        model,
        system,
        messages,
        tools,
        tool_choice,
        thinking,
        cache_control,
        output_config,
      } = body;
      const count = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({
          model,
          system,
          messages,
          tools,
          tool_choice,
          thinking,
          cache_control,
          output_config,
        }),
      });
      if (!count.ok) {
        res.writeHead(count.status, { "content-type": "application/json" }).end(await count.text());
        return;
      }
      const { input_tokens: input } = await count.json();
      if (!tokens(input) || !tokens(body.max_tokens))
        throw Error("Provider token count unavailable");
      if (!clientToken) body.max_tokens = Math.min(body.max_tokens, 6000);
      // The token counter is an estimate. In the disposable Tab wave reserve a whole
      // Sonnet context at the highest cache-write price, then settle the actual usage.
      rate = RATES[body.model];
      const inputPrice = tab ? rate.write1h : inputRate(body, rate);
      const amount = (tab ? Math.max(1_048_576, input) : input) * inputPrice + body.max_tokens * rate.output;
      const allowed = await admit(amount, signal);
      if (allowed) reserve = amount;
      if (signal.aborted) return;
      if (!allowed) {
        ledger.denied++;
        res.writeHead(402, { "content-type": "application/json" }).end(
          JSON.stringify({
            type: "error",
            error: { type: "billing_error", message: "Synthetic launch budget reached" },
          }),
        );
        return;
      }
      observeMessages?.(body.messages);
      if (captureProtocol) {
        const frames = body.messages.slice(-5).flatMap((m) =>
          Array.isArray(m.content)
            ? m.content.map((b) => {
                if (b.type === "tool_use") return { role: m.role, name: b.name, id: b.id };
                if (b.type === "tool_result")
                  return {
                    role: m.role,
                    resultFor: b.tool_use_id,
                    isError: b.is_error === true,
                    words: JSON.stringify(b.content).slice(0, 1600),
                  };
                return {
                  role: m.role,
                  words: typeof b.text === "string" ? b.text.slice(-850) : null,
                };
              })
            : [{ role: m.role, words: String(m.content).slice(-850) }],
        );
        protocolFrames.push(frames);
      }
      ledger.requested++;
      // After dispatch even a broken connection can represent paid work.
      charge = reserve;
      phase = "model-request";
      const result = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify(body),
      });
      const responseType = result.headers.get("content-type") ?? "application/json";
      res.writeHead(result.status, { "content-type": responseType });
      if (!result.ok) {
        // Explicit pre-generation rejections are unbilled. A timeout or ambiguous provider
        // failure may follow real work, so its reservation stays charged.
        if ([400, 401, 402, 403, 404, 413, 422, 429].includes(result.status)) charge = 0;
        res.end(await result.text());
        return;
      }
      phase = "model-stream";
      const chunks = [];
      for await (const chunk of Readable.fromWeb(result.body)) {
        chunks.push(chunk);
        res.write(chunk);
      }
      res.end();
      const raw = Buffer.concat(chunks).toString();
      let usage, reportedModel;
      if (responseType.includes("event-stream")) {
        const events = raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => JSON.parse(l.slice(5)));
        const initialMessage = events.find((e) => e.type === "message_start")?.message;
        const initial = initialMessage?.usage;
        reportedModel = initialMessage?.model;
        const final = events.findLast((e) => e.type === "message_delta")?.usage;
        if (
          initial &&
          final &&
          tokens(final.output_tokens) &&
          events.at(-1)?.type === "message_stop" &&
          !events.some((e) => e.type === "error")
        )
          usage = { ...initial, ...final };
      } else {
        const message = JSON.parse(raw);
        usage = message.usage;
        reportedModel = message.model;
      }
      if (reportedModel)
        ledger.responseModels[reportedModel] = (ledger.responseModels[reportedModel] ?? 0) + 1;
      charge = usageCharge(usage, inputPrice, rate) ?? reserve;
    } catch (error) {
      // Log only transport codes. Provider messages and request bodies can contain recruiter data.
      console.warn("test-model-transport", { phase, aborted: signal.aborted, code: error?.cause?.code ?? null });
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      if (reserve !== null) {
        held -= reserve;
        settled += charge;
        for (const check of waiting) check();
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    ledger,
    async profileCheck(upstream, input, init) {
      const request = new Request(input, init);
      if (tab || request.method !== "POST" || request.url !== "https://api.typesafe.ai/v1/systemone")
        return new Response(null, { status: 403 });
      if (!chargeCheck(request.signal)) return new Response(null, { status: 402 });
      ledger.profileChecks++;
      return upstream(request, { redirect: "error" });
    },
    messages: protocolFrames,
    close: () => {
      stop.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}

if (import.meta.main) {
  // The product creates and polls Exa agent runs through its REST API. Count actual
  // provider receipts separately from the model requests and the internal test mailbox.
  const providerFetch = globalThis.fetch;
  // The restored-role release test can only spend for a new request from that role's recruiter.
  const seedRole = process.env.RAKAZO_LAUNCH_RESTORED_ROLE;
  const startedAt = new Date();
  const requireDb = createRequire(new URL("../../../packages/db/package.json", import.meta.url));
  const authDb =
    seedRole &&
    new (requireDb("pg").Pool)({
      connectionString: process.env.INTEGRATION_DATABASE_URL,
    });
  const search = { created: 0, denied: 0, runs: {} };
  // A paid test may request up to 25 people over at most four searches (user decision 2026-12-06).
  const targetLimit = Number(process.env.RAKAZO_LAUNCH_TOTAL_TARGETS ?? 25);
  const costLimit = process.env.RAKAZO_LAUNCH_SEARCH_RUN_USD;
  if (costLimit !== undefined && (!process.env.RAKAZO_LAUNCH_TOTAL_TARGETS ||
      process.env.RAKAZO_EXA_BIG_ASK_RECORD === "1"))
    throw new Error("A per-run ceiling requires bounded search targets");
  const searchRunLimit = Number(process.env.RAKAZO_LAUNCH_SEARCH_RUN_LIMIT ?? 4);
  const targets = "/app/test-report/authorized-exa-targets";
  if (!Number.isInteger(searchRunLimit) || searchRunLimit < 0 || searchRunLimit > 6)
    throw new Error("Choose an acceptance search limit between zero and six provider runs");
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (process.env.RAKAZO_LAUNCH_TOTAL_TARGETS) {
      if (url.hostname === "api.typesafe.ai")
        return process.env.RAKAZO_LAUNCH_PROFILE_JUDGE === "1"
          ? budget.profileCheck(providerFetch, input, init)
          : new Response(null, { status: 403 });
      if (!authDb && costLimit !== undefined && Number.isSafeInteger(Number(costLimit)) &&
          Number(costLimit) >= 1 && process.env.RAKAZO_LAUNCH_QUICK_PEOPLE === "1" &&
          url.href === "https://api.exa.ai/search" && method === "POST") {
        const body = await exaRequestJson(input, init);
        if (!admitQuickPeopleSearch(targets, body, targetLimit, search.created < searchRunLimit)) {
          search.denied++;
          console.log("launch-search-receipt", JSON.stringify(search));
          return Response.json({ message: "Acceptance search limit or unsupported quick search" }, { status: 402 });
        }
        search.created++;
        search.attempts = (search.attempts ?? 0) + 1;
        console.log("launch-search-receipt", JSON.stringify(search));
        const response = await providerFetch(input, { ...init, redirect: "error" });
        const receipt = await response.clone().json().catch(() => null);
        console.log("launch-quick-receipt", JSON.stringify({
          status: response.status, count: receipt?.results?.length, cost: receipt?.costDollars?.total,
        }));
        return response;
      }
      if (url.hostname === "api.exa.ai" && !/^\/agent\/runs(?:\/|$)/.test(url.pathname))
        return Response.json(
          { message: "Only the bounded people-search run is available in this test" },
          { status: 403 },
        );
      if (
        url.hostname === "mcp.exa.ai" &&
        (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "POST"
      ) {
        if (!(await isAcceptanceExaDiscovery(input, init)))
          return Response.json(
            { message: "Paid Exa calls must use the bounded run endpoint" },
            { status: 403 },
          );
      }
    }
    if (url.hostname !== "api.exa.ai" || !url.pathname.startsWith("/agent/runs"))
      return providerFetch(input, init);
    const path = url.pathname.replace(/\/$/, "");
    const creating = method.toUpperCase() === "POST" && path === "/agent/runs";
    if (
      process.env.RAKAZO_LAUNCH_TOTAL_TARGETS &&
      method.toUpperCase() !== "GET" &&
      !creating &&
      !(method.toUpperCase() === "POST" && /^\/agent\/runs\/[^/]+\/cancel$/.test(path))
    )
      return Response.json({ message: "Unknown Exa write in this bounded test" }, { status: 403 });
    let admission;
    // Recording a big-ask play (the 30–60-person test set the maintainer approved 2026-12-08) runs
    // under the product's own spend limits, as those plays do on staging; its replays then cost nothing.
    if (creating && process.env.RAKAZO_EXA_BIG_ASK_RECORD !== "1") {
      let body = await exaRequestJson(input, init);
      if (costLimit !== undefined) {
        body = boundedSearchBody(body, Number(costLimit));
        if (!body)
          return Response.json({ message: "Unbounded search in a budgeted test" }, { status: 402 });
        init = { ...init, body: JSON.stringify(body) };
      }
      if (authDb) {
        const { rows } = await authDb.query(
          `SELECT 1 FROM external_effects e
          CROSS JOIN LATERAL (SELECT e.result->'pendingRecruitingSearch'->'binding' AS b) bound
          JOIN recruiting_search_requests q ON q."roleId"=b->>'roleId' AND q."sourceMessageId"=b->>'requestId'
          JOIN recruiting_roles r ON r.id=q."roleId" JOIN messages m ON m.id=q."sourceMessageId"
          WHERE e.result->'pendingRecruitingSearch'->>'token'=$1 AND e."recruitingExaSource"=true
            AND e.status='executing' AND r.id=$2 AND r."archivedAt" IS NULL AND q.target=1 AND q."afterRound"=2
            AND q."stoppedAt" IS NULL AND m.role='user' AND m."createdAt">=$3
            AND NOT EXISTS (SELECT 1 FROM recruiting_calibration_rounds c
              WHERE c."roleId"=r.id AND c.round<=q."afterRound" AND (b->'candidateKeys') ?| c."candidateKeys")`,
          [body?.metadata?.recruitingDispatch ?? "", seedRole, startedAt],
        );
        if (!rows.length)
          return Response.json(
            { message: "This create lacks the restored recruiter's new one-person request" },
            { status: 402 },
          );
      }
      admission = admitSearchDispatch(targets, body, targetLimit, search.created < searchRunLimit);
      if (!admission) {
        search.denied++;
        console.log("launch-search-receipt", JSON.stringify(search));
        return Response.json(
          { message: "Acceptance search or total target limit reached" },
          { status: 402 },
        );
      }
      if (admission.first) search.created++;
      search.attempts = (search.attempts ?? 0) + 1;
      console.log(
        "launch-search-targets",
        JSON.stringify({
          requested: body.outputSchema.properties.people.maxItems,
          totalRoundLimit: targetLimit,
        }),
      );
    }
    const result = await providerFetch(input, init).catch((error) => {
      recordSearchConnectFailure(admission, error);
      throw error;
    });
    const receipt = await result
      .clone()
      .json()
      .catch(() => null);
    if (receipt?.id) {
      search.runs[receipt.id] = { status: receipt.status, costDollars: receipt.costDollars };
      console.log("launch-search-receipt", JSON.stringify(search));
    }
    return result;
  };
  // One play's paid search answers, recorded or replayed (exa-cassette.mjs); a replayed answer
  // never reaches the provider, so it takes no search allowance.
  if (process.env.RAKAZO_EXA_CASSETTE)
    globalThis.fetch = exaCassette({
      mode: process.env.RAKAZO_EXA_CASSETTE,
      file: process.env.RAKAZO_EXA_CASSETTE_FILE,
      upstream: globalThis.fetch,
    });
  const budget = await startTestModelBudget(
    process.env.ANTHROPIC_API_KEY,
    Number(process.env.RAKAZO_LAUNCH_MODEL_BUDGET_USD),
  );
  process.env.ANTHROPIC_API_KEY = "synthetic-gateway";
  process.env.ANTHROPIC_BASE_URL = budget.endpoint;
  const timer = setInterval(
    () => console.log("launch-model-budget", JSON.stringify(budget.ledger)),
    15_000,
  );
  timer.unref();
  await import("../../../packages/testkit/src/cli/harness.ts");
}

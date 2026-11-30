// Model-only test proxy. Reserve the worst-case charge before forwarding so parallel
// product workers share the same authorized test budget. No access token is logged.
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";

// Integer tenths of a microdollar per token. Convert to dollars only for the public ledger.
const unitsPerDollar = 10_000_000;
const rate = { input: 20, output: 100, write5m: 25, write1h: 40, read: 1 };
const tokens = (value) => Number.isSafeInteger(value) && value >= 0;

// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
function inputRate(body) {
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

function usageCharge(usage, inputPrice) {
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

export async function startTestModelBudget(apiKey, limitUsd, captureProtocol = false) {
  const limit = Math.floor(limitUsd * unitsPerDollar);
  if (!apiKey || !Number.isSafeInteger(limit) || limit <= 0)
    throw Error("A test model key and a positive budget are required");
  let settled = 0,
    held = 0;
  const waiting = new Set();
  const ledger = {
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
  const protocolFrames = [];
  const server = createServer(async (req, res) => {
    let reserve = null;
    let charge = 0;
    const disconnected = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) disconnected.abort();
    });
    const signal = AbortSignal.any([disconnected.signal, stop.signal]);
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (req.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(path)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = [];
      for await (const part of req) bytes.push(part);
      const body = JSON.parse(Buffer.concat(bytes).toString());
      if (
        body.model !== "claude-sonnet-5-5" ||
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
      body.max_tokens = Math.min(body.max_tokens, 6000);
      const inputPrice = inputRate(body);
      const amount = input * inputPrice + body.max_tokens * rate.output;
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
      charge = usageCharge(usage, inputPrice) ?? reserve;
    } catch {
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
  const search = { created: 0, denied: 0, runs: {} };
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname !== "api.exa.ai" || !url.pathname.startsWith("/agent/runs"))
      return providerFetch(input, init);
    const creating = (init?.method ?? "GET") === "POST" && url.pathname === "/agent/runs";
    if (creating && search.created >= 4) {
      search.denied++;
      return Response.json({ message: "Test search budget reached" }, { status: 402 });
    }
    if (creating) search.created++;
    const result = await providerFetch(input, init);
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

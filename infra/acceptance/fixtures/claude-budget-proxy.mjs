// Model-only test proxy. Reserve the worst-case charge before forwarding so parallel
// product workers share the same authorized test budget. No access token is logged.
import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";

export async function startTestModelBudget(apiKey, limitUsd, captureProtocol = false) {
  if (!apiKey || !(limitUsd > 0))
    throw Error("A test model key and a positive budget are required");
  const ledger = { requested: 0, reservedUsd: 0, estimatedUsd: 0, denied: 0, responseModels: {} };
  // Sonnet 5.5 USD per million tokens for the standard global Messages API.
  // https://platform.claude.com/docs/en/about-claude/pricing
  const protocolFrames = [];
  const rate = { input: 2, output: 10, write5m: 2.5, write1h: 4, read: 0.1 };
  const server = createServer(async (req, res) => {
    let reserve = 0,
      measured = false;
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
        const result = await fetch("https://api.anthropic.com" + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        res
          .writeHead(result.status, { "content-type": "application/json" })
          .end(await result.text());
        return;
      }
      // Input count uses the provider, prior to a billable messages request.
      const { model, system, messages, tools, tool_choice, thinking } = body;
      const count = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
        method: "POST",
        headers,
        body: JSON.stringify({ model, system, messages, tools, tool_choice, thinking }),
      });
      if (!count.ok) {
        res.writeHead(count.status, { "content-type": "application/json" }).end(await count.text());
        return;
      }
      const { input_tokens: input } = await count.json();
      if (!Number.isSafeInteger(input) || !Number.isSafeInteger(body.max_tokens))
        throw Error("Provider token count unavailable");
      body.max_tokens = Math.min(body.max_tokens, 6000);
      reserve = (input * rate.write1h + body.max_tokens * rate.output) / 1e6;
      if (ledger.estimatedUsd + ledger.reservedUsd + reserve > limitUsd) {
        reserve = 0;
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
      ledger.reservedUsd += reserve;
      const result = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const responseType = result.headers.get("content-type") ?? "application/json";
      res.writeHead(result.status, { "content-type": responseType });
      if (!result.ok) {
        res.end(await result.text());
        measured = true;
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
          .filter((l) => l.startsWith("data: "))
          .map((l) => JSON.parse(l.slice(6)));
        const initialMessage = events.find((e) => e.type === "message_start")?.message;
        const initial = initialMessage?.usage;
        reportedModel = initialMessage?.model;
        const final = events.findLast((e) => e.type === "message_delta")?.usage;
        usage = initial && final ? { ...initial, ...final } : null;
      } else {
        const message = JSON.parse(raw);
        usage = message.usage;
        reportedModel = message.model;
      }
      if (reportedModel)
        ledger.responseModels[reportedModel] = (ledger.responseModels[reportedModel] ?? 0) + 1;
      if (Number.isSafeInteger(usage?.output_tokens) && Number.isSafeInteger(usage.input_tokens)) {
        const written = usage.cache_creation_input_tokens ?? 0;
        const shortWrites = Math.min(written, usage.cache_creation?.ephemeral_5m_input_tokens ?? 0);
        ledger.estimatedUsd +=
          (usage.input_tokens * rate.input +
            shortWrites * rate.write5m +
            (written - shortWrites) * rate.write1h +
            (usage.cache_read_input_tokens ?? 0) * rate.read +
            usage.output_tokens * rate.output) /
          1e6;
        measured = true;
      }
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      ledger.reservedUsd -= reserve;
      if (!measured) ledger.estimatedUsd += reserve;
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    ledger,
    messages: protocolFrames,
    close: () => server.close(),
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

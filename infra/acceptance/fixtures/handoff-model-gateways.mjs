// The isolated Modal launcher is the only component with real model credentials. Both models
// have disjoint reservations, and the ordinary API, worker and native SDK can only reach loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { startTestModelBudget } from "./claude-budget-proxy.mjs";

export function actorLedger(limitUsd) {
  const limit = Math.floor(limitUsd * 10_000_000);
  let held = 0,
    spent = 0;
  const ledger = {
    requested: 0,
    denied: 0,
    unconfirmed: 0,
    get reservedUsd() {
      return held / 10_000_000;
    },
    get chargedUsd() {
      return spent / 10_000_000;
    },
  };
  function reserve(prompt, max) {
    const amount = (Buffer.byteLength(prompt) + 512) * 20 + max * 100;
    if (!Number.isSafeInteger(amount) || amount + spent + held > limit) {
      ledger.denied++;
      return null;
    }
    held += amount;
    ledger.requested++;
    return (usage) => {
      if (
        !usage ||
        ![
          usage.input_tokens,
          usage.output_tokens,
          usage.input_tokens_details?.cached_tokens ?? 0,
        ].every((x) => Number.isSafeInteger(x) && x >= 0) ||
        usage.input_tokens_details?.cached_tokens > usage.input_tokens
      ) {
        ledger.unconfirmed++;
        return;
      }
      const cached = usage.input_tokens_details?.cached_tokens ?? 0;
      const charge = (usage.input_tokens - cached) * 20 + cached + usage.output_tokens * 100;
      assert.ok(charge <= amount, "Model usage exceeded the worst-case reservation");
      spent += charge;
      held -= amount;
    };
  }
  return { ledger, reserve };
}

if (import.meta.main) {
  const postInterview = process.env.LAUNCH_SCENARIO === "hiring-post-interview";
  assert.ok(postInterview || process.env.LAUNCH_SCENARIO === "hiring-handoff");
  assert.equal(process.env.NODE_ENV, "test");
  const limit = Number(process.env.LAUNCH_MODEL_BUDGET_USD),
    actorsCap = 0.3;
  assert.ok(
    limit > actorsCap && limit <= 2,
    "Hiring handoff model cap must exceed $0.30 and be at most $2.00",
  );
  assert.ok(process.env.OPENAI_API_KEY && process.env.ANTHROPIC_API_KEY);
  const actorModel = "gpt-6.2-sol";
  const product = await startTestModelBudget(process.env.ANTHROPIC_API_KEY, limit - actorsCap);
  const actors = actorLedger(actorsCap),
    receipts = [];
  const abort = new AbortController();
  const server = createServer(async (req, res) => {
    let outstanding;
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/actors");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.model, actorModel);
      const prompt = body.messages.map((m) => m.content).join("\n\n");
      const max = 1200;
      const settle = actors.reserve(prompt, max);
      outstanding = settle;
      if (!settle) {
        res.writeHead(402).end("Actor budget exhausted");
        return;
      }
      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: actorModel,
          store: false,
          reasoning: { effort: "low" },
          max_output_tokens: max,
          input: prompt,
          text: { format: { type: "json_object" } },
        }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(85000)]),
      });
      if (!response.ok) {
        settle();
        outstanding = undefined;
        res.writeHead(response.status).end();
        return;
      }
      const answer = await response.json();
      settle(answer.usage);
      outstanding = undefined;
      const text = answer.output
        ?.flatMap((i) => i.content ?? [])
        .find((part) => part.type === "output_text")?.text;
      receipts.push({
        id: answer.id,
        model: answer.model,
        usage: answer.usage,
        inputSha256: createHash("sha256").update(prompt).digest("hex"),
      });
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          model: answer.model,
          usage: answer.usage,
          choices: [{ message: { content: text } }],
        }),
      );
    } catch (error) {
      if (outstanding) outstanding();
      res.writeHead(500).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const allowed = [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "XDG_RUNTIME_DIR",
    "DATABASE_URL",
    "REALTIME_DATABASE_URL",
    "LAUNCH_REPORT",
    "LOG_LEVEL",
    "CLAUDE_CODE_EXECUTABLE",
  ];
  const env = Object.fromEntries(
    allowed.filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "infra/acceptance/product-hiring-handoff.mjs",
      ...(postInterview ? ["--post-interview-branches", "--real-models"] : []),
    ],
    {
      stdio: "inherit",
      env: {
        ...env,
        HANDOFF_ACTOR_MODEL: actorModel,
        HANDOFF_ACTORS_URL: `http://127.0.0.1:${server.address().port}/actors`,
        HANDOFF_MESSAGES_URL: product.endpoint,
      },
    },
  );
  try {
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
  } finally {
    abort.abort();
    await product.close();
    server.close();
    const data = await readFile(env.LAUNCH_REPORT, "utf8")
      .then(JSON.parse)
      .catch(() => ({
        passed: false,
        failure: { message: "Product exited before writing evidence" },
      }));
    data.modelBilling = {
      limitUsd: limit,
      productLimitUsd: limit - actorsCap,
      actorsLimitUsd: actorsCap,
      product: product.ledger,
      actors: actors.ledger,
      actorReceipts: receipts,
    };
    await writeFile(env.LAUNCH_REPORT, JSON.stringify(data, null, 2), {
      mode: 0o600,
    });
  }
}

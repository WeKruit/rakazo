// Runs inside the shared test container. One loopback gateway and one fixed ceiling per wave.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { startTestModelBudget } from "./claude-budget-proxy.mjs";

const [, , action, lease, argument, email] = process.argv;
assert.equal(process.env.MODAL_ENVIRONMENT, "test");
assert.match(lease ?? "", /^[a-f0-9]{32}$/);
const root = join(process.env.DATA_DIR ?? "/data", "stage-model-acceptance");
const dir = join(root, lease);
const actors = join(root, "actors");
const routeFile = join(dir, "route.json");
const read = async (file) => JSON.parse(await readFile(file, "utf8"));
async function atomic(file, value) {
  const tmp = file + ".next";
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, file);
}

if (action === "start") {
  const cap = Number(argument);
  assert.ok(Number.isFinite(cap) && cap > 0);
  await mkdir(actors, { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 }); // An already-started lease cannot receive a second budget.
  const token = randomBytes(32).toString("hex");
  const gateway = await startTestModelBudget(process.env.ANTHROPIC_API_KEY, cap, false, undefined, token);
  const route = { port: Number(new URL(gateway.endpoint).port), token, started: Date.now() };
  await atomic(routeFile, route);
  let closing = false;
  process.on("SIGTERM", () => { closing = true; });
  const deadline = Date.now() + 45 * 60_000;
  while (!closing && Date.now() < deadline) {
    await atomic(join(dir, "usage.json"), gateway.ledger);
    closing = await readFile(join(dir, "stop"), "utf8").then(() => true, (e) => {
      if (e.code !== "ENOENT") throw e;
      return false;
    });
    if (!closing) await delay(1000);
  }
  // Stop admission first. A pending request retains its full reservation in the final receipt.
  gateway.close();
  await atomic(join(dir, "final.json"), { ...gateway.ledger, cap, closedAt: Date.now() });
} else if (action === "enroll") {
  const route = await read(routeFile);
  assert.ok(Date.now() - route.started < 45 * 60_000);
  assert.match(email ?? "", /^kruit-sim-(?:memory|template-then-send)-\d+-[a-z0-9]+@example\.com$/);
  const { Pool } = createRequire(new URL("../../../packages/db/package.json", import.meta.url))("pg");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    const user = await pool.query('SELECT id FROM "user" WHERE id=$1 AND email=$2 AND "createdAt">=$3',
      [argument, email, new Date(route.started)]);
    assert.equal(user.rowCount, 1, "Only a newly created account in this release can be enrolled");
  } finally { await pool.end(); }
  const id = createHash("sha256").update(argument).digest("hex");
  const target = join(actors, id);
  // Exclusive registration. An existing actor cannot enroll in another release lease.
  // Write completely before publishing it to the SDK.
  await mkdir(target + ".claim", { mode: 0o700 });
  await atomic(target, route);
  console.log("MODEL_ACCOUNT_ENROLLED");
} else if (action === "stop") {
  await writeFile(join(dir, "stop"), "", { mode: 0o600 });
  console.log("MODEL_GATEWAY_CLOSING");
} else if (action === "status") {
  const final = await read(join(dir, "final.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  console.log(JSON.stringify({ final: Boolean(final), ...(final ?? await read(join(dir, "usage.json"))) }));
} else {
  throw Error("Unknown lease operation");
}

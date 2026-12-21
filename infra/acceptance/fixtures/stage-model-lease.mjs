// Runs inside the shared test container. One loopback gateway and one fixed ceiling per wave.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { startTestModelBudget } from "./claude-budget-proxy.mjs";

const [, , action, lease, argument, email, spaceId] = process.argv;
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

function requireFresh(route) {
  const age = Date.now() - route.started;
  assert.ok(Number.isSafeInteger(route.started) && age >= 0 && age < 45 * 60_000);
}

async function healthy(route) {
  if (route.tabCap !== undefined || route.lease !== undefined) {
    assert.ok(route.lease === lease);
    requireFresh(route);
    assert.ok(Number.isFinite(route.tabCap) && route.tabCap > 0 && route.tabCap <= 8);
  }
  assert.ok(Number.isInteger(route.port) && route.port >= 1024 && route.port <= 65535);
  const response = await fetch(`http://127.0.0.1:${route.port}/lease-health`, {
    headers: { "x-api-key": route.token }, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 204, "The enrolled model gateway is unavailable");
  if (route.tabCap !== undefined) assert.ok(response.headers.get("x-lease-reply-check") === "1");
}

const tab = action === "start-tab" || action === "enroll-tab" || action === "verify-tab";
if (action === "start" || action === "start-tab") {
  const cap = Number(argument);
  assert.ok(Number.isFinite(cap) && cap > 0 && (!tab || cap <= 8));
  await mkdir(actors, { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 }); // An already-started lease cannot receive a second budget.
  const token = randomBytes(32).toString("hex");
  const gateway = await startTestModelBudget(process.env.ANTHROPIC_API_KEY, cap, false, undefined, token, { tab });
  const route = { port: Number(new URL(gateway.endpoint).port), token, started: Date.now(), ...(tab ? { tabCap: cap, lease } : {}) };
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
} else if (action === "enroll" || action === "restrict" || action === "verify" || tab) {
  assert.ok(argument && email, "Missing account identity");
  const route = await read(routeFile);
  if (route.tabCap !== undefined && action === "verify") assert.ok(spaceId, "Missing space binding");
  if (route.tabCap !== undefined || action === "verify") await healthy(route);
  requireFresh(route);
  if (tab) {
    assert.ok(route.tabCap > 0 && route.tabCap <= 8 && route.started <= Date.now());
    assert.ok(/^kruit-sim-tab-qa-\d{13}-[a-f0-9]{16}@example\.com$/.test(email ?? ""));
  } else {
    const gate = route.tabCap === undefined
      ? /^kruit-sim-(?:memory|template-then-send)-\d+-[a-z0-9]+@example\.com$/
      : /^kruit-sim-leased-(?:memory|template-then-send)-\d{13}-[a-z0-9]{1,4}@example\.com$/;
    assert.ok(gate.test(email ?? ""), "Wrong account for this lease type");
  }
  const { Pool } = createRequire(new URL("../../../packages/db/package.json", import.meta.url))("pg");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const id = createHash("sha256").update(argument).digest("hex");
  const target = join(actors, id);
  const binding = route.tabCap === undefined ? route : { ...route, actorHash: id };
  const pin = join(target + ".claim", "binding");
  const digest = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  const spacePin = join(target + ".claim", "space");
  const spaceDigest = () => {
    assert.ok(typeof spaceId === "string" && spaceId.length > 0, "Missing space binding");
    return createHash("sha256").update(JSON.stringify([digest, spaceId])).digest("hex");
  };
  async function publish() {
    if (route.tabCap !== undefined) await writeFile(pin, digest, { mode: 0o600, flag: "wx" });
    await atomic(target, binding);
  }
  async function verifyActor() {
    // Compare the same bytes that the worker pins, without printing the credential.
    assert.ok(await readFile(target, "utf8") === JSON.stringify(binding), "Account is outside this lease");
    if (route.tabCap !== undefined) assert.ok(await readFile(pin, "utf8") === digest, "Account binding changed");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const leasedQuick = !tab && route.tabCap !== undefined;
    const user = await client.query(
      'SELECT id FROM "user" WHERE id=$1 AND email=$2 AND "createdAt">=$3 ' +
        (leasedQuick ? "FOR UPDATE" : "FOR SHARE"),
      [argument, email, new Date(route.started)]);
    assert.equal(user.rowCount, 1, "Only a newly created account in this release can be enrolled");
    if (action === "enroll") {
      await mkdir(target + ".claim", { mode: 0o700 });
      await publish();
    } else if (action === "verify" && route.tabCap === undefined) {
      await verifyActor();
    } else {
      if (action !== "enroll-tab")
        await verifyActor();
      if (leasedQuick) {
        // Serialize concurrent FK inserts before taking the membership and service snapshots.
        await client.query('SELECT id FROM spaces WHERE "createdByUserId"=$1 AND id=$2 FOR UPDATE',
          [argument, spaceId]);
      }
      const membership = await client.query(
        `SELECT s.id FROM spaces s JOIN space_members m ON m."spaceId"=s.id AND m."userId"=$1
           WHERE s.id=$2 AND s."createdByUserId"=$1 AND s."isDefault" AND s."deletingAt" IS NULL
             AND m.role='owner' AND NOT EXISTS (SELECT 1 FROM space_members o WHERE o."spaceId"=s.id AND o."userId"<>$1)
             AND NOT EXISTS (SELECT 1 FROM space_members o WHERE o."userId"=$1 AND o."spaceId"<>s.id)
           FOR SHARE OF s,m`, [argument, spaceId]);
      assert.equal(membership.rowCount, 1, "Requires this new account’s own single private space");
      if (leasedQuick) {
        // Leased quick gates only. Profile readers select by endpoint even on a disabled
        // slot. Restrict only untouched services signed by the recruiting bootstrap.
        if (action === "restrict" && existsSync(spacePin)) throw new Error("EEXIST: space already pinned");
        const scope = [argument, spaceId];
        const changed = "Release integrations changed";
        const preset = "recruiting-defaults-" +
          createHash("sha256").update(JSON.stringify([spaceId, argument])).digest("hex");
        const installed = await client.query(`SELECT config->'services' AS services FROM capability_installs
          WHERE "userId"=$1 AND "spaceId"=$2 AND id=$3 AND kind='plugin' AND source='builtin:recruiting'
            AND version='1' AND config->>'schemaVersion'='1' AND "secretId" IS NULL
            AND NOT EXISTS (SELECT 1 FROM deployment_settings WHERE "ownerUserId"=$1) FOR SHARE`,
          [...scope, preset]);
        const services = installed.rows[0]?.services;
        const required = ["people-search", "fullenrich", "instantly"];
        assert.ok(required.every(slug => services?.[slug]?.id), changed);
        // An OAuth transaction may have held a key-share lock when the scan began.
        // Read linked sessions in a fresh statement after the slot locks are held.
        await client.query('SELECT id FROM mcp_servers WHERE "userId"=$1 AND "spaceId"=$2 FOR UPDATE', scope);
        const servers = await client.query(`SELECT id,slug,enabled,endpoint,revision,
          ("secretId" IS NULL AND transport='streamable_http' AND command IS NULL AND args='[]'::jsonb
           AND env='{}'::jsonb AND headers='{}'::jsonb
           AND NOT EXISTS (SELECT 1 FROM mcp_oauth_sessions WHERE "serverId"=s.id)) AS plain
          FROM mcp_servers s WHERE "userId"=$1 AND "spaceId"=$2`, scope);
        assert.equal(servers.rowCount, Object.keys(services).length, changed);
        for (const row of servers.rows) {
          assert.ok(row.plain && (required.includes(row.slug) || row.slug === "recruiting-crm")
            && services[row.slug]?.id === row.id, changed);
          if (action === "verify") {
            assert.ok(!row.enabled && row.endpoint === null && row.revision === 2, changed);
          } else {
            // Match serviceSignature in packages/domain/roles/recruiting-bootstrap.ts.
            const signature = createHash("sha256")
              .update(JSON.stringify(["streamable_http", row.endpoint, null, [], {}, {}, null, true, 1]))
              .digest("hex");
            assert.ok(row.endpoint && row.enabled && row.revision === 1
              && services[row.slug].signature === signature, changed);
          }
        }
        if (action === "restrict") {
          const result = await client.query(`UPDATE mcp_servers SET enabled=false, endpoint=NULL,
            revision=revision+1, "updatedAt"=now() WHERE "userId"=$1 AND "spaceId"=$2
            AND id=ANY($3::text[]) AND "secretId" IS NULL`, [...scope, servers.rows.map(row => row.id)]);
          assert.equal(result.rowCount, servers.rowCount, changed);
        }
      } else if (!tab) {
        await client.query('UPDATE mcp_servers SET enabled=false,revision=revision+1,"updatedAt"=now() WHERE "userId"=$1 AND "spaceId"=$2 AND enabled',
          [argument, spaceId]);
      } else {
        const blocked = ["recruiting_research", "recruiting_scheduling", "recruiting_sending_address",
          "recruiting_crm_import", "recruiting_crm_target", "recruiting_export_people",
          "recruiting_reminders", "web_search", "web_fetch", "shell", "add_mcp_server",
          "request_connection", "schedule_create", "schedule_update", "cloud_agent_launch",
          "create_space", "spawn_bot", "update_bot"];
        const scope = [argument, spaceId];
        const actor = await client.query(
          'SELECT 1 FROM deployment_settings WHERE "ownerUserId"=$1', [argument]);
        assert.equal(actor.rowCount, 0);
        if (action === "enroll-tab") {
          const prior = await client.query('SELECT 1 FROM runs WHERE "userId"=$1 LIMIT 1', [argument]);
          assert.equal(prior.rowCount, 0, "Enroll before the first run");
          const consent = await client.query('SELECT 1 FROM ai_data_consents WHERE "userId"=$1 LIMIT 1', [argument]);
          assert.equal(consent.rowCount, 0, "Enroll before the first consent");
          // Keep disabled slots so bootstrap cannot reinstall them. The profile readers
          // also select by endpoint without checking enabled. Never touch a linked secret.
          await client.query(`UPDATE mcp_servers SET enabled=false, endpoint=NULL,
            revision=revision+1, "updatedAt"=now()
            WHERE "userId"=$1 AND "spaceId"=$2 AND "secretId" IS NULL`, scope);
          await client.query(`UPDATE bots SET "disabledBuiltinTools"=ARRAY(
            SELECT DISTINCT unnest("disabledBuiltinTools" || $3::text[])), "updatedAt"=now()
            WHERE "userId"=$1 AND "spaceId"=$2`, [...scope,blocked]);
        }
        const servers = await client.query(`SELECT slug,enabled,endpoint,"secretId" FROM mcp_servers
          WHERE "userId"=$1 AND "spaceId"=$2 FOR SHARE`, scope);
        assert.ok(["people-search","fullenrich","instantly"].every(slug =>
          servers.rows.some(row => row.slug === slug)));
        assert.ok(servers.rows.every(r => !r.enabled && r.endpoint === null && r.secretId === null));
        const bots = await client.query(`SELECT "disabledBuiltinTools" @> $3::text[] AS safe FROM bots
          WHERE "userId"=$1 AND "spaceId"=$2 FOR SHARE`, [...scope,blocked]);
        assert.ok(bots.rowCount > 0 && bots.rows.every(b => b.safe));
        if (action === "enroll-tab") {
          await mkdir(join(dir, "tab-qa.claim"), { mode: 0o700 }); // one disposable actor, including racing enrollments
          await mkdir(target + ".claim", { mode: 0o700 });
        }
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); await pool.end(); }
  // A gate account can be enrolled before onboarding knows its space. Only a
  // committed restriction can authorize SDK traffic in that specific space.
  if (route.tabCap !== undefined && (action === "restrict" || action === "enroll-tab"))
    await writeFile(spacePin, spaceDigest(), { mode: 0o600, flag: "wx" });
  if (tab) {
    if (action === "enroll-tab") await publish();
    await healthy(route);
  }
  if (tab || action === "verify") {
    // Check the actor after the last gateway response and database round trip.
    await verifyActor();
    if (route.tabCap !== undefined) {
      assert.ok(await readFile(spacePin, "utf8") === spaceDigest(), "Invalid space binding");
      assert.ok(await readFile(routeFile, "utf8") === JSON.stringify(route), "Lease generation changed");
    }
    requireFresh(route);
    console.log(tab ? "TAB_ACCOUNT_ISOLATED" : "MODEL_ACCOUNT_VERIFIED");
  } else console.log(action === "enroll" ? "MODEL_ACCOUNT_ENROLLED" : "MODEL_ACCOUNT_RESTRICTED");
} else if (action === "stop") {
  await writeFile(join(dir, "stop"), "", { mode: 0o600 });
  console.log("MODEL_GATEWAY_CLOSING");
} else if (action === "health") {
  const route = await read(routeFile);
  await healthy(route);
  console.log("MODEL_GATEWAY_HEALTHY");
} else if (action === "status") {
  const final = await read(join(dir, "final.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  console.log(JSON.stringify({ final: Boolean(final), ...(final ?? await read(join(dir, "usage.json"))) }));
} else {
  throw Error("Unknown lease operation");
}

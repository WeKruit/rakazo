import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("./stage-model-lease.mjs", import.meta.url));
const url = process.env.DATABASE_URL;
test("a healthy legacy gateway cannot verify an absent actor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "legacy-health-"));
  const lease = randomBytes(16).toString("hex");
  const root = join(dir, "stage-model-acceptance", lease);
  const server = createServer((_request, reply) => reply.writeHead(204).end());
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "route.json"),
    JSON.stringify({
      port: server.address().port,
      token: randomBytes(32).toString("hex"),
      started: Date.now(),
    }),
  );
  const invoke = (action) =>
    promisify(execFile)(process.execPath, [script, action, lease], {
      env: { MODAL_ENVIRONMENT: "test", DATA_DIR: dir },
      timeout: 5000,
    });
  await invoke("health");
  await assert.rejects(invoke("verify"), /identity/);
});

test("one new private Tab fixture shares the active test lease and loses provider access", {
  skip:
    process.env.VERIFY_DATABASE !== "1" ||
    !url ||
    !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname),
}, async (t) => {
  const { Client } = createRequire(new URL("../../../packages/db/package.json", import.meta.url))(
    "pg",
  );
  const db = new Client({ connectionString: url });
  await db.connect();
  const dir = await mkdtemp(join(tmpdir(), "tab-lease-"));
  const lease = randomBytes(16).toString("hex");
  const env = {
    ...process.env,
    MODAL_ENVIRONMENT: "test",
    DATA_DIR: dir,
    ANTHROPIC_API_KEY: "local-fixture",
  };
  const invoke = (action, args = [], options = env) =>
    promisify(execFile)(process.execPath, [script, action, lease, ...args], {
      env: options,
      timeout: 5000,
    });
  const owner = randomUUID(),
    other = randomUUID();
  const email =
    "kruit-sim-tab-qa-" + Date.now() + "-" + randomBytes(8).toString("hex") + "@example.com";
  const args = [owner, email, owner];
  await assert.rejects(invoke("start-tab", ["8.01"]), /AssertionError/);
  const gateway = execFile(process.execPath, [script, "start-tab", lease, "8"], { env });
  t.after(async () => {
    gateway.kill();
    try {
      await db.query("DELETE FROM organization WHERE id=$1", [owner]);
      await db.query('DELETE FROM public."user" WHERE id=ANY($1)', [[owner, other]]);
    } finally {
      await db.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
  for (let i = 0; ; i++) {
    try {
      await invoke("health");
      break;
    } catch (error) {
      if (i === 12) throw error;
    }
  }
  const sql = (q) => db.query(q, [owner]);
  await db.query(
    `INSERT INTO public."user"(id,name,email,"updatedAt") VALUES
    ($1,'QA',$2,now()),($3,'Other',$4,now())`,
    [owner, email, other, other + "@example.com"],
  );
  await sql(`INSERT INTO organization(id,name,slug,"createdAt") VALUES ($1,'QA',$1,now())`);
  await sql(
    `INSERT INTO spaces(id,name,"organizationId","createdByUserId","isDefault") VALUES ($1,'QA',$1,$1,true)`,
  );
  for (const id of [owner, other]) {
    await db.query(
      `INSERT INTO member(id,"organizationId","userId",role,"createdAt") VALUES ($1,$2,$1,'owner',now())`,
      [id, owner],
    );
    await db.query(
      `INSERT INTO space_members(id,"spaceId","organizationId","userId",role,"createdAt")
      VALUES ($1,$2,$2,$1,'owner',now()) ON CONFLICT ("spaceId","userId") DO NOTHING`,
      [id, owner],
    );
  }
  await sql(`INSERT INTO bots(id,"spaceId","userId",name,color,"updatedAt","disabledBuiltinTools")
    VALUES ($1,$1,$1,'QA','blue',now(),ARRAY['computer_act'])`);
  await sql(`INSERT INTO mcp_servers(id,"spaceId","userId",slug,name,transport,endpoint,"updatedAt")
    SELECT $1||slug,$1,$1,slug,slug,'streamable_http','https://example.com',now()
    FROM unnest(ARRAY['people-search','fullenrich','instantly']) AS slug`);
  await assert.rejects(invoke("enroll", args));
  await assert.rejects(invoke("enroll-tab", args, { ...env, MODAL_ENVIRONMENT: "main" }));
  await assert.rejects(invoke("enroll-tab", [owner, other + "@example.com", owner]));
  await assert.rejects(invoke("enroll-tab", args));
  await db.query(`DELETE FROM space_members WHERE "userId"=$1`, [other]);
  await assert.rejects(invoke("enroll-tab", [owner, email, other]));
  assert.equal((await sql('SELECT id FROM mcp_servers WHERE "userId"=$1 AND enabled')).rowCount, 3);
  await sql(`INSERT INTO threads(id,"spaceId","userId","botId") VALUES ($1,$1,$1,$1)`);
  await sql(`INSERT INTO runs(id,"spaceId","threadId","userId","botId",status,trigger,"updatedAt")
    VALUES ($1,$1,$1,$1,$1,'completed','user',now())`);
  await assert.rejects(invoke("enroll-tab", args), /before the first run/);
  await sql("DELETE FROM runs WHERE id=$1");
  await sql(`INSERT INTO ai_data_consents("userId","spaceId","recipientKey",version)
    VALUES ($1,$1,'pre-existing','1')`);
  await assert.rejects(invoke("enroll-tab", args), /before the first consent/);
  assert.equal((await sql('SELECT id FROM mcp_servers WHERE "userId"=$1 AND enabled')).rowCount, 3);
  await sql('DELETE FROM ai_data_consents WHERE "userId"=$1');
  await invoke("enroll-tab", args);
  await invoke("verify-tab", args);
  assert.equal(
    (
      await sql(
        'SELECT id FROM mcp_servers WHERE "userId"=$1 AND (enabled OR endpoint IS NOT NULL)',
      )
    ).rowCount,
    0,
  );
  const disabled = (await sql('SELECT "disabledBuiltinTools" AS tools FROM bots WHERE id=$1'))
    .rows[0].tools;
  for (const name of ["computer_act", "web_search", "recruiting_research", "recruiting_scheduling"])
    assert.ok(disabled.includes(name));
  assert.ok(!disabled.includes("recruiting_candidates"));
  await assert.rejects(invoke("enroll-tab", args));
  await sql('UPDATE mcp_servers SET enabled=true WHERE "userId"=$1');
  await assert.rejects(invoke("verify-tab", args));
  await sql('UPDATE mcp_servers SET enabled=false WHERE "userId"=$1');
  await sql(`UPDATE bots SET "disabledBuiltinTools"='{}' WHERE id=$1`);
  await assert.rejects(invoke("verify-tab", args));
  await db.query('UPDATE bots SET "disabledBuiltinTools"=$2 WHERE id=$1', [owner, disabled]);
  await invoke("verify-tab", args);
  // Gateway liveness alone is not an enrollment receipt for a gate account.
  await assert.rejects(invoke("verify"));
  const actors = join(dir, "stage-model-acceptance", "actors");
  const marker = (id) => join(actors, createHash("sha256").update(id).digest("hex"));
  const spacePin = (id) => join(marker(id) + ".claim", "space");
  const originalPin = await readFile(spacePin(owner), "utf8");
  await writeFile(spacePin(owner), "0".repeat(64));
  await assert.rejects(invoke("verify-tab", args), /space binding/);
  await writeFile(spacePin(owner), originalPin);
  await invoke("verify-tab", args);
  // Revoke the enrollment as the final authenticated health response arrives.
  const revoke = join(dir, "revoke.mjs");
  await writeFile(revoke, `
    import { rm } from "node:fs/promises";
    const request = globalThis.fetch;
    let replies = 0;
    globalThis.fetch = async (...args) => {
      const response = await request(...args);
      if (++replies === 2) await rm(process.env.SPACE_PIN);
      return response;
    };
  `);
  await assert.rejects(invoke("verify-tab", args, {
    ...env, NODE_OPTIONS: "--import=" + revoke, SPACE_PIN: spacePin(owner),
  }), /ENOENT/);
  await assert.rejects(readFile(spacePin(owner)), { code: "ENOENT" });
  await writeFile(spacePin(owner), originalPin);
  for (const label of ["memory", "template-then-send"]) {
    const id = randomUUID();
    const gate = [id, "kruit-sim-leased-" + label + "-" + Date.now() + "-abcd@example.com"];
    await db.query(
      `INSERT INTO public."user"(id,name,email,"updatedAt") VALUES ($1,'Gate',$2,now())`,
      gate,
    );
    try {
      await assert.rejects(invoke("verify", gate));
      await assert.rejects(invoke("enroll", [id, gate[1].replace("leased-", "")]), /Wrong account/);
      await invoke("enroll", gate);
      await assert.rejects(invoke("verify", gate), /space binding/);
      await assert.rejects(invoke("verify", [owner, gate[1]]));
      await assert.rejects(invoke("verify", [...gate, id]));
      await db.query(
        `INSERT INTO organization(id,name,slug,"createdAt") VALUES ($1,'QA',$1,now())`,
        [id],
      );
      await db.query(
        `INSERT INTO spaces(id,name,"organizationId","createdByUserId","isDefault")
        VALUES ($1,'QA',$1,$1,true)`,
        [id],
      );
      await db.query(
        `INSERT INTO member(id,"organizationId","userId",role,"createdAt")
        VALUES ($1,$1,$1,'owner',now())`,
        [id],
      );
      await db.query(
        `INSERT INTO space_members(id,"spaceId","organizationId","userId",role,"createdAt")
        VALUES ($1,$1,$1,$1,'owner',now()) ON CONFLICT ("spaceId","userId") DO NOTHING`,
        [id],
      );
      const scoped = [...gate, id];
      const services = {};
      const slots = async () => (await db.query(
        'SELECT id,enabled,endpoint,"secretId",revision FROM mcp_servers WHERE "userId"=$1 ORDER BY id',
        [id],
      )).rows;
      const slugs = ["people-search", "fullenrich", "instantly"];
      if (label === "memory") slugs.push("recruiting-crm");
      for (const slug of slugs) {
        const endpoint = `https://example.test/${slug}`;
        const signature = createHash("sha256")
          .update(JSON.stringify(["streamable_http", endpoint, null, [], {}, {}, null, true, 1]))
          .digest("hex");
        services[slug] = { id: id + slug, signature };
        await db.query(
          `INSERT INTO mcp_servers(id,"spaceId","userId",slug,name,transport,endpoint,"updatedAt")
           VALUES ($1,$2,$2,$3,$3,'streamable_http',$4,now())`,
          [id + slug, id, slug, endpoint],
        );
      }
      await db.query(
        `INSERT INTO capability_installs(id,"spaceId","userId",kind,source,name,version,config)
         VALUES ($3,$1,$1,'plugin','builtin:recruiting','Recruiting defaults','1',$2)`,
        [id, { schemaVersion: 1, services }, "recruiting-defaults-" +
          createHash("sha256").update(JSON.stringify([id, id])).digest("hex")],
      );
      await db.query(`INSERT INTO secrets(id,"userId","spaceId",kind,ciphertext)
        VALUES ($1,$1,$1,'mcp','fixture')`, [id]);
      const search = id + "people-search";
      await db.query('UPDATE mcp_servers SET "secretId"=$1 WHERE id=$2', [id, search]);
      const personal = await slots();
      await assert.rejects(invoke("restrict", scoped), /Release integrations changed/);
      assert.deepEqual(await slots(), personal);
      await db.query(`UPDATE mcp_servers SET "secretId"=NULL,endpoint='https://custom.example.test' WHERE id=$1`, [search]);
      const custom = await slots();
      await assert.rejects(invoke("restrict", scoped), /Release integrations changed/);
      assert.deepEqual(await slots(), custom);
      await db.query("UPDATE mcp_servers SET endpoint=$1 WHERE id=$2", ["https://example.test/people-search", search]);
      if (label === "memory") {
        // OAuth is still uncommitted when restriction starts. Wait for the competing
        // statement to block on this transaction before making the link visible.
        const beforeOAuth = await slots();
        await db.query("BEGIN");
        await db.query(`INSERT INTO mcp_oauth_sessions
          (id,"userId","spaceId","serverId",endpoint,"redirectUri","oauthCiphertext")
          VALUES ($1,$1,$1,$2,'https://example.test','https://example.test/back','fixture')`,
          [id, search]);
        const restriction = invoke("restrict", scoped).then(() => null, error => error);
        try {
          const deadline = Date.now() + 4500;
          while (!(await db.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND transactionid=pg_current_xact_id()::xid`)).rowCount) {
            assert.ok(Date.now() < deadline, "Restriction must wait for the concurrent link");
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        } finally {
          await db.query("COMMIT");
        }
        assert.match(String(await restriction), /Release integrations changed/);
        assert.deepEqual(await slots(), beforeOAuth);
        await db.query("DELETE FROM mcp_oauth_sessions WHERE id=$1", [id]);
      }
      await invoke("restrict", scoped);
      await Promise.all([invoke("verify", scoped), invoke("verify", scoped)]);
      const restricted = await slots();
      assert.equal(restricted.length, slugs.length);
      assert.ok(restricted.every(row => !row.enabled && row.endpoint === null && row.revision === 2));
      await db.query("UPDATE mcp_servers SET endpoint=$1 WHERE id=$2", ["https://example.test/people-search", search]);
      await assert.rejects(invoke("verify", scoped), /Release integrations changed/);
      assert.notDeepEqual(await slots(), restricted);
      await db.query("UPDATE mcp_servers SET endpoint=NULL WHERE id=$1", [search]);
      await assert.rejects(invoke("verify", gate), /space binding/);
      await assert.rejects(invoke("verify", [...gate, owner]), /space/);
      const pinned = await readFile(spacePin(id));
      await writeFile(spacePin(id), "0".repeat(64));
      await assert.rejects(invoke("verify", scoped), /space binding/);
      await writeFile(spacePin(id), pinned);
      await invoke("verify", scoped);
      await db.query(
        `INSERT INTO mcp_servers(id,"spaceId","userId",slug,name,transport,enabled,"updatedAt")
        VALUES ($1,$1,$1,'changed','changed','streamable_http',true,now())`,
        [id],
      );
      await assert.rejects(invoke("verify", scoped), /integrations changed/);
      await assert.rejects(invoke("verify", scoped), /integrations changed/); // Verification must not repair drift.
      await db.query("DELETE FROM mcp_servers WHERE id=$1", [id]);
      await assert.rejects(invoke("restrict", [...gate, id]), /EEXIST/);
      const original = await readFile(marker(id));
      await writeFile(marker(id), JSON.stringify(JSON.parse(original), null, 2));
      await assert.rejects(invoke("verify", scoped));
      await writeFile(marker(id), await readFile(marker(owner)));
      await assert.rejects(invoke("verify", scoped));
      await writeFile(marker(id), original);
      await rm(join(marker(id) + ".claim", "binding"));
      await assert.rejects(invoke("verify", scoped));
      await rm(marker(id));
      await assert.rejects(invoke("verify", scoped));
      await assert.rejects(invoke("enroll", gate));
    } finally {
      await db.query("DELETE FROM organization WHERE id=$1", [id]);
      await db.query('DELETE FROM public."user" WHERE id=$1', [id]);
    }
  }
  await invoke("stop");
  await new Promise((resolve) =>
    gateway.exitCode === null ? gateway.once("exit", resolve) : resolve(),
  );
  await assert.rejects(invoke("verify-tab", args));
  const receipt = JSON.parse((await invoke("status")).stdout);
  assert.equal(receipt.final, true);
  assert.equal(receipt.cap, 8);
  assert.equal(receipt.requested, 0);
  assert.equal(receipt.estimatedUsd, 0);
});

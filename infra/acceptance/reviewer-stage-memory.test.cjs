const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const test = require("node:test");
const { readRoleMemory, accountSpendingReads, accountLimitFacts, roleChatSource, providerReceipt, observation } = require("./reviewer-stage-memory.cjs");

test("records only the native provider request maximum as the ceiling for that call", () => {
  const args = { budget: { maxCostDollars: 999 } };
  for (const max of [0, 100]) {
    const native = { id: "provider-run", status: "running", request: { budget: { maxCostDollars: max } } };
    const receipt = providerReceipt({ id: "receipt", arguments: args, envelope: { content: [{type:"text",text:JSON.stringify(native)}] } });
    assert.equal(receipt.providerCallMaxCostUsd, max);
    assert.equal(receipt.runId, native.id);
  }
  for (const request of [undefined, { budget: { maxCostDollars: "100" } }])
    assert.equal(providerReceipt({arguments:args, envelope:{structuredContent:{request}}}).providerCallMaxCostUsd, undefined);
});

test("shows the reviewer the search request the agent sent to the people search (simulated 2026-12-06, ref-15)", () => {
  const args = { query: "Exclude exactly the profile https://www.linkedin.com/in/example", effort: "auto", requestedPeople: 5 };
  const receipt = providerReceipt({ id: "receipt", arguments: args, envelope: { structuredContent: { id: "run", status: "running" } } });
  assert.deepEqual(receipt.input, args);
  assert.deepEqual(providerReceipt({ arguments: { input: { query: "q" }, runId: "r" }, envelope: {} }).input, { query: "q" });
});

const role = { id: "thread", roleId: "role", userId: "user", spaceId: "space" };
const timestamp = Date.parse("2026-12-02T05:31:14.016Z");
const monthly = { spentUsd: 0.3186, capUsd: 200, remainingUsd: 199.6814, resetsAt: "2027-01-01T00:00:00.000Z" };
const conversation = {surface:"role_chat",groupId:"role-group"};
const mainGroupId = "recruiting-global-" + require("node:crypto").createHash("sha256").update(JSON.stringify(["space","user"])).digest("hex");
const envelope = { scope: "account", period: "calendar_month_utc", currency: "USD", monthly };
const content = (value) => [{ type: "text", text: JSON.stringify(value) }];

test("role review can verify the selected sender's name and readiness without leaking mailbox addresses", async () => {
  const read = { id: "receipt", updatedAt: timestamp, defaultMailbox: "selected",
    senders: [{ email: "other", displayName: "Other", state: "unavailable", usable: false },
      { email: "selected", displayName: "Outreach", state: "active", usable: true }] };
  const db = { async query(sql, params) {
    if (sql.includes("FROM chat_groups")) return { rows: [role] };
    if (!sql.includes("native_instantly_ensure_sender")) return { rows: [] };
    assert.deepEqual(params, [role.id, role.userId, role.spaceId, role.roleId, timestamp]);
    return { rows: [read, { ...read, defaultMailbox: "missing" },
      { ...read, senders: [{ email: "selected", displayName: "private@invalid" }] }] };
  } };
  const { reviewedRole, reviewerContext } = await import("./reviewer-recruiting-evidence.mjs");
  const observed = await observation(db, {
    groupId: conversation.groupId, threadId: role.id, roleId: role.roleId, startedAt: timestamp, email: undefined, sessionProof: undefined,
    searchEvidence: false, reportingSearch: false,
  });
  const saved = await reviewedRole(assert.fail, { group: { id: conversation.groupId, threadId: role.id, roleId: role.roleId }, messages: [] }, observed);
  assert.deepEqual(saved.senderReads,
    [{ effectId: "receipt", completedAt: timestamp, displayName: "Outreach", state: "active", usable: true }]);
  assert.ok(reviewerContext({ role: saved }).includes(JSON.stringify(saved.senderReads)));
});

test("account evidence contains only explicit ledger amounts and a dated UTC reset", async () => {
  const rows = [
    { timestamp, content: content({ ...envelope, monthly: { ...monthly, extra: "private" }, notes: "private" }) },
    { timestamp, content: content({ ...envelope, scope: "role" }) },
    { timestamp, content: content({ ...envelope, monthly: { ...monthly, remainingUsd: "199.6814" } }) },
    { timestamp, content: content({ ...envelope, monthly: { ...monthly, capUsd: undefined } }) },
  ];
  const read = await accountSpendingReads({query: async () => ({rows:rows.map(row=>({...row,...conversation}))})}, role, timestamp);
  assert.deepEqual(read, [{at: new Date(timestamp).toISOString(), conversation, ...envelope}]);
  assert.deepEqual(roleChatSource("g/1", "m#2"), {surface:"role_chat",path:"/app/g/g%2F1?m=m%232"});
});

const dbUrl = process.env.DATABASE_URL;
const local = process.env.VERIFY_DATABASE === "1" && dbUrl &&
  ["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname);
test("a UUID group needs the same actor, session, thread and active role before memory is read", {skip:!local}, async () => {
  const { Client } = createRequire(resolve(__dirname, "../../packages/db/package.json"))("pg");
  const db = new Client({connectionString: dbUrl});
  await db.connect();
  try {
    const request = {
      email: "kruit-sim-test-1234567890123-1@example.com", startedAt: Date.now()-10000,
      groupId: "c3636bfd-636d-4cb0-bb74-e38675996f25", roleId: "job", threadId: "thread",
      sessionProof: require("node:crypto").createHash("sha256").update("token").digest("hex"),
    };
    await db.query(`CREATE TEMP TABLE "user"(id text,email text,"createdAt" timestamptz);
      CREATE TEMP TABLE "session"("userId" text, token text, "expiresAt" timestamptz);
      CREATE TEMP TABLE chat_groups(id text,"userId" text,"spaceId" text,"createdAt" timestamptz);
      CREATE TEMP TABLE threads(id text,"userId" text,"spaceId" text,"groupId" text,"activeRecruitingRoleId" text);
      CREATE TEMP TABLE recruiting_roles(id text,"userId" text,"spaceId" text);
      INSERT INTO "session" VALUES('owner','token',now()+interval '1 hour');
      INSERT INTO recruiting_roles VALUES('job','owner','space');
      INSERT INTO "user" VALUES ('other','kruit-sim-test-1234567890123-2@example.com',now());`);
    await db.query('INSERT INTO "user" VALUES ($1,$2,now())',["owner",request.email]);
    await db.query('INSERT INTO chat_groups VALUES ($1,\'owner\',\'space\',now())',[request.groupId]);
    await db.query('INSERT INTO threads VALUES (\'thread\',\'owner\',\'space\',$1,\'job\')',[request.groupId]);
    const read = async change => {
      try {
        return await observation({query: (sql,args) => sql.includes("FROM chat_groups") || sql.startsWith("BEGIN")
          ? db.query(sql.replaceAll("public.", "pg_temp."), args) : {rows:[]}}, {...request,...change});
      } finally { await db.query("ROLLBACK"); }
    };
    assert.equal((await read({})).roleId, "job");
    for (const change of [{roleId:"other"},{threadId:"other"},{sessionProof:"invalid"},
      {email:"kruit-sim-test-1234567890123-2@example.com"},{startedAt:Date.now()+60000}])
      await assert.rejects(read(change), /Outside the review session/);
    await db.query('UPDATE threads SET "activeRecruitingRoleId"=NULL');
    await assert.rejects(read({}), /Outside the review session/);
  } finally { await db.end(); }
});
test("only a matched SDK result in the selected role or its own Kruit main conversation supplies the ledger", {skip:!local}, async () => {
  const { Client } = createRequire(resolve(__dirname, "../../packages/db/package.json"))("pg");
  const db = new Client({connectionString: dbUrl});
  await db.connect();
  try {
    await db.query(`CREATE TEMP TABLE threads(id text, "userId" text, "spaceId" text, "activeRecruitingRoleId" text,"groupId" text);
      CREATE TEMP TABLE conversation_sessions(id text, "threadId" text, "userId" text, "spaceId" text);
      CREATE TEMP TABLE session_entries("sessionId" text, seq integer, timestamp bigint, type text, body jsonb);
      INSERT INTO threads VALUES ('thread','user','space','role','role-group'),('other','user','space','another-role','wrong');
      INSERT INTO conversation_sessions VALUES ('session','thread','user','space'),('second','thread','user','space'),
        ('foreign','thread','other-user','space'),('unrelated','other','user','space');`);
    await db.query("INSERT INTO threads VALUES('main','user','space',NULL,$1)", [mainGroupId]);
    await db.query("INSERT INTO conversation_sessions VALUES('main-session','main','user','space')");
    const entry = (session, seq, time, type, blocks) => db.query(
      "INSERT INTO session_entries VALUES($1,$2,$3,'claude',$4)",
      [session, seq, time, {type, message:{content:blocks}}],
    );
    const call = (id, name="recruiting_account_spending") => ({type:"tool_use", id, name:"mcp__recruiting__" + name, input:{}});
    const result = (id, is_error=false) => ({type:"tool_result", tool_use_id:id, is_error, content:content(envelope)});
    await entry("session", 0, timestamp, "user", "ordinary user message");
    await entry("session", 1, timestamp - 1000, "assistant", [call("old")]);
    await entry("session", 2, timestamp, "assistant", [call("real"), call("broken"), call("list","recruiting_candidates")]);
    await entry("session", 3, timestamp, "user", [result("real"), result("broken",true), result("list"), result("old")]);
    for (const other of ["second","foreign","unrelated"]) {
      if (other !== "second") await entry(other, 1, timestamp, "assistant", [call("real")]);
      await entry(other, 2, timestamp, "user", [result("real")]);
    }
    await entry("main-session", 1, timestamp + 1, "assistant", [call("main")]);
    await entry("main-session", 2, timestamp + 2, "user", [result("main")]);
    const read = await accountSpendingReads(db, role, timestamp);
    assert.deepEqual(read, [
      {at:new Date(timestamp).toISOString(), conversation, ...envelope},
      {at:new Date(timestamp+2).toISOString(), conversation:{surface:"main_chat",groupId:mainGroupId}, ...envelope},
    ]);
    const limit = "The monthly account-wide spending cap for all paid work combined is USD 200.";
    const injected = {type:"text", text:JSON.stringify({conversationContext:["<run_facts>\n"+limit+"\n</run_facts>"]})};
    await entry("main-session", 3, timestamp + 4, "user", [injected]);
    await entry("unrelated", 4, timestamp + 5, "user", [injected]);
    await entry("foreign", 4, timestamp + 6, "user", [injected]);
    assert.deepEqual(await accountLimitFacts(db, role, timestamp), [{
      at:new Date(timestamp+4).toISOString(), conversation:{surface:"main_chat",groupId:mainGroupId}, limit,
    }]);
    for (const wrong of [{userId:"other-user"}, {spaceId:"elsewhere"}, {roleId:"another-role"}])
      assert.deepEqual(await accountSpendingReads(db, {...role,...wrong}, timestamp), []);
  } finally {
    await db.end();
  }
});

test("a role's saved template and linked text artifact are observable regardless of the memory filename", {skip:!local}, async () => {
  const { Client } = createRequire(resolve(__dirname, "../../packages/db/package.json"))("pg");
  const db = new Client({connectionString: dbUrl});
  await db.connect();
  try {
    await db.query(`CREATE TEMP TABLE memory_documents("userId" text, "spaceId" text, scope text, path text, revision int, content text, "updatedAt" timestamptz);
      CREATE TEMP TABLE artifacts(id text, version int, hash text, size int, "userId" text, "spaceId" text, "groupId" text, "mimeType" text);
      INSERT INTO memory_documents VALUES
      ('user','space','group:role-a','outreach-template.md',1,'Approved draft in asset-a',now()),
      ('user','space','group:role-b','MEMORY.md',1,'Other role in asset-b',now()),
      ('user','space','user','MEMORY.md',1,'Personal memory',now()),
      ('foreign','space','group:role-a','outreach-template.md',1,'Another user',now());
      INSERT INTO artifacts VALUES
      ('asset-a',1,'hash-a',10,'user','space','role-a','text/plain'),
      ('asset-b',2,'hash-b',10,'user','space','role-b','text/plain');`);
    const result = await readRoleMemory(db, role, "role-a");
    assert.deepEqual(result.memory.map(({path,content}) => ({path,content})),
      [{path:"outreach-template.md",content:"Approved draft in asset-a"}]);
    assert.deepEqual(result.referencedArtifacts.map(row=>row.id), ["asset-a"]);
  } finally { await db.end(); }
});

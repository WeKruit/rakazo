import { PrismaPg } from "@prisma/adapter-pg";
import type { HistorySearchInput } from "@rakazo/contracts";
import { HistorySearchInputSchema } from "@rakazo/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma } from "./client.js";
import { PrismaClient } from "./client.js";
import { readHistory, searchHistory } from "./history-retrieval.js";
import { readRoleReport, roleMessageTextBlocks, roleReportEvidence } from "@rakazo/domain/roles";

// Temporary synthetic tables shadow product tables. Never inspect existing chat content.
const enabled = process.env.VERIFY_DATABASE && process.env.DATABASE_URL;
const postgres = enabled ? describe.sequential : describe.skip;
type ConversationSearch = HistorySearchInput & { scope?: "conversation" };
postgres("history retrieval (PostgreSQL)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const scope = {
    spaceId: "synthetic-space",
    userId: "synthetic-user",
    threadId: "synthetic-thread",
    botId: "synthetic-bot",
  };
  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema: "pg_temp" }) });
    // Match native TIMESTAMP(3) storage while exercising a non-UTC session.
    await pool.query("SET TIME ZONE 'America/Los_Angeles'");
    await pool.query(`
      CREATE TEMP TABLE bots (id text PRIMARY KEY, "spaceId" text, "userId" text, "archivedAt" timestamp(3), name text);
      CREATE TEMP TABLE threads (id text PRIMARY KEY, "spaceId" text, "userId" text, "botId" text, "groupId" text, "activeRecruitingRoleId" text);
      CREATE TEMP TABLE chat_groups (id text PRIMARY KEY, "spaceId" text, "userId" text, "archivedAt" timestamp(3), name text);
      CREATE TEMP TABLE chat_group_members ("groupId" text, "botId" text);
      CREATE TEMP TABLE messages (id text PRIMARY KEY, "threadId" text, seq integer, role text, "runId" text,
        "replyToMessageId" text, "createdAt" timestamp(3), blocks jsonb, "botId" text);
      CREATE TEMP TABLE runs (id text PRIMARY KEY, "spaceId" text, "userId" text, "threadId" text, "botId" text,
        "sourceMessageId" text, status text, "createdAt" timestamp(3), "completedAt" timestamp(3), trigger text, "initialRecruitingRoleRevisionId" text);
      CREATE TEMP TABLE recruiting_role_revisions (id text PRIMARY KEY, "roleId" text, criteria jsonb);
      CREATE TEMP TABLE recruiting_roles (id text PRIMARY KEY, "spaceId" text, "userId" text, "sourceThreadId" text, "currentRevisionId" text, "archivedAt" timestamp(3));
      CREATE TEMP TABLE external_messages ("threadMessageId" text);
      CREATE TEMP TABLE artifacts (id text PRIMARY KEY, "spaceId" text, "userId" text, "botId" text, "groupId" text,
        "runId" text, name text, "mimeType" text, size integer, "createdAt" timestamp(3));
      INSERT INTO bots VALUES ('synthetic-bot','synthetic-space','synthetic-user',NULL);
      INSERT INTO threads VALUES ('synthetic-thread','synthetic-space','synthetic-user','synthetic-bot');
      INSERT INTO messages SELECT 'm-' || n, 'synthetic-thread', n, 'user', NULL, NULL,
        '2026-01-01'::timestamp(3) + n * interval '1 minute',
        jsonb_build_array(jsonb_build_object('kind','text','text', CASE WHEN n = 100 THEN 'exports use batching' ELSE 'filler exchange ' || n END))
        FROM generate_series(1,10000) n;
      CREATE INDEX synthetic_history_fts ON messages USING GIN (to_tsvector('simple',jsonb_path_query_array(blocks,
        '$[*] ? (@.kind == "text" || @.kind == "channel_message" || @.kind == "bot_message_received" || @.kind == "bot_message_sent" || @.kind == "handoff").text')::text || jsonb_path_query_array(blocks, '$[*] ? (@.kind == "subagent").task')::text || jsonb_path_query_array(blocks, '$[*] ? (@.kind == "subagent").result')::text));
      CREATE INDEX synthetic_history_seq ON messages ("threadId",seq);
      ANALYZE messages;
    `);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });
  it("copies only a visible message from this role and conversation before its history boundary", async () => {
    const threadId = "draft-thread";
    await pool.query(`
      INSERT INTO chat_groups VALUES ('draft-group','synthetic-space','synthetic-user',NULL,'Drafts');
      INSERT INTO chat_group_members VALUES ('draft-group','synthetic-bot');
      INSERT INTO threads VALUES ('draft-thread','synthetic-space','synthetic-user',NULL,'draft-group','role-A');
      INSERT INTO messages (id,"threadId",seq,role,blocks) VALUES
      ('draft-source','draft-thread',1,'user','[{"kind":"text","text":"chosen words"},{"kind":"handoff","text":"private"}]'),
      ('external-source','draft-thread',2,'user','[{"kind":"text","text":"outside"}]'),
      ('system-source','draft-thread',3,'system','[{"kind":"text","text":"private"}]');
      INSERT INTO external_messages VALUES ('external-source');
    `);
    const here = { ...scope, threadId, searchBeforeSeq: 4 };
    expect(await roleMessageTextBlocks(prisma, here, "role-A", "draft-source")).toEqual([
      "chosen words",
    ]);
    for (const request of [
      { scope: here, role: "role-B", message: "draft-source" },
      { scope: { ...here, threadId: scope.threadId }, role: "role-A", message: "draft-source" },
      { scope: { ...here, userId: "other" }, role: "role-A", message: "draft-source" },
      { scope: { ...here, botId: "non-member" }, role: "role-A", message: "draft-source" },
      { scope: { ...here, searchBeforeSeq: 1 }, role: "role-A", message: "draft-source" },
      { scope: here, role: "role-A", message: "external-source" },
      { scope: here, role: "role-A", message: "system-source" },
    ]) {
      expect(
        await roleMessageTextBlocks(prisma, request.scope, request.role, request.message),
      ).toEqual([]);
    }
  });

  it("reports only actual recruiter criterion excerpts from the sending active role", async () => {
    await pool.query(`
      INSERT INTO chat_groups VALUES ('report-group','synthetic-space','synthetic-user',NULL,'Reports');
      INSERT INTO chat_group_members VALUES ('report-group','synthetic-bot');
      INSERT INTO threads VALUES ('report-thread','synthetic-space','synthetic-user',NULL,'report-group','report-role');
      INSERT INTO recruiting_roles VALUES ('report-role','synthetic-space','synthetic-user','report-thread','report-rev',NULL);
      INSERT INTO messages (id,"threadId",seq,role,blocks) VALUES
        ('human','report-thread',1,'user','[{"kind":"text","text":"Focus on delivery experience. Contact me tomorrow."}]'),
        ('candidate','report-thread',2,'user','[{"kind":"text","text":"Outside answer"}]'),
        ('peer','report-thread',3,'bot','[{"kind":"text","text":"Peer opinion"}]');
      INSERT INTO external_messages VALUES ('candidate');
    `);
    const refs = [["human","delivery experience"],["human","invented"],["candidate","Outside answer"],
      ["peer","Peer opinion"],["m-100","exports use batching"]].map(([messageId, quote]) => ({
      kind: "original_material", anchor: { kind: "message", messageId }, quote,
    }));
    await pool.query("INSERT INTO recruiting_role_revisions VALUES ('report-rev','report-role',$1)", [JSON.stringify([{ sourceRefs: refs }])]);
    const here = { ...scope, threadId: "report-thread" };
    expect((await roleReportEvidence(prisma, here, "report-role")).sources).toEqual([{ messageId: "human", quote: "delivery experience" }]);
    const result = {operation: "subset", roleId: "report-role", roleRevisionId: "report-rev",
      criterion: "documented experience", count: 0, populationCount: 0, complete: true,
      members: [], otherReviewed: [], unresolvedKeys: []};
    for (const [id, seq, revision] of [["published", 4, "report-rev"], ["older-revision", 5, "superseded"]] as const) {
      await pool.query(`INSERT INTO messages (id, "threadId", seq, role, "botId", blocks)
        VALUES ($1, 'report-thread', $2, 'bot', 'synthetic-bot', $3::jsonb)`,
        [id, seq, JSON.stringify([{kind: "candidate_subset", result: {...result, roleRevisionId: revision}}])]);
    }
    expect((await roleReportEvidence(prisma, here, "report-role")).latestPublishedReport)
      .toEqual({messageId:"published",result});
    await pool.query(`
      INSERT INTO runs (id,"threadId","spaceId","userId","botId","initialRecruitingRoleRevisionId",trigger)
      VALUES ('report-run','report-thread','synthetic-space','synthetic-user','synthetic-bot','report-rev','user'),
        ('grade-run','report-thread','synthetic-space','synthetic-user','synthetic-bot','report-rev','recruiting_grade');
      INSERT INTO messages (id,"threadId",seq,role,"botId","runId",blocks) VALUES
        ('role-summary','report-thread',6,'bot','synthetic-bot','report-run',
          '[{"kind":"text","text":"The client update from the role."}]'),
        ('grading','report-thread',7,'bot','synthetic-bot','grade-run',
          '[{"kind":"text","text":"Private background assessment"}]');
    `);
    await pool.query(`
      INSERT INTO runs (id,"threadId","spaceId","userId","botId","initialRecruitingRoleRevisionId",trigger)
      VALUES ('old-run','report-thread','synthetic-space','synthetic-user','synthetic-bot','superseded','user');
      INSERT INTO messages (id,"threadId",seq,role,"botId","runId","createdAt",blocks)
      SELECT id,'report-thread',seq,'bot','synthetic-bot',run,'2026-12-20 12:34:56',
        '[{"kind":"role_emails","emails":[{"subject":"Private title","body":"Private first"},{"subject":"","body":"Private follow-up"}]}]'::jsonb
      FROM (VALUES ('first-copy',8,'report-run'),('edited-copy',9,'report-run'),('not-public',10,'grade-run'),
        ('stale-copy',11,'old-run'),('external-copy',12,'report-run')) draft(id,seq,run);
      INSERT INTO external_messages VALUES ('external-copy');
    `);
    const evidence = await roleReportEvidence(prisma, here, "report-role");
    expect(evidence.latestSavedRoleDraft).toEqual({
      messageId: "edited-copy", roleId: "report-role", roleRevisionId: "report-rev",
      savedAt: new Date("2026-12-20T12:34:56Z"), stepCount: 2,
    });
    expect(evidence.latestPublishedReport).toEqual({ messageId: "published", result });
    expect(JSON.stringify(evidence)).not.toContain("Private");
    const original = await readRoleReport(prisma, here, "report-role");
    expect(original).not.toHaveProperty("latestSavedRoleDraft");
    const referenceRead = await readRoleReport(prisma, here, "report-role", undefined, true);
    expect(referenceRead?.references).toEqual(original?.references);
    expect(referenceRead?.latestPublishedReport).toBeUndefined();
    expect(referenceRead?.latestRoleReply).toBeUndefined();
    expect(original?.latestPublishedReport).toEqual({ messageId: "published", result });
    expect(original?.latestRoleReply).toEqual({
      messageId: "role-summary", text: "The client update from the role.",
    });
    expect(original?.references).toMatchObject({ groupId: "report-group", threadId: "report-thread",
      publishedMessageId: "published", replyMessageId: "role-summary",
      roleChatLinks: {
        publishedReport: "/app/g/report-group?m=published",
        latestReply: "/app/g/report-group?m=role-summary",
      },
    });
    expect(await readRoleReport(prisma, { ...here, userId: "other" }, "report-role")).toBeNull();
    await pool.query("DELETE FROM messages WHERE id='published'");
    expect((await readRoleReport(prisma, here, "report-role"))?.latestPublishedReport).toBeUndefined();
    expect((await readRoleReport(prisma, here, "report-role"))?.latestRoleReply?.messageId).toBe("role-summary");
    for (const wrong of [{ ...here, userId: "other" }, { ...here, spaceId: "other" }, { ...here, botId: "stranger" }, scope]) {
      const evidence = await roleReportEvidence(prisma, wrong, "report-role");
      expect(evidence.sources).toEqual([]);
      expect(evidence.latestPublishedReport).toBeUndefined();
      expect(evidence.latestSavedRoleDraft).toBeUndefined();
    }
  });

  it("finds a distant fact in 10,000 messages using the full text index", async () => {
    const querySpy = vi.spyOn(prisma, "$queryRaw");
    const results = await searchHistory(prisma, scope, { query: "exports batching" });
    const authorizedQuery = querySpy.mock.calls[0]![0] as Prisma.Sql;
    querySpy.mockRestore();
    expect(results.messages.map((message) => message.messageId)).toEqual(["m-100"]);
    const explained = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${authorizedQuery.text}`,
      authorizedQuery.values,
    );
    const plan = explained.rows[0]["QUERY PLAN"][0];
    expect(JSON.stringify(plan)).toContain("synthetic_history_fts");
    expect(plan.Plan["Actual Rows"]).toBe(1);
    expect(plan["Planning Time"]).toBeGreaterThanOrEqual(0);
    expect(plan["Execution Time"]).toBeGreaterThanOrEqual(0);
    process.stdout.write(
      `Synthetic authorized 10k history search ${JSON.stringify({
        messages: 10000,
        index: "equivalent local GIN expression",
        returnedRows: plan.Plan["Actual Rows"],
        planningMs: plan["Planning Time"],
        executionMs: plan["Execution Time"],
      })}\n`,
    );
  });
  it("keeps query-specific continuation available after a narrower empty query in the 10k corpus", async () => {
    await pool.query(`INSERT INTO messages SELECT 'continuation-' || n, 'synthetic-thread', n, 'user', NULL, NULL,
      '2026-01-01T00:00:00Z'::timestamp(3),
      jsonb_build_array(jsonb_build_object('kind','text','text',CASE WHEN n = 13001
        THEN 'continuation original ORBIT-731' ELSE 'continuation broad topic' END))
      FROM generate_series(13001,13008) n`);
    const historicalScope = { ...scope, searchBeforeSeq: 13008 };
    const broad = await searchHistory(prisma, historicalScope, {
      query: " continuation ",
      beforeSeq: 999999,
      limit: 20,
      after: "2026-01-01T00:00:00Z",
      before: "2026-01-02T00:00:00Z",
    });
    expect(broad.messages.map((message) => message.seq)).toEqual([
      13007, 13006, 13005, 13004, 13003,
    ]);
    expect(broad.coverage.status).toBe("partial");
    expect(broad.nextSearch).toEqual({
      query: "continuation",
      beforeSeq: 13003,
      limit: 5,
      after: "2026-01-01T00:00:00Z",
      before: "2026-01-02T00:00:00Z",
    });
    const narrow = await searchHistory(prisma, historicalScope, {
      query: "continuation identifier",
    });
    expect(narrow).toMatchObject({
      query: "continuation identifier",
      messages: [],
      coverage: {
        scope: "requested_query_and_range",
        status: "exhausted",
      },
      nextSearch: null,
    });
    const older = await searchHistory(prisma, historicalScope, broad.nextSearch!);
    expect(older.messages.map((message) => message.seq)).toEqual([13002, 13001]);
    expect(older.messages[1]!.text).toContain("ORBIT-731");
    expect(older.coverage.status).toBe("exhausted");
    expect(
      (
        await readHistory(prisma, historicalScope, {
          messageId: older.messages[1]!.messageId,
          limit: 1,
        })
      ).messages[0]!.text,
    ).toContain("ORBIT-731");
    expect(
      (
        await searchHistory(
          prisma,
          { ...historicalScope, userId: "foreign-user" },
          broad.nextSearch!,
        )
      ).messages,
    ).toEqual([]);
    for (const page of [broad, narrow, older])
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(10000);
  });
  it("enforces the server search boundary, preserves old pagination and keeps explicit reads available", async () => {
    const historicalScope = { ...scope, searchBeforeSeq: 10 };
    const page = await searchHistory(prisma, historicalScope, {
      query: "filler exchange",
      limit: 3,
      beforeSeq: 999999,
    });
    expect(page.messages.map((message) => message.seq)).toEqual([9, 8, 7]);
    expect(page.nextBeforeSeq).toBe(7);
    const older = await searchHistory(prisma, historicalScope, {
      query: "filler exchange",
      limit: 3,
      beforeSeq: page.nextBeforeSeq!,
    });
    expect(older.messages.map((message) => message.seq)).toEqual([6, 5, 4]);
    const dated = await searchHistory(prisma, historicalScope, {
      query: "filler exchange",
      after: "2026-01-01T00:05:00Z",
      before: "2026-01-01T00:10:00Z",
      limit: 5,
    });
    expect(dated.messages.map((message) => message.seq)).toEqual([9, 8, 7, 6, 5]);
    expect(
      (
        await searchHistory(
          prisma,
          { ...scope, searchBeforeSeq: 0 },
          { query: "filler exchange", beforeSeq: 999999 },
        )
      ).messages,
    ).toEqual([]);
    // The cutoff belongs only to search: live explicit evidence and linked outcomes remain readable.
    expect(
      (await readHistory(prisma, historicalScope, { messageId: "m-10", limit: 1 })).messages[0]!
        .messageId,
    ).toBe("m-10");
  });
  it("uses UTC day boundaries and preserves offset instants with inclusive after and exclusive before", async () => {
    const day = await searchHistory(
      prisma,
      scope,
      HistorySearchInputSchema.parse({
        query: "filler exchange",
        after: "2026-01-01",
        before: "2026-01-02",
        limit: 3,
      }) as ConversationSearch,
    );
    expect(day.messages.map((message) => message.seq)).toEqual([1439, 1438, 1437]);
    expect(day.nextSearch).toMatchObject({
      after: "2026-01-01T00:00:00.000Z",
      before: "2026-01-02T00:00:00.000Z",
    });
    const offset = await searchHistory(
      prisma,
      scope,
      HistorySearchInputSchema.parse({
        query: "filler exchange",
        after: "2026-01-02T02:00:00+02:00",
        before: "2026-01-02T02:03:00+02:00",
        limit: 5,
      }) as ConversationSearch,
    );
    expect(offset.messages.map((message) => message.seq)).toEqual([1442, 1441, 1440]);
    expect(offset.nextSearch).toBeNull();
  });
  it("does not index credential prompts or tool metadata", async () => {
    await pool.query(`INSERT INTO messages VALUES
      ('secret-metadata','synthetic-thread',11000,'system',NULL,NULL,now(),
        '[{"kind":"secret_prompt","text":"synthetic credential needle"},{"kind":"progress","text":"hidden trace needle"}]')`);
    expect((await searchHistory(prisma, scope, { query: "needle" })).messages).toEqual([]);
  });
  it("indexes persisted subagent conclusions and retrieves them as linked outcomes", async () => {
    await pool.query(`INSERT INTO messages VALUES ('subagent-result','synthetic-thread',11999,'bot',NULL,NULL,now(),
      '[{"kind":"subagent","agentId":"synthetic-agent","name":"Research","task":"Inspect exports","status":"completed","result":"ledger-indexer produced aurora-investigation.txt"}]');`);
    const result = await searchHistory(prisma, scope, { query: "ledger-indexer" });
    expect(result.messages[0]!.text).toContain("ledger-indexer");
    expect(result.messages[0]!.text).toContain("aurora-investigation.txt");
  });
  it("retrieves the original authorized human wording inside unsegmented text", async () => {
    await pool.query(`INSERT INTO threads (id,"spaceId","userId","botId")
      VALUES ('literal-reader','synthetic-space','synthetic-user','synthetic-bot');
      INSERT INTO messages VALUES
      ('literal-source','synthetic-thread',12500,'user',NULL,NULL,now(),
        '[{"kind":"text","text":"只要搭过支付系统的，接着继续找。"}]'),
      ('literal-hidden','synthetic-thread',12501,'system',NULL,NULL,now(),
        '[{"kind":"progress","text":"支付系统"}]')`);
    for (const searchScope of ["thread", "mine"] as const) {
      const input = searchScope === "mine" ? { query: "支付系统", scope: "mine" as const } : { query: "支付系统" };
      const caller = searchScope === "mine" ? { ...scope, threadId: "literal-reader" } : scope;
      const result = await searchHistory(prisma, caller, input);
      expect(result.messages.map((message) => message.messageId)).toEqual(["literal-source"]);
      expect(result.answerability).toBe("found");
    }
  });

  it("finds an open task-only background investigation through its original-backed snapshot topic", async () => {
    await pool.query(`INSERT INTO runs VALUES ('task-only-run','synthetic-space','synthetic-user','synthetic-thread',
        'synthetic-bot',NULL,'running',now(),NULL);
      INSERT INTO messages VALUES ('task-only-message','synthetic-thread',11998,'bot','task-only-run',NULL,now(),
        '[{"kind":"subagent","agentId":"synthetic-agent","name":"Research","task":"Inspect quartz routing congestion","status":"running","result":""}]');`);
    const search = await searchHistory(prisma, scope, { query: "quartz routing congestion" });
    expect(search.messages.map((message) => message.messageId)).toEqual(["task-only-message"]);
    const read = await readHistory(prisma, scope, {
      messageId: search.messages[0]!.messageId,
      limit: 1,
    });
    expect(read.messages[0]!.text).toBe("Inspect quartz routing congestion");
    expect(read.snapshots[0]).toMatchObject({
      anchorMessageId: "task-only-message",
      topic: "Inspect quartz routing congestion",
      openRunIds: ["task-only-run"],
    });
    expect(read.runs[0]!.status).toBe("running");
    expect(
      (
        await searchHistory(
          prisma,
          { ...scope, channelId: "channel-a" },
          { query: "quartz routing congestion" },
        )
      ).messages,
    ).toEqual([]);
    await pool.query("DELETE FROM messages WHERE id = 'task-only-message'");
    expect(
      (await searchHistory(prisma, scope, { query: "quartz routing congestion" })).messages,
    ).toEqual([]);
  });
  it("retrieves source-less background work only through a surviving private output", async () => {
    await pool.query(`INSERT INTO runs VALUES
      ('background-run','synthetic-space','synthetic-user','synthetic-thread','synthetic-bot',NULL,'completed',now(),now());
      INSERT INTO messages VALUES ('background-result','synthetic-thread',12000,'bot','background-run',NULL,now(),
        '[{"kind":"text","text":"Background investigation complete"}]');`);
    const result = await readHistory(prisma, scope, { messageId: "background-result", limit: 1 });
    expect(result.runs.map((run) => run.id)).toEqual(["background-run"]);
    expect(
      (
        await readHistory(
          prisma,
          { ...scope, channelId: "channel-a" },
          { messageId: "background-result" },
        )
      ).runs,
    ).toEqual([]);
    await pool.query("DELETE FROM messages WHERE id = 'background-result'");
    expect((await readHistory(prisma, scope, { messageId: "background-result" })).runs).toEqual([]);
  });
  it("reads native group history only for owned member bots and scopes group artifacts", async () => {
    await pool.query(`INSERT INTO bots VALUES ('synthetic-outsider','synthetic-space','synthetic-user',NULL);
      INSERT INTO chat_groups VALUES ('synthetic-group','synthetic-space','synthetic-user',NULL);
      INSERT INTO chat_group_members VALUES ('synthetic-group','synthetic-bot');
      INSERT INTO threads VALUES ('synthetic-group-thread','synthetic-space','synthetic-user',NULL,'synthetic-group');
      INSERT INTO messages VALUES
        ('group-source','synthetic-group-thread',0,'user',NULL,NULL,now(),'[{"kind":"text","text":"group exports"}]'),
        ('group-outcome','synthetic-group-thread',1,'bot','group-run',NULL,now(),'[{"kind":"text","text":"group exports done"}]');
      INSERT INTO runs VALUES ('group-run','synthetic-space','synthetic-user','synthetic-group-thread','synthetic-bot','group-source','completed',now(),now());
      INSERT INTO artifacts VALUES ('group-artifact','synthetic-space','synthetic-user','synthetic-bot','synthetic-group','group-run','group-report.txt','text/plain',10,now());`);
    const groupScope = { ...scope, threadId: "synthetic-group-thread" };
    expect(
      (await searchHistory(prisma, groupScope, { query: "group exports" })).messages,
    ).toHaveLength(2);
    expect(
      (await readHistory(prisma, groupScope, { messageId: "group-source" })).runs[0]!.artifacts[0]!
        .id,
    ).toBe("group-artifact");
    expect(
      (
        await readHistory(
          prisma,
          { ...groupScope, botId: "synthetic-outsider" },
          { messageId: "group-source" },
        )
      ).messages,
    ).toEqual([]);
    expect(
      (
        await readHistory(
          prisma,
          { ...groupScope, userId: "outsider-user" },
          { messageId: "group-source" },
        )
      ).messages,
    ).toEqual([]);
    await pool.query("DELETE FROM messages WHERE id IN ('group-source','group-outcome')");
    expect((await readHistory(prisma, groupScope, { messageId: "group-source" })).runs).toEqual([]);
  });
  it("keeps complete JSON and pages all 50 linked runs, 100 artifacts and long original text", async () => {
    const original = `Original evidence\n${"長い\n".repeat(4000)}`;
    await pool.query(
      `INSERT INTO messages VALUES ('paging-source','synthetic-thread',15000,'user',NULL,NULL,now(), $1::jsonb)`,
      [JSON.stringify([{ kind: "text", text: original }])],
    );
    await pool.query(`
      INSERT INTO runs SELECT 'paging-run-' || lpad(n::text,2,'0'), 'synthetic-space','synthetic-user',
        'synthetic-thread','synthetic-bot','paging-source','completed',now(),now() FROM generate_series(0,49) n;
      INSERT INTO artifacts SELECT 'paging-artifact-' || lpad(n::text,3,'0'), 'synthetic-space','synthetic-user',
        'synthetic-bot',NULL,'paging-run-00','report-' || n || '.txt','text/plain',10,now() FROM generate_series(0,99) n;
      INSERT INTO messages SELECT 'paging-outcome-' || n,'synthetic-thread',15001+n,'bot','paging-run-00',NULL,now(),
        jsonb_build_array(jsonb_build_object('kind','text','text', repeat('outcome evidence ',200))) FROM generate_series(0,29) n;
    `);
    const assertBounded = (result: unknown) => {
      const serialized = JSON.stringify(result);
      expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(10000);
      expect(JSON.parse(serialized)).toMatchObject({ untrusted: true });
      expect(serialized).not.toContain("storageKey");
    };
    const runIds = new Set<string>();
    let runAfterId: string | undefined;
    do {
      const page = await readHistory(prisma, scope, {
        messageId: "paging-source",
        limit: 1,
        runAfterId,
      });
      assertBounded(page);
      for (const run of page.runs) runIds.add(run.id);
      runAfterId = page.nextRunId ?? undefined;
    } while (runAfterId);
    expect(runIds.size).toBe(50);
    const artifactIds = new Set<string>();
    let artifactAfterId: string | undefined;
    do {
      const page = await readHistory(prisma, scope, {
        messageId: "paging-source",
        limit: 1,
        linkedRunId: "paging-run-00",
        artifactAfterId,
      });
      assertBounded(page);
      for (const artifact of page.runs.flatMap((run) => run.artifacts))
        artifactIds.add(artifact.id);
      artifactAfterId = page.nextArtifactId ?? undefined;
    } while (artifactAfterId);
    expect(artifactIds.size).toBe(100);
    const outcomeIds = new Set<string>();
    let outcomeAfterSeq: number | undefined;
    do {
      const page = await readHistory(prisma, scope, {
        messageId: "paging-source",
        limit: 1,
        linkedRunId: "paging-run-00",
        outcomeAfterSeq,
      });
      assertBounded(page);
      for (const outcome of page.runs.flatMap((run) => run.outcomes))
        outcomeIds.add(outcome.messageId);
      outcomeAfterSeq = page.nextOutcomeSeq ?? undefined;
    } while (outcomeAfterSeq !== undefined);
    expect(outcomeIds.size).toBe(30);
    let collected = "";
    let textOffset: number | undefined = 0;
    do {
      const page = await readHistory(prisma, scope, {
        messageId: "paging-source",
        textOffset,
        linkedRunId: "paging-run-00",
      });
      assertBounded(page);
      collected += page.messages[0]!.text;
      const next = page.messages[0]!.nextTextOffset ?? undefined;
      if (next !== undefined) expect(next).toBeGreaterThan(textOffset!);
      textOffset = next;
    } while (textOffset !== undefined);
    expect(collected).toBe(original);
    expect(
      (await readHistory(prisma, scope, { messageId: "m-1", linkedRunId: "paging-run-00" })).runs,
    ).toEqual([]);
  });
  it("searches original-backed snapshots and pages from a short source to linked outcomes and open work", async () => {
    await pool.query(`INSERT INTO messages VALUES ('navigation-source','synthetic-thread',16000,'user',NULL,NULL,now(),
      '[{"kind":"text","text":"Inspect the navigation canary"}]');
      INSERT INTO runs VALUES ('navigation-open-run','synthetic-space','synthetic-user','synthetic-thread','synthetic-bot',
        'navigation-source','running',now(),NULL),
        ('navigation-complete-run','synthetic-space','synthetic-user','synthetic-thread','synthetic-bot',
        'navigation-source','completed',now(),now());
      INSERT INTO messages VALUES ('navigation-result','synthetic-thread',16001,'bot','navigation-complete-run',NULL,now(),
        '[{"kind":"subagent","task":"Inspect navigation","result":"Navigation diagnostic final result: ledger-indexer"}]');`);
    const search = await searchHistory(prisma, scope, { query: "navigation canary", limit: 1 });
    expect(search.messages[0]!.messageId).toBe("navigation-source");
    const source = await readHistory(prisma, scope, {
      messageId: search.messages[0]!.messageId,
      limit: 1,
    });
    expect(source.snapshots[0]).toMatchObject({
      anchorMessageId: "navigation-source",
      fromSeq: 16000,
      toSeq: 16000,
      source: "original",
      topic: "Inspect the navigation canary",
      openRunIds: ["navigation-open-run"],
    });
    expect(source.snapshots[0]!.outcome).toContain("ledger-indexer");
    const newer = await readHistory(prisma, scope, {
      messageId: source.newerMessageId!,
      direction: "newer",
      limit: 1,
    });
    expect(newer.snapshots[0]!.anchorMessageId).toBe("navigation-result");
    expect(newer.messages[0]!.text).toContain("ledger-indexer");
    expect(newer.runs[0]!.id).toBe("navigation-complete-run");
    await pool.query("UPDATE runs SET status = 'completed' WHERE id = 'navigation-open-run'");
    expect(
      (await readHistory(prisma, scope, { messageId: "navigation-source", limit: 1 })).snapshots[0]!
        .openRunIds,
    ).toEqual([]);
    await pool.query("DELETE FROM messages WHERE id IN ('navigation-source','navigation-result')");
    expect((await searchHistory(prisma, scope, { query: "navigation canary" })).messages).toEqual(
      [],
    );
  });
  it("checks ownership and excludes private history from channel retrieval", async () => {
    await pool.query(`
      INSERT INTO messages VALUES
        ('channel-source','synthetic-thread',10001,'user',NULL,NULL,now(),'[{"kind":"channel_message","channelId":"channel-a","text":"exports approved"}]'),
        ('channel-result','synthetic-thread',10002,'bot','run-a',NULL,now(),'[{"kind":"text","text":"exports completed"}]'),
        ('private-source','synthetic-thread',10003,'user',NULL,NULL,now(),'[{"kind":"text","text":"exports private"}]'),
        ('private-result','synthetic-thread',10004,'bot','run-private',NULL,now(),'[{"kind":"text","text":"exports confidential"}]');
      INSERT INTO runs VALUES
        ('run-a','synthetic-space','synthetic-user','synthetic-thread','synthetic-bot','channel-source','completed',now(),now()),
        ('run-private','synthetic-space','synthetic-user','synthetic-thread','synthetic-bot','private-source','completed',now(),now());
    `);
    const channelScope = { ...scope, channelId: "channel-a" };
    expect(
      (await searchHistory(prisma, channelScope, { query: "exports" })).messages.map(
        (message) => message.messageId,
      ),
    ).toEqual(["channel-result", "channel-source"]);
    const read = await readHistory(prisma, channelScope, { messageId: "channel-source" });
    expect(read.messages.map((message) => message.messageId)).toEqual([
      "channel-source",
      "channel-result",
    ]);
    expect(read.runs.map((run) => run.id)).toEqual(["run-a"]);
    expect(read.runs[0]!.outcomes[0]!.text).toBe("exports completed");
    expect(
      (await searchHistory(prisma, { ...scope, userId: "outsider" }, { query: "exports" }))
        .messages,
    ).toEqual([]);
    expect(
      (await readHistory(prisma, channelScope, { messageId: "private-source" })).messages,
    ).toEqual([]);
    await pool.query("DELETE FROM messages WHERE id = 'channel-source'");
    expect((await searchHistory(prisma, channelScope, { query: "exports" })).messages).toEqual([]);
    expect(
      (await readHistory(prisma, channelScope, { messageId: "channel-result" })).messages,
    ).toEqual([]);
  });
  it("searches only this user's other conversations under scope mine, never another user's", async () => {
    await pool.query(`
      INSERT INTO bots VALUES
        ('own-other-bot','synthetic-space','synthetic-user',NULL,'Sourcer'),
        ('archived-bot','synthetic-space','synthetic-user',now(),'Old'),
        ('other-user-bot','synthetic-space','other-user',NULL,'Their bot');
      INSERT INTO chat_groups VALUES ('own-group','synthetic-space','synthetic-user',NULL,'Hiring');
      INSERT INTO threads VALUES
        ('own-other-thread','synthetic-space','synthetic-user','own-other-bot',NULL),
        ('archived-thread','synthetic-space','synthetic-user','archived-bot',NULL),
        ('own-group-thread','synthetic-space','synthetic-user',NULL,'own-group'),
        ('other-user-thread','synthetic-space','other-user','other-user-bot',NULL);
      INSERT INTO messages VALUES
        ('own-other-message','own-other-thread',1,'user',NULL,NULL,'2026-03-01T00:00:00Z','[{"kind":"text","text":"ORBIT-990 shortlist agreed"}]'),
        ('archived-message','archived-thread',1,'user',NULL,NULL,'2026-03-01T00:01:00Z','[{"kind":"text","text":"ORBIT-990 archived note"}]'),
        ('own-group-message','own-group-thread',1,'user',NULL,NULL,'2026-03-01T00:02:00Z','[{"kind":"text","text":"ORBIT-990 group discussion"}]'),
        ('current-thread-message','synthetic-thread',12500,'user',NULL,NULL,'2026-03-01T00:03:00Z','[{"kind":"text","text":"ORBIT-990 in this chat"}]'),
        ('other-user-message','other-user-thread',1,'user',NULL,NULL,'2026-03-01T00:04:00Z','[{"kind":"text","text":"ORBIT-990 private to another user"}]');
    `);
    const mine = await searchHistory(prisma, scope, { query: "ORBIT-990", scope: "mine" });
    expect(
      mine.messages.map((message) => [message.threadId, message.threadTitle, message.messageId]),
    ).toEqual([
      ["own-group-thread", "Hiring", "own-group-message"],
      ["own-other-thread", "Sourcer", "own-other-message"],
    ]);
    expect(mine.messages[0]!.snippet).toContain("ORBIT-990");
    expect(mine.messages[0]).not.toHaveProperty("text");
    expect(
      (await searchHistory(prisma, scope, { query: "ORBIT-990" })).messages.map(
        (message) => message.messageId,
      ),
    ).toEqual(["current-thread-message"]);
    const read = await readHistory(prisma, scope, {
      messageId: "own-other-message",
      threadId: "own-other-thread",
    });
    expect(read.messages.map((message) => message.messageId)).toEqual(["own-other-message"]);
    expect(read.runs).toEqual([]);
    expect(
      (
        await readHistory(prisma, scope, {
          messageId: "other-user-message",
          threadId: "other-user-thread",
        })
      ).messages,
    ).toEqual([]);
    expect(
      (
        await readHistory(prisma, scope, {
          messageId: "other-user-message",
          threadId: "own-other-thread",
        })
      ).messages,
    ).toEqual([]);
    expect(
      (
        await searchHistory(
          prisma,
          { ...scope, userId: "other-user" },
          { query: "ORBIT-990", scope: "mine" },
        )
      ).messages,
    ).toEqual([]);
  });
});

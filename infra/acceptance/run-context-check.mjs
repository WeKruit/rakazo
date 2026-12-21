// What each run of a play actually carried, read from the target backend's stored session entries
// and checked against the one list (packages/agent/src/runtime/run-context.json,
// AGENTS.md Development standard 13), compactions included. Read-only SQL inside the target
// container, as release-cloud.sh's db_query does (DATABASE_URL never leaves it).
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LIST = JSON.parse(
  readFileSync(new URL("../../packages/agent/src/runtime/run-context.json", import.meta.url), "utf8"),
);
const CHECKED = LIST.items.filter((item) => item.when === "every" || item.when === "person");
const STAGE_APP = "wekruit-recruiting-test";

export async function servedRevision(base, strict, request = fetch) {
  try {
    const response = await request(`${base}/ready`, strict ? { redirect: "error" } : undefined);
    if (!strict || response.ok) return response.headers.get("x-rakazo-revision") ?? "unknown";
  } catch {
    // A local checkout cannot substitute for a response from the target API.
  }
  return "unknown";
}

/** Which items a run of this session kind must carry ("person": the run came from the recruiter). */
export function requiredItems(session, personRun) {
  return CHECKED.filter((item) => item.sessions.includes(session) && (item.when === "every" || personRun));
}

/**
 * Checks the stored entries of the play's chats (by group id) since `since` (ms). Each entry that
 * opens a run (it carries run facts) must hold every required item; after each compaction, the
 * next model step must be preceded by an entry that carries the run facts again.
 * Returns { runs, compactions, missing: [{ at, session, items }], afterCompaction: [{ at }] } or { notRun }.
 */
export function stageRunContext(groupIds, since, { url = process.env.RAKAZO_URL ?? "", sandbox = process.env.RAKAZO_SIM_REVIEW_SANDBOX, exec = spawnSync } = {}) {
  if (!groupIds.length) return { notRun: "no chats" };
  const markers = CHECKED.map((item) => item.marker);
  const sql = `select e.timestamp::bigint at, e.seq, e.body->>'timestamp' "sdkAt", t."activeRecruitingRoleId" is not null as role, s.id sid,
      case when t."activeRecruitingRoleId" is null and e.body->>'type' = 'user' and e.body#>>'{origin,kind}' = 'peer'
        then (
          select json_build_object('title', role.title, 'savedAt', floor(extract(epoch from f."updatedAt") * 1000))
          from session_inputs i
          join conversation_sessions src on src.id = i.payload#>>'{nativePeer,sourceSession}'
          join threads st on st.id = src."threadId" and st."userId" = t."userId" and st."spaceId" = t."spaceId"
          join runs r on r.id = i.payload#>>'{nativePeer,sourceRun}' and r."threadId" = st.id
          join recruiting_roles role on role.id = st."activeRecruitingRoleId"
            and role."userId" = t."userId" and role."spaceId" = t."spaceId"
          join external_effects f on f."runId" = r.id and f."spaceId" = t."spaceId"
          where i."sessionId" = s.id and i.kind = 'followUp' and i.payload->>'internal' = 'true'
            and i.payload#>>'{nativePeer,id}' = e.body#>>'{origin,msg_id}'
            and i.payload#>>'{nativePeer,promptId}' = e.body->>'promptId'
            and i.payload#>>'{nativePeer,sender}' = 'role-' || role.id
            and r."userId" = t."userId" and r."spaceId" = t."spaceId"
            and f.kind = 'recruiting_role' and f.status = 'completed' and f.result->>'status' = 'saved'
            and f.result->>'roleId' = role.id and f."updatedAt" <= i."createdAt"
            and extract(epoch from f."updatedAt") * 1000 <= e.timestamp
          order by f."updatedAt" desc limit 1
        ) end as "savedRole",
      case when t."activeRecruitingRoleId" is null and e.body->>'type' = 'assistant'
        then (
          -- The one public reply bound to the peer input this generation answered, with the same text.
          select floor(extract(epoch from bound."createdAt") * 1000) from (
            select m."createdAt", m.blocks, count(*) over () n
            from session_entries u
            join session_inputs i on i."sessionId" = s.id and i.kind = 'followUp' and i.payload->>'internal' = 'true'
              and i.payload#>>'{nativePeer,id}' = u.body#>>'{origin,msg_id}'
              and i.payload#>>'{nativePeer,promptId}' = u.body->>'promptId'
            join messages m on m."threadId" = t.id and m.role = 'bot'
              and m."runId" = i."operationId" and m."piEntryId" = i."piEntryId"
            where u."sessionId" = s.id and u.body#>>'{origin,kind}' = 'peer' and u.seq = (
              select max(p.seq) from session_entries p where p."sessionId" = s.id and p.seq < e.seq
                and p.body->>'type' = 'user' and not (p.body#>'{message,content}' @> '[{"type":"tool_result"}]'::jsonb))
          ) bound
          where bound.n = 1 and
            (select jsonb_agg(b->>'text' order by n) from jsonb_array_elements(bound.blocks) with ordinality v(b,n)
              where b->>'kind' = 'text' and b->>'text' <> '') =
            (select jsonb_agg(c->>'text' order by n) from jsonb_array_elements(e.body#>'{message,content}') with ordinality v(c,n)
              where c->>'type' = 'text' and c->>'text' <> '')
        ) end as "publishedAt",
      (e.body::text like '%"subtype": "compact_boundary"%' or e.body::text like '%"subtype":"compact_boundary"%') compact,
      (e.body->>'type') = 'assistant' assistant,
      (e.body->>'type') in ('user', 'attachment') and position('<run_facts>' in e.body::text) > 0 facts,
      position('This run started from: the person''s message' in e.body::text) > 0 person,
      array[${markers.map((m) => `position(${pgString(m)} in e.body::text) > 0`).join(", ")}] has
    from session_entries e join conversation_sessions s on s.id = e."sessionId" join threads t on t.id = s."threadId"
    where t."groupId" = any($1) and e.timestamp >= $2 order by s.id, e.seq`;
  const script = `import {createRequire} from 'module'; const {Client}=createRequire('/app/packages/db/package.json')('pg'); const c=new Client({connectionString:process.env.DATABASE_URL}); await c.connect(); await c.query('begin read only'); const r=await c.query(process.argv[1], [JSON.parse(process.argv[2]), Number(process.argv[3])]); console.log(JSON.stringify(r.rows)); await c.query('rollback'); await c.end();`;
  const args = ["--no-warnings", "--input-type=module", "-e", script, sql, JSON.stringify(groupIds), String(since)];
  const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 45_000 };
  try {
    let out;
    if (sandbox) {
      const launcher = fileURLToPath(new URL("../modal/branch_backend.py", import.meta.url));
      out = exec(process.env.RAKAZO_SIM_REVIEW_PYTHON || "python3", [launcher, "--run-context"],
        { ...options, input: JSON.stringify(args) });
    } else {
      if (!url.includes(STAGE_APP)) return { notRun: "not the shared stage" };
      const cli = process.env.RAKAZO_SIM_REVIEW_MODAL_BIN || "modal";
      const list = exec(cli, ["container", "list", "-e", "test", "--json"], options);
      const container = JSON.parse(list.stdout).find((c) => c.app_name === STAGE_APP)?.container_id;
      if (!container) return { notRun: "no stage container to read" };
      out = exec(cli, ["container", "exec", container, "--", "node", ...args], options);
    }
    if (out.status === 0) {
      const rows = JSON.parse(out.stdout);
      if (Array.isArray(rows)) return rows.length ? checkEntries(rows) : { notRun: "no stored entries for the play" };
    }
  } catch {
    // Transport diagnostics can contain private data.
  }
  return { notRun: "run context read failed" };
}

/** The check itself, over rows in session and time order (exported for its unit test). */
export function checkEntries(rows) {
  const result = { runs: 0, compactions: 0, missing: [], afterCompaction: [] };
  const roleUpdates = [];
  const replies = new Map();
  let pending;
  let session;
  for (const row of rows) {
    // SDK order, not storage time: a batch is stored after later entries were already generated.
    if (row.savedRole) roleUpdates.push({
      sid: row.sid,
      role: row.savedRole.title,
      savedAt: new Date(row.savedRole.savedAt).toISOString(),
      seq: Number(row.seq),
      receivedAt: row.sdkAt ? new Date(row.sdkAt).toISOString() : null,
    });
    if (row.publishedAt != null && row.sdkAt) replies.set(row.sid, [...(replies.get(row.sid) ?? []), {
      seq: Number(row.seq),
      generatedAt: new Date(row.sdkAt).toISOString(),
      publishedAt: new Date(Number(row.publishedAt)).toISOString(),
    }]);
    if (row.sid !== session) {
      if (pending) result.afterCompaction.push({ at: pending });
      pending = undefined;
      session = row.sid;
    }
    if (row.compact) {
      result.compactions++;
      pending = Number(row.at);
      continue;
    }
    if (row.facts) {
      result.runs++;
      pending = undefined;
      const kind = row.role ? "role" : "kruit";
      const items = requiredItems(kind, row.person)
        .filter((item) => !row.has[CHECKED.indexOf(item)])
        .map((item) => item.id);
      if (items.length) result.missing.push({ at: Number(row.at), session: kind, items });
    } else if (row.assistant && pending) {
      result.afterCompaction.push({ at: pending });
      pending = undefined;
    }
  }
  // Replies are shown only for a session that already holds a verified receipt.
  return roleUpdates.length
    ? { ...result, roleUpdates: roleUpdates.map(({ sid, ...update }) => ({ ...update, replies: replies.get(sid) ?? [] })) }
    : result;
}

function pgString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

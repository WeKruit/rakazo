// What each run of a play actually carried, read from the shared stage's stored session entries
// and checked against the one list (packages/adapters/src/agent-session/run-context.json,
// AGENTS.md Development standard 13), compactions included. Read-only SQL inside the stage
// container, as release-cloud.sh's db_query does (DATABASE_URL never leaves it).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LIST = JSON.parse(
  readFileSync(new URL("../../packages/adapters/src/agent-session/run-context.json", import.meta.url), "utf8"),
);
const CHECKED = LIST.items.filter((item) => item.when === "every" || item.when === "person");
const STAGE_APP = "wekruit-recruiting-test";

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
export function stageRunContext(groupIds, since, { url = process.env.RAKAZO_URL ?? "", exec = spawnSync } = {}) {
  if (!url.includes(STAGE_APP)) return { notRun: "not the shared stage" };
  if (!groupIds.length) return { notRun: "no chats" };
  const list = exec("modal", ["container", "list", "-e", "test", "--json"], { encoding: "utf8" });
  const container = (() => {
    try {
      return JSON.parse(list.stdout).find((c) => c.app_name === STAGE_APP)?.container_id;
    } catch {
      return undefined;
    }
  })();
  if (!container) return { notRun: "no stage container to read" };
  const markers = CHECKED.map((item) => item.marker);
  const sql = `select e.timestamp::bigint at, t."activeRecruitingRoleId" is not null as role, s.id sid,
      (e.body::text like '%"subtype": "compact_boundary"%' or e.body::text like '%"subtype":"compact_boundary"%') compact,
      (e.body->>'type') = 'assistant' assistant,
      (e.body->>'type') in ('user', 'attachment') and position('<run_facts>' in e.body::text) > 0 facts,
      position('This run started from: the person''s message' in e.body::text) > 0 person,
      array[${markers.map((m) => `position(${pgString(m)} in e.body::text) > 0`).join(", ")}] has
    from session_entries e join conversation_sessions s on s.id = e."sessionId" join threads t on t.id = s."threadId"
    where t."groupId" = any($1) and e.timestamp >= $2 order by s.id, e.seq`;
  const script = `import {createRequire} from 'module'; const {Client}=createRequire('/app/packages/db/package.json')('pg'); const c=new Client({connectionString:process.env.DATABASE_URL}); await c.connect(); await c.query('begin read only'); const r=await c.query(process.argv[1], [JSON.parse(process.argv[2]), Number(process.argv[3])]); console.log(JSON.stringify(r.rows)); await c.query('rollback'); await c.end();`;
  const out = exec(
    "modal",
    ["container", "exec", container, "--", "node", "--no-warnings", "--input-type=module", "-e", script, sql, JSON.stringify(groupIds), String(since)],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const text = (out.stdout ?? "").trim();
  if (!text.startsWith("[")) return { notRun: `stage read failed: ${(out.stderr || text).slice(0, 160)}` };
  return checkEntries(JSON.parse(text));
}

/** The check itself, over rows in session and time order (exported for its unit test). */
export function checkEntries(rows) {
  const result = { runs: 0, compactions: 0, missing: [], afterCompaction: [] };
  let pending;
  let session;
  for (const row of rows) {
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
  return result;
}

function pgString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

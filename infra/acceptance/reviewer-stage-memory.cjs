// Executed in the staging API image by reviewer-stage-memory.py. Only a live synthetic
// session can authorize its own newly opened role; no cookie or secret is returned.
const { Client } = require("pg");

async function observation(db, { email, groupId, sessionProof, startedAt, searchEvidence }) {
  await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const {
    rows: [role],
  } = await db.query(
    `
    SELECT t.id, t."activeRecruitingRoleId" AS "roleId", g."spaceId", g."userId", transaction_timestamp() AS "observedAt"
    FROM chat_groups g JOIN threads t ON t."groupId" = g.id AND t."spaceId" = g."spaceId" AND t."userId" = g."userId"
    JOIN public."user" u ON u.id = g."userId"
    WHERE g.id = $1 AND g.id LIKE 'role-%' AND u.email = $2
      AND u.email ~ '^kruit-sim-[a-z0-9-]+-[0-9]{13}-[a-z0-9]{1,4}@example[.]com$'
      AND u."createdAt" >= now() - interval '6 hours'
      AND g."createdAt" >= to_timestamp($3::double precision / 1000)
      AND EXISTS (SELECT 1 FROM public."session" s WHERE s."userId" = u.id AND s."expiresAt" > now()
        AND encode(sha256(convert_to(s.token,'UTF8')), 'hex') = $4)`,
    [groupId, email, startedAt, sessionProof],
  );
  if (!role) throw new Error("Outside the review session");
  const scope = [role.userId, role.spaceId, "group:" + groupId];
  const { rows: memory } = await db.query(
    `SELECT path, revision, content, "updatedAt" FROM memory_documents
    WHERE "userId" = $1 AND "spaceId" = $2 AND scope = $3 AND path = 'MEMORY.md'`,
    scope,
  );
  const { rows: referencedArtifacts } = await db.query(
    `SELECT a.id, a.version, a.hash, a.size FROM artifacts a
    WHERE a."userId" = $1 AND a."spaceId" = $2 AND a."groupId" = $4
      AND split_part(a."mimeType",';',1) IN ('text/markdown','text/plain') AND a.size BETWEEN 1 AND 65536
      AND EXISTS (SELECT 1 FROM memory_documents m WHERE m."userId"=$1 AND m."spaceId"=$2 AND m.scope=$3
        AND m.path='MEMORY.md' AND strpos(m.content, a.id) > 0)`,
    [...scope, groupId],
  );
  const { rows: effects } = await db.query(
    `SELECT e.kind, e.status, count(*)::int AS count FROM external_effects e
    JOIN runs r ON r.id=e."runId" WHERE r."threadId"=$1 AND r."userId"=$2 AND r."spaceId"=$3 GROUP BY e.kind,e.status`,
    [role.id, role.userId, role.spaceId],
  );
  const { rows: candidateNotes } = await db.query(
    `SELECT id, "candidateKey", body, "artifactIds", "updatedAt" FROM recruiting_candidate_notes
     WHERE "ownerUserId"=$1 AND "spaceId"=$2 AND "roleId"=$3 AND "deletedAt" IS NULL
     ORDER BY "candidateKey","createdAt",id`,
    [role.userId, role.spaceId, role.roleId],
  );
  const record = {
    groupId,
    memory,
    referencedArtifacts,
    candidateNotes,
    effects,
    observedAt: role.observedAt,
  };
  if (!searchEvidence) return record;
  const selected = await db.query(
    'SELECT id, revision, "currentRevisionId" FROM recruiting_roles WHERE id=$1 AND "userId"=$2 AND "spaceId"=$3',
    [role.roleId, role.userId, role.spaceId],
  );
  if (!selected.rowCount) throw new Error("Role record unavailable");
  const rows = async (sql) => (await db.query(sql, [role.roleId])).rows;
  record.search = {
    role: selected.rows[0],
    revisions: await rows(
      'SELECT id, revision, criteria, "createdAt" FROM recruiting_role_revisions WHERE "roleId"=$1 ORDER BY revision',
    ),
    requests: await rows(
      'SELECT "sourceMessageId", target, "afterRound", "createdAt", "stoppedAt" FROM recruiting_search_requests WHERE "roleId"=$1 ORDER BY "sourceSeq"',
    ),
    rounds: await rows(
      'SELECT round, "candidateKeys", "createdAt", "approvedAt", "approvalSource" FROM recruiting_calibration_rounds WHERE "roleId"=$1 ORDER BY round',
    ),
    people: await rows(
      'SELECT "candidateKey", consideration, verdict FROM recruiting_candidates WHERE "roleId"=$1 ORDER BY "candidateKey"',
    ),
    assessments: await rows(
      'SELECT "candidateKey", "requirementsRevision", "exaEvidence", "updatedAt" FROM recruiting_assessments WHERE "roleId"=$1 ORDER BY "requirementsRevision","candidateKey"',
    ),
    occurrences: await rows(
      'SELECT "candidateKey", "pageId", "rowIndex", "linkedinUrl", "profileSourceEffectId" FROM recruiting_candidate_occurrences WHERE "roleId"=$1 ORDER BY "pageId","rowIndex"',
    ),
  };
  record.search.inputs = (
    await db.query(
      `SELECT i.id,i.kind,i.trigger,i."messageId",i."createdAt",i."deliveredAt"
       FROM session_inputs i JOIN conversation_sessions s ON s.id=i."sessionId"
       WHERE s."threadId"=$1 AND s."userId"=$2 AND s."spaceId"=$3 ORDER BY i."createdAt", i.id`,
      [role.id, role.userId, role.spaceId],
    )
  ).rows;
  record.search.receipts = (
    await db.query(
      `SELECT e.id,e."idempotencyKey",e."createdAt",e."updatedAt",e.status,
        COALESCE(e.request #> '{2,args}', e.request #> '{2,arguments}') AS arguments,
        COALESCE(e.result->'providerResult', e.result) AS envelope
      FROM external_effects e JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
      LEFT JOIN recruiting_role_revisions rev ON rev.id=r."initialRecruitingRoleRevisionId"
      CROSS JOIN LATERAL (SELECT COALESCE(e.request #> '{2,route}',e.request->3) AS binding) route
      JOIN mcp_servers srv ON srv.id=route.binding->>'resourceId' AND srv."userId"=r."userId"
        AND srv."spaceId"=r."spaceId" AND srv.revision::text=route.binding->>'resourceRevision'
      WHERE r."userId"=$2 AND r."spaceId"=$3 AND (r."threadId"=$1 OR rev."roleId"=$4)
        AND route.binding->>'toolName'='agent_run' AND route.binding->>'connectorId'='mcp'
        AND srv.transport='streamable_http' AND srv.endpoint ~ '^https://mcp[.]exa[.]ai(/|$)'
      ORDER BY e."createdAt", e.id`,
      [role.id, role.userId, role.spaceId, role.roleId],
    )
  ).rows.map(({ envelope, arguments: args, ...receipt }) => {
    let body = envelope?.structuredContent;
    if (!body) {
      const value = envelope?.content?.find((part) => part.type === "text")?.text;
      try {
        body = value ? JSON.parse(value) : envelope;
      } catch {
        body = null;
      }
    }
    return {
      ...receipt,
      input: args?.input,
      requestedRunId: args?.runId,
      binding: envelope?.recruitingSearchBinding,
      runId: body?.id,
      providerStatus: body?.status,
      costDollars: body?.costDollars,
      output: body?.output && {
        structured: body.output.structured,
        grounding: body.output.grounding,
      },
    };
  });
  return record;
}

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    console.log(JSON.stringify(await observation(db, JSON.parse(process.argv[1]))));
  } finally {
    await db.end();
  }
}
if (require.main === undefined)
  main().catch(() => {
    process.exitCode = 1;
  });
else module.exports = { observation };

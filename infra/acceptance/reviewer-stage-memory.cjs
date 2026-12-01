// Executed in the staging API image by reviewer-stage-memory.py. Only a live synthetic
// session can authorize its own newly opened role; no cookie or secret is returned.
const { Client } = require("pg");

async function observation(db, { email, groupId, sessionProof, startedAt }) {
  await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const {
    rows: [role],
  } = await db.query(
    `
    SELECT t.id, g."spaceId", g."userId", transaction_timestamp() AS "observedAt"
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
  return { groupId, memory, referencedArtifacts, effects, observedAt: role.observedAt };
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

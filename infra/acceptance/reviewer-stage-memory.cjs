// Executed in the staging API image by reviewer-stage-memory.py. Only a live synthetic
// session can authorize its own newly opened role; no cookie or secret is returned.

// Mirror the role_link message anchor used by the web shell. A saved group report
// lives in the role conversation; the Results table has its own route.
function roleChatSource(groupId, messageId) {
  return {surface:"role_chat",path:`/app/g/${encodeURIComponent(groupId)}?m=${encodeURIComponent(messageId)}`};
}

// Both the initial account limit and an explicit account lookup can reach the
// current role or the same recruiter's Kruit conversation.
const accountSessions = `
  SELECT s.id,t."groupId",CASE WHEN t.id=selected.id THEN 'role_chat' ELSE 'main_chat' END AS surface
  FROM threads selected JOIN threads t ON t."userId"=selected."userId" AND t."spaceId"=selected."spaceId"
    AND (t.id=selected.id OR t."groupId"=$6)
  JOIN conversation_sessions s ON s."threadId"=t.id AND s."userId"=t."userId" AND s."spaceId"=t."spaceId"
  WHERE selected.id=$1 AND selected."userId"=$2 AND selected."spaceId"=$3 AND selected."activeRecruitingRoleId"=$4`;
function accountSessionArgs(role, startedAt) {
  const digest = require("node:crypto").createHash("sha256").update(JSON.stringify([role.spaceId, role.userId])).digest("hex");
  return [role.id,role.userId,role.spaceId,role.roleId,startedAt,"recruiting-global-"+digest];
}

async function accountSpendingReads(db, role, startedAt) {
  const {rows} = await db.query(
    `WITH sessions AS (${accountSessions}), calls AS (
       SELECT e."sessionId", e.seq, call->>'id' AS id, s."groupId", s.surface
       FROM sessions s
       JOIN session_entries e ON e."sessionId"=s.id AND e.type='claude' AND e.body->>'type'='assistant'
         AND e.timestamp >= $5
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.body#>'{message,content}')='array'
         THEN e.body#>'{message,content}' ELSE '[]'::jsonb END) call
       WHERE call->>'type'='tool_use' AND call->>'name'='mcp__recruiting__recruiting_account_spending'
     )
     SELECT response.timestamp, calls.surface, calls."groupId", result->'content' AS content
     FROM calls JOIN session_entries response ON response."sessionId"=calls."sessionId"
       AND response.seq>calls.seq AND response.type='claude' AND response.body->>'type'='user'
       AND response.body#>'{message,content}' @> jsonb_build_array(jsonb_build_object('type','tool_result','tool_use_id',calls.id))
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(response.body#>'{message,content}')='array'
       THEN response.body#>'{message,content}' ELSE '[]'::jsonb END) result
     WHERE result->>'type'='tool_result' AND result->>'tool_use_id'=calls.id AND result->>'is_error' IS DISTINCT FROM 'true'
     ORDER BY response.timestamp`,
    accountSessionArgs(role, startedAt),
  );
  return rows.flatMap(({timestamp, surface, groupId, content}) => (Array.isArray(content) ? content : []).flatMap(part => {
    if (part?.type !== "text") return [];
    let result;
    try { result = JSON.parse(part.text); } catch { return []; }
    if (result?.scope !== "account" || result.period !== "calendar_month_utc" || result.currency !== "USD") return [];
    const monthly = result.monthly;
    if (!monthly || !Number.isFinite(monthly.spentUsd) ||
       !(monthly.capUsd === null || Number.isFinite(monthly.capUsd)) ||
       !(monthly.remainingUsd === null || Number.isFinite(monthly.remainingUsd)) ||
       typeof monthly.resetsAt !== "string" || !Number.isFinite(Date.parse(monthly.resetsAt))) return [];
    return [{at:new Date(Number(timestamp)).toISOString(), conversation:{surface, groupId}, scope:"account", period:"calendar_month_utc", currency:"USD",
      monthly:{spentUsd:monthly.spentUsd,capUsd:monthly.capUsd,remainingUsd:monthly.remainingUsd,resetsAt:new Date(monthly.resetsAt).toISOString()}}];
  }));
}

async function accountLimitFacts(db, role, startedAt) {
  const {rows:frames} = await db.query(
    `WITH sessions AS (${accountSessions})
     SELECT e.timestamp,s.surface,s."groupId", e.body#>>'{message,content,0,text}' AS context
     FROM sessions s JOIN session_entries e ON e."sessionId"=s.id
     WHERE e.timestamp >= $5 AND e.type='claude' AND e.body->>'type'='user'
       AND e.body#>>'{message,content,0,text}' LIKE '%<run_facts>%'
     ORDER BY e.timestamp`,
    accountSessionArgs(role, startedAt),
  );
  return frames.flatMap(({timestamp, surface, groupId, context}) => {
      let envelope;
      try { envelope = JSON.parse(context); } catch { return []; }
      const facts = Array.isArray(envelope?.conversationContext) &&
        envelope.conversationContext.find(part => typeof part === "string" && part.startsWith("<run_facts>\n"));
      if (!facts) return [];
      const limit = facts.split("\n").find(line =>
        line.startsWith("The monthly account-wide spending cap for all paid work combined is USD ") ||
        line === "No monthly account-wide spending cap applies to paid work on this account.");
      return limit ? [{at: new Date(Number(timestamp)).toISOString(), conversation:{surface,groupId}, limit}] : [];
    });
}

async function readRoleMemory(db, role, groupId) {
  const scope = [role.userId, role.spaceId, "group:" + groupId];
  const { rows: memory } = await db.query(
    `SELECT path, revision, content, "updatedAt" FROM memory_documents
    WHERE "userId" = $1 AND "spaceId" = $2 AND scope = $3 ORDER BY path`,
    scope,
  );
  const { rows: referencedArtifacts } = await db.query(
    `SELECT a.id, a.version, a.hash, a.size FROM artifacts a
    WHERE a."userId" = $1 AND a."spaceId" = $2 AND a."groupId" = $4
      AND split_part(a."mimeType",';',1) IN ('text/markdown','text/plain') AND a.size BETWEEN 1 AND 65536
      AND EXISTS (SELECT 1 FROM memory_documents m WHERE m."userId"=$1 AND m."spaceId"=$2 AND m.scope=$3
        AND strpos(m.content, a.id) > 0)`,
    [...scope, groupId],
  );
  return { memory, referencedArtifacts };
}

async function observation(db, { email, groupId, threadId, roleId, sessionProof, startedAt, searchEvidence, reportingSearch }) {
  await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const {
    rows: [role],
  } = await db.query(
    `
    SELECT t.id, t."activeRecruitingRoleId" AS "roleId", g."spaceId", g."userId", transaction_timestamp() AS "observedAt"
    FROM chat_groups g JOIN threads t ON t."groupId" = g.id AND t."spaceId" = g."spaceId" AND t."userId" = g."userId"
    JOIN recruiting_roles r ON r.id=t."activeRecruitingRoleId" AND r."spaceId"=g."spaceId" AND r."userId"=g."userId"
    JOIN public."user" u ON u.id = g."userId"
    WHERE g.id = $1 AND t.id = $5 AND r.id = $6 AND u.email = $2
      AND u.email ~ '^kruit-sim-[a-z0-9-]+-[0-9]{13}-[a-z0-9]{1,4}@example[.]com$'
      AND u."createdAt" >= now() - interval '6 hours'
      AND g."createdAt" >= to_timestamp($3::double precision / 1000)
      AND EXISTS (SELECT 1 FROM public."session" s WHERE s."userId" = u.id AND s."expiresAt" > now()
        AND encode(sha256(convert_to(s.token,'UTF8')), 'hex') = $4)`,
    [groupId, email, startedAt, sessionProof, threadId, roleId],
  );
  if (!role) throw new Error("Outside the review session");
  const { memory, referencedArtifacts } = await readRoleMemory(db, role, groupId);
  const { rows: effects } = await db.query(
    `SELECT e.kind, e.status, count(*)::int AS count FROM external_effects e
    JOIN runs r ON r.id=e."runId" WHERE r."threadId"=$1 AND r."userId"=$2 AND r."spaceId"=$3 GROUP BY e.kind,e.status`,
    [role.id, role.userId, role.spaceId],
  );
  const { rows: reads } = await db.query(
    `SELECT e.id, e."updatedAt", receipt.body->>'defaultMailbox' AS "defaultMailbox", receipt.body->'senders' AS senders
     FROM external_effects e JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
     JOIN recruiting_role_revisions rev ON rev.id=r."initialRecruitingRoleRevisionId"
     CROSS JOIN LATERAL (SELECT e.result#>'{structuredContent,result}' AS body) receipt
     WHERE r."threadId"=$1 AND r."userId"=$2 AND r."spaceId"=$3 AND rev."roleId"=$4
       AND e."createdAt">=to_timestamp($5::double precision / 1000) AND e.status='completed'
       AND e.request#>>'{2,route,connectorId}'='mcp'
       AND e.request#>>'{2,route,toolName}'='native_instantly_ensure_sender'
       AND e.request#>>'{2,args,operation}'='read'
     ORDER BY e."updatedAt", e.id`,
    [role.id, role.userId, role.spaceId, role.roleId, startedAt],
  );
  const senderReads = reads.flatMap(({ id, updatedAt, defaultMailbox, senders }) => {
    if (!defaultMailbox || !Array.isArray(senders)) return [];
    const sender = senders.find((item) => item?.email === defaultMailbox);
    const name = sender?.displayName;
    if (typeof name !== "string" || !name.trim() || name.includes("@")) return [];
    return [{
      effectId: id, completedAt: updatedAt, displayName: name,
      ...(["active", "unavailable", "provisioning"].includes(sender.state) ? { state: sender.state } : {}),
      ...(typeof sender.usable === "boolean" ? { usable: sender.usable } : {}),
    }];
  });
  const { rows: candidateNotes } = await db.query(
    `SELECT id, "candidateKey", body, "artifactIds", "updatedAt" FROM recruiting_candidate_notes
     WHERE "ownerUserId"=$1 AND "spaceId"=$2 AND "roleId"=$3 AND "deletedAt" IS NULL
     ORDER BY "candidateKey","createdAt",id`,
    [role.userId, role.spaceId, role.roleId],
  );
  // A scoped approver chose this role's candidate and exact external address. If a historical
  // mail card predates candidateBindings, require a completed Calendar booking for the same
  // incoming original and an attendee with the unique full name in this role's Results.
  const { rows: confirmedOriginals } = await db.query(
    `SELECT DISTINCT sent.email->>'providerMessageId' AS "sentMessageId", m.email->>'providerMessageId' AS "messageId",
       m.source_id AS "sourceId",m.email->>'providerThreadId' AS "threadId",m.email->>'sender' AS address,
       candidate.key AS "candidateKey", disposition.result AS disposition
     FROM recruiting_inbox_messages m JOIN recruiting_inbox_messages sent ON sent.role_id=m.role_id
       AND sent.user_id=m.user_id AND sent.space_id=m.space_id AND sent.source_id=m.source_id
       AND sent.source_kind='observed' AND sent.direction='sent' AND sent.email->>'providerThreadId'=m.email->>'providerThreadId'
       AND sent.email->>'eaccount'=m.email->>'eaccount' AND sent.email->>'date' <= m.email->>'date' AND sent.email->'recipients'=jsonb_build_array(m.email->>'sender')
     JOIN mcp_servers srv ON srv.id=m.source_id AND srv."userId"=m.user_id AND srv."spaceId"=m.space_id AND srv.endpoint='https://gmailmcp.googleapis.com/mcp/v1'
     JOIN runs sendrun ON sendrun."threadId"=$4 AND sendrun."userId"=m.user_id AND sendrun."spaceId"=m.space_id
     JOIN external_effects card ON card."runId"=sendrun.id AND card."spaceId"=m.space_id AND card.status IN ('completed','uncertain')
       AND card.kind='mcp__'||srv.slug||'__send_message' AND card.request->>'mailbox'=sent.email->>'eaccount'
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(card.result->'emails')='array' THEN card.result->'emails' ELSE '[]'::jsonb END) delivery
     CROSS JOIN LATERAL (SELECT card.request->'candidateBindings'->(m.email->>'sender') AS binding) named
     CROSS JOIN LATERAL (
       SELECT named.binding->>'candidateKey' AS key WHERE named.binding->>'roleId'=m.role_id AND named.binding->>'sourceId'=m.source_id
       UNION
       SELECT min(o."candidateKey") FROM external_effects plan JOIN runs pr ON pr.id=plan."runId" AND pr."threadId"=$4 AND pr."userId"=$1 AND pr."spaceId"=$2
       JOIN external_effects event ON event.id=plan.result->>'bookingEffectId' AND event."spaceId"=pr."spaceId" AND event.status='completed'
       JOIN recruiting_candidate_occurrences o ON o."roleId"=$3 AND o.name=plan.request#>>'{input,candidate,name}'
       WHERE named.binding IS NULL AND plan.kind='recruiting_scheduling_plan' AND plan."spaceId"=$2 AND plan.request#>>'{input,roleId}'=$3
         AND plan.request#>>'{input,originalEmail,sourceId}'=m.source_id AND plan.request#>>'{input,originalEmail,providerMessageId}'=m.email->>'providerMessageId'
         AND plan.request#>>'{input,candidate,email}'=m.email->>'sender'
         AND event.result#>>'{structuredContent,status}'='confirmed'
         AND event.result#>'{structuredContent,attendees}' @> jsonb_build_array(jsonb_build_object('email',m.email->>'sender','displayName',o.name))
       GROUP BY plan.id HAVING count(DISTINCT o."candidateKey")=1
     ) candidate
     LEFT JOIN external_effects disposition ON disposition.kind='recruiting_mail_disposition' AND disposition."spaceId"=m.space_id
       AND disposition.status='completed' AND disposition.result->>'sourceId'=m.source_id
       AND disposition.result->>'providerMessageId'=m.email->>'providerMessageId'
       AND EXISTS (SELECT 1 FROM runs dr WHERE dr.id=disposition."runId" AND dr."userId"=$1 AND dr."spaceId"=$2 AND dr."threadId"=$4)
     WHERE m.user_id=$1 AND m.space_id=$2 AND m.role_id=$3 AND m.source_kind='observed' AND m.direction='received'
       AND m.email->>'sender' LIKE '%@branch-mail.example.test'
       AND delivery->>'status'='sent' AND delivery->>'to'=m.email->>'sender' AND delivery#>'{result,structuredContent,sent}'='true'::jsonb
       AND delivery#>>'{result,structuredContent,threadId}'=sent.email->>'providerThreadId'
       AND delivery#>>'{result,structuredContent,messageId}'=sent.email->>'providerMessageId'
       AND EXISTS (SELECT 1 FROM recruiting_candidates person WHERE person."roleId"=$3 AND person."candidateKey"=candidate.key)`,
    [role.userId,role.spaceId,role.roleId,role.id],
  );
  const record = {
    roleId:role.roleId,
    threadId:role.id,
    confirmedOriginals,
    groupId,
    memory,
    referencedArtifacts,
    candidateNotes,
    effects,
    senderReads,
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
  // Full profiles the agent saved for this role's people (recruiting_profiles save/save_many).
  record.search.savedProfiles = (await db.query(
    `SELECT p."personKey", p.provider, p."sourceEffectId", p."fetchedAt", p.profile->>'headline' AS headline,
       jsonb_array_length(COALESCE(p.profile->'experience','[]')) AS positions,
       jsonb_array_length(COALESCE(p.profile->'education','[]')) AS education
     FROM recruiting_saved_profiles p
     WHERE p."ownerUserId"=$2 AND p."spaceId"=$3
       AND p."personKey" IN (SELECT "candidateKey" FROM recruiting_candidates WHERE "roleId"=$1)
     ORDER BY p."personKey"`,
    [role.roleId, role.userId, role.spaceId],
  )).rows;
  if (reportingSearch) {
    record.search.accountLimits = await accountLimitFacts(db, role, startedAt);
    record.search.accountSpendingReads = await accountSpendingReads(db, role, startedAt);
    record.search.subsetMessages = (await db.query(
      `SELECT m.id,m.seq,m."createdAt",block->'result' AS report
       FROM messages m JOIN threads t ON t.id=m."threadId"
       CROSS JOIN LATERAL jsonb_array_elements(m.blocks) block
       WHERE t.id=$1 AND t."userId"=$2 AND t."spaceId"=$3 AND m.role='bot'
         AND m."createdAt">=to_timestamp($4::double precision / 1000)
         AND block->>'kind'='candidate_subset' AND block#>>'{result,roleId}'=$5
       ORDER BY m.seq`,
      [role.id,role.userId,role.spaceId,startedAt,role.roleId],
    )).rows.map(row => ({...row, source:roleChatSource(groupId, row.id)}));
    record.search.charges = (await db.query(
      `SELECT u."callId",u.provider,u."costUsd",u."createdAt",e.result->'recruitingSearchBinding' AS binding
       FROM usage_records u JOIN external_effects e ON e."spaceId"=u."spaceId" AND e."recruitingExaSource"
         AND e.result#>>'{recruitingSearchBinding,creationKey}'=e."idempotencyKey"
         AND u."callId"=concat('credits:',u.provider,':',e.result#>>'{recruitingSearchBinding,runId}')
       JOIN runs r ON r.id=e."runId" AND r."spaceId"=u."spaceId" AND r."userId"=u."userId"
       WHERE u."userId"=$1 AND u."spaceId"=$2 AND e.result#>>'{recruitingSearchBinding,roleId}'=$3
         AND u."usageSource"='provider_receipt' AND u.unit='credits'
       ORDER BY u."createdAt"`,
      [role.userId,role.spaceId,role.roleId],
    )).rows;
    // A report can be opened directly from its original role message in Kruit.
    // Bind the source and user-visible answer to the same account, role and human turn.
    const mainReads = `
      SELECT n.id,n."threadId",s.id AS session,g.id AS "mainGroupId",n."createdAt",n."completedAt",
        ARRAY(SELECT m.id FROM messages m WHERE m."threadId"=n."threadId" AND m."runId"=n.id AND m.role='bot'
          AND EXISTS (SELECT FROM jsonb_array_elements(m.blocks) block WHERE block->>'kind'='text')) AS answers
      FROM runs n JOIN conversation_sessions s ON s."threadId"=n."threadId" AND s."botId"=n."botId"
        AND s."spaceId"=n."spaceId" AND s."userId"=n."userId"
      JOIN threads t ON t.id=s."threadId" AND t."userId"=s."userId" AND t."spaceId"=s."spaceId"
      JOIN chat_groups g ON g.id=t."groupId" AND g."userId"=t."userId" AND g."spaceId"=t."spaceId"
      JOIN messages ask ON ask.id=n."sourceMessageId" AND ask."threadId"=t.id AND ask.role='user'
      WHERE n."userId"=$1 AND n."spaceId"=$2 AND g.id LIKE 'recruiting-global-%'
        AND n."createdAt">=to_timestamp($3::double precision/1000)`;
    const readArgs = [role.userId,role.spaceId,startedAt,role.id,groupId];
    record.search.directReportReads = (await db.query(
      `WITH main AS (${mainReads})
       SELECT n."mainGroupId",n.answers AS "visibleMessageIds",m.id AS "linkMessageId",
         src.id AS "sourceMessageId",b->>'groupId' AS "sourceGroupId",'latest_report' AS method
       FROM main n JOIN messages m ON m."threadId"=n."threadId" AND m."runId"=n.id AND m.role='bot'
       CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
       JOIN messages src ON src.id=b->>'messageId' AND src."threadId"=$4 AND src.role='bot'
       WHERE m."clientNonce" LIKE 'role-report:%' AND b->>'kind'='role_link' AND b->>'groupId'=$5`,
      readArgs,
    )).rows.map(({sourceGroupId,...read}) => ({...read, source:roleChatSource(sourceGroupId, read.sourceMessageId)}));
    const originalReads = (await db.query(
      `WITH main AS (${mainReads})
       SELECT n."mainGroupId",n.answers AS "visibleMessageIds",src.id AS "sourceMessageId",call->>'name' AS tool,out->'content' AS content
       FROM main n JOIN session_entries e ON e."sessionId"=n.session AND e.body->>'type'='assistant'
         AND e.timestamp BETWEEN extract(epoch FROM n."createdAt")*1000 AND extract(epoch FROM n."completedAt")*1000
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.body#>'{message,content}')='array'
         THEN e.body#>'{message,content}' ELSE '[]'::jsonb END) call
       LEFT JOIN messages src ON src.id=call#>>'{input,messageId}' AND src."threadId"=$4 AND src.role='bot'
       JOIN session_entries response ON response."sessionId"=n.session AND response.seq>e.seq AND response.body->>'type'='user'
         AND response.timestamp<=extract(epoch FROM n."completedAt")*1000
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(response.body#>'{message,content}')='array'
         THEN response.body#>'{message,content}' ELSE '[]'::jsonb END) out
       WHERE call->>'type'='tool_use' AND (
         (call->>'name'='mcp__recruiting__read_history' AND call#>>'{input,threadId}'=$4 AND src.id IS NOT NULL)
         OR (call->>'name'='mcp__recruiting__recruiting_candidates' AND call#>>'{input,operation}'='list'
           AND call#>'{input,brief}'='true'::jsonb AND call#>>'{input,roleId}'=$5))
         AND out->>'type'='tool_result' AND out->>'tool_use_id'=call->>'id' AND out->>'is_error' IS DISTINCT FROM 'true'`,
      [...readArgs.slice(0,4),role.roleId],
    )).rows;
    for (const {content,tool,...read} of originalReads) {
      for (const part of Array.isArray(content) ? content : []) {
        if (part.type !== "text") continue;
        let original;
        try {
          const output = JSON.parse(part.text);
          if (tool === "mcp__recruiting__recruiting_candidates") {
            const original = output.originalRoleReport;
            const published = original?.latestPublishedReport;
            if (published && original.references?.roleId === role.roleId && original.references.groupId === groupId &&
                original.references.threadId === role.id && original.references.publishedMessageId === published.messageId &&
                original.references.roleRevisionId === output.roleRevisionId && published.result?.roleId === role.roleId &&
                published.result.roleRevisionId === output.roleRevisionId &&
                original.references.roleChatLinks?.publishedReport === roleChatSource(groupId, published.messageId).path) {
              record.search.directReportReads.push({...read,method:"brief_report",sourceMessageId:published.messageId,
                originalReport:published.result,source:roleChatSource(groupId,published.messageId)});
            }
            continue;
          }
          original = output.messages.find(m => m.messageId === read.sourceMessageId);
        }
        catch { continue; }
        if (original?.role === "bot" && original.text && original.textOffset === 0 && original.truncated === false)
          record.search.directReportReads.push({...read,method:"read_history",originalText:original.text,
            source:roleChatSource(groupId, read.sourceMessageId)});
      }
    }
    record.search.mainReturns = (await db.query(
      `SELECT i.id,i."operationId",i."createdAt",i."deliveredAt",i.payload->>'text' AS body,
          i.payload->'nativePeer' AS receipt, g.id AS "mainGroupId",
          ARRAY(SELECT m.id FROM messages m WHERE m."threadId"=s."threadId" AND m."runId"=i."operationId"
            AND m.role='bot' ORDER BY m.seq) AS "visibleMessageIds"
       FROM session_inputs i JOIN conversation_sessions s ON s.id=i."sessionId"
       JOIN threads t ON t.id=s."threadId" AND t."userId"=s."userId" AND t."spaceId"=s."spaceId"
       JOIN chat_groups g ON g.id=t."groupId" AND g."userId"=t."userId" AND g."spaceId"=t."spaceId"
       WHERE s."userId"=$1 AND s."spaceId"=$2 AND g.id LIKE 'recruiting-global-%'
         AND i.trigger='bot_message' AND i.payload#>>'{nativePeer,sender}'=$3
         AND i."createdAt" >= to_timestamp($4::double precision / 1000)
       ORDER BY i."createdAt",i.id`,
      [role.userId,role.spaceId,"role-"+role.roleId,startedAt],
    )).rows;
  }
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
  ).rows.map(providerReceipt);
  return record;
}

function providerReceipt({ envelope, arguments: args, ...receipt }) {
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
    // The people search's MCP agent_run takes its request as top-level arguments.
    input: args?.input ?? args,
    requestedRunId: args?.runId,
    binding: envelope?.recruitingSearchBinding,
    runId: body?.id,
    providerStatus: body?.status,
    ...(Number.isFinite(body?.request?.budget?.maxCostDollars)
      ? { providerCallMaxCostUsd: body.request.budget.maxCostDollars } : {}),
    costDollars: body?.costDollars,
    output: body?.output && {
      structured: body.output.structured,
      grounding: body.output.grounding,
    },
  };
}

async function main() {
  const { Client } = require("pg");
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
else module.exports = { readRoleMemory, observation, accountSpendingReads, accountLimitFacts, roleChatSource, providerReceipt };

import { MessageBlock, RecruitingCandidateSubsetResultSchema, type RoleReportReferences, roleChatPath, roleDetailPath } from "@rakazo/contracts";
import { BACKGROUND_RUN_TRIGGERS } from "@rakazo/core";
import type { HistoryScope, PrismaClient } from "@rakazo/db";
import { Prisma, historyVisibility } from "@rakazo/db";

/** Cite only verbatim criterion sources from the recruiter's own conversation for this role. */
export async function roleReportEvidence(
  db: Pick<PrismaClient, "$queryRaw">,
  scope: HistoryScope,
  roleId: string,
) {
  const sources = await db.$queryRaw<{ messageId: string; quote: string }[]>(Prisma.sql`
    SELECT DISTINCT m.id AS "messageId", ref->>'quote' AS quote
    FROM recruiting_roles r
    JOIN threads t ON t.id=r."sourceThreadId" AND t."activeRecruitingRoleId"=r.id
      AND t."userId"=r."userId" AND t."spaceId"=r."spaceId"
    JOIN recruiting_role_revisions v ON v.id=r."currentRevisionId" AND v."roleId"=r.id
    CROSS JOIN LATERAL jsonb_array_elements(v.criteria) criterion
    CROSS JOIN LATERAL jsonb_array_elements(criterion->'sourceRefs') ref
    JOIN messages m ON m.id=ref->'anchor'->>'messageId' AND m."threadId"=t.id
      AND m.role='user' AND m."botId" IS NULL
    WHERE ${historyVisibility(scope)} AND r.id=${roleId} AND r."archivedAt" IS NULL
      AND ref->>'kind' IN ('original_material','recruiter_verified') AND ref->'anchor'->>'kind'='message'
      AND length(trim(ref->>'quote'))>0
      AND NOT EXISTS (SELECT FROM external_messages e WHERE e."threadMessageId"=m.id)
      AND EXISTS (SELECT FROM jsonb_array_elements(m.blocks) b
        WHERE b->>'kind'='text' AND strpos(b->>'text',ref->>'quote')>0)
    ORDER BY 1,2`);
  const report = await readRoleReport(db, scope, roleId, scope);
  return {
    threadId: scope.threadId,
    roleMemoryPage: roleDetailPath(roleId),
    sources,
    ...(report?.latestPublishedReport ? { latestPublishedReport: report.latestPublishedReport } : {}),
    ...(report?.latestSavedRoleDraft ? { latestSavedRoleDraft: report.latestSavedRoleDraft } : {}),
  };
}

/** The directory and the report tool address the same original messages in the active role.
 * A text reply is the role's own wording; only a published subset can attest group membership. */
export async function readRoleReport(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<HistoryScope, "spaceId" | "userId">,
  roleId: string,
  authorScope?: HistoryScope,
  referencesOnly = false,
) {
  if (authorScope?.channelId) return null;
  // Each kind has a different source of authority. Seek the newest eligible message for each
  // independently; a membership or run check on every historical chat message is unnecessary.
  type Kind = "candidate_subset" | "role_reply" | "role_emails";
  const latest = (kind: Kind, predicate: Prisma.Sql) => Prisma.sql`(
    SELECT m.id AS "messageId", m."createdAt", ${kind}::text AS kind, ${referencesOnly ? Prisma.sql`NULL::jsonb` : Prisma.sql`m.blocks`} AS blocks
    FROM messages m WHERE m."threadId"=t.id AND m.role='bot' AND ${predicate}
      AND EXISTS (SELECT FROM chat_group_members member WHERE member."groupId"=g.id AND member."botId"=m."botId")
      AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId"=m.id)
      ${authorScope ? Prisma.sql`AND ${historyVisibility(authorScope)} AND m."botId"=${authorScope.botId}` : Prisma.empty}
    ORDER BY m.seq DESC LIMIT 1)`;
  const subsetMessage = latest("candidate_subset", Prisma.sql`m.blocks @> jsonb_build_array(jsonb_build_object(
    'kind','candidate_subset','result',jsonb_build_object('roleId',r.id,'roleRevisionId',r."currentRevisionId")))`);
  const currentRoleRun = Prisma.sql`EXISTS (
    SELECT FROM runs n WHERE n.id=m."runId" AND n."threadId"=t.id AND n."spaceId"=r."spaceId"
      AND n."userId"=r."userId" AND n."botId"=m."botId" AND n."initialRecruitingRoleRevisionId"=r."currentRevisionId"
      AND n.trigger NOT IN (${Prisma.join(BACKGROUND_RUN_TRIGGERS)}))`;
  const roleReply = latest("role_reply", Prisma.sql`${currentRoleRun}
    AND EXISTS (SELECT FROM jsonb_array_elements(m.blocks) b WHERE b->>'kind'='text' AND length(trim(b->>'text'))>0)`);
  // Only the reporting role attests its own saved draft. Directory reads stay unchanged.
  const savedDraft = authorScope && !referencesOnly
    ? Prisma.sql`UNION ALL ${latest("role_emails", Prisma.sql`${currentRoleRun} AND m.blocks @> '[{"kind":"role_emails"}]'::jsonb`)}`
    : Prisma.empty;
  const messages = await db.$queryRaw<{
    messageId: string; roleId: string; roleRevisionId: string; threadId: string; groupId: string;
    kind: Kind; blocks: Prisma.JsonValue; createdAt: Date;
  }[]>(Prisma.sql`
    SELECT chosen."messageId", chosen."createdAt", r.id AS "roleId", r."currentRevisionId" AS "roleRevisionId",
      t.id AS "threadId", g.id AS "groupId", chosen.kind, chosen.blocks
    FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId" AND t."activeRecruitingRoleId"=r.id
      AND t."spaceId"=r."spaceId" AND t."userId"=r."userId"
    JOIN chat_groups g ON g.id=t."groupId" AND g."spaceId"=t."spaceId" AND g."userId"=t."userId" AND g."archivedAt" IS NULL
    CROSS JOIN LATERAL (${subsetMessage} UNION ALL ${roleReply} ${savedDraft}) chosen
    WHERE r.id=${roleId} AND r."spaceId"=${actor.spaceId} AND r."userId"=${actor.userId} AND r."archivedAt" IS NULL`);
  const first = messages[0];
  if (!first) return null;
  const references: RoleReportReferences = {
    roleId: first.roleId, roleRevisionId: first.roleRevisionId, groupId: first.groupId, threadId: first.threadId,
  };
  const published = messages.find((row) => row.kind === "candidate_subset");
  const reply = messages.find((row) => row.kind === "role_reply");
  if (published) references.publishedMessageId = published.messageId;
  if (reply) references.replyMessageId = reply.messageId;
  references.roleChatLinks = {
    ...(published ? { publishedReport: roleChatPath(first.groupId, published.messageId) } : {}),
    ...(reply ? { latestReply: roleChatPath(first.groupId, reply.messageId) } : {}),
  };
  const blocks = (raw: Prisma.JsonValue | undefined) => Array.isArray(raw)
    ? raw.filter((b): b is Prisma.JsonObject => !!b && typeof b === "object" && !Array.isArray(b)) : [];
  const subset = blocks(published?.blocks).filter((b) => b.kind === "candidate_subset")
    .map((b) => RecruitingCandidateSubsetResultSchema.safeParse(b.result))
    .find((r) => r.success && r.data.roleRevisionId === first.roleRevisionId && r.data.roleId === first.roleId);
  const text = blocks(reply?.blocks).filter((b) => b.kind === "text" && typeof b.text === "string")
    .map((b) => b.text).join("\n\n");
  const draft = messages.find((row) => row.kind === "role_emails");
  const preview = draft && MessageBlock.safeParse(blocks(draft.blocks).find((b) => b.kind === "role_emails"));
  return {
    references,
    ...(published && subset?.success ? { latestPublishedReport: { messageId: published.messageId, result: subset.data } } : {}),
    ...(reply && text ? { latestRoleReply: { messageId: reply.messageId, text } } : {}),
    ...(draft && preview?.success && preview.data.kind === "role_emails" ? {
      latestSavedRoleDraft: {
        roleId, roleRevisionId: draft.roleRevisionId, messageId: draft.messageId,
        savedAt: draft.createdAt, stepCount: preview.data.emails.length,
      },
    } : {}),
  };
}

/** Exact public text blocks a role can preserve as an artifact. Reuse the history reader's
 * actor, membership and channel boundaries; hidden work and external transcripts are ineligible. */
export async function roleMessageTextBlocks(
  prisma: Pick<PrismaClient, "$queryRaw">,
  scope: HistoryScope,
  roleId: string,
  messageId: string,
  currentRequestId?: string | null,
): Promise<string[]> {
  const [row] = await prisma.$queryRaw<{ blocks: Prisma.JsonValue }[]>(Prisma.sql`
    SELECT m.blocks FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${historyVisibility(scope)} AND m.id = ${messageId} AND t."activeRecruitingRoleId" = ${roleId}
      AND (m.seq < ${scope.searchBeforeSeq ?? 0} OR m.id = ${currentRequestId ?? null})
      AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId" = m.id)
      AND ((m.role = 'user' AND m."botId" IS NULL) OR (m.role = 'bot' AND EXISTS (
        SELECT FROM runs r WHERE r.id = m."runId" AND r."threadId" = t.id
          AND r."spaceId" = t."spaceId" AND r."userId" = t."userId"
          AND r.trigger NOT IN (${Prisma.join(BACKGROUND_RUN_TRIGGERS)})
          AND (r."initialRecruitingRoleRevisionId" IS NULL OR EXISTS (
            SELECT FROM recruiting_role_revisions rev WHERE rev.id = r."initialRecruitingRoleRevisionId"
              AND rev."roleId" = ${roleId}
          ))
      )))
  `);
  if (!Array.isArray(row?.blocks)) return [];
  return (row.blocks as MessageBlock[]).flatMap((b) => (b.kind === "text" ? [b.text] : []));
}

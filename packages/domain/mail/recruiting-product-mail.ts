import type { Actor } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { Prisma } from "@rakazo/db";

type MailOwner = Pick<Actor, "userId" | "spaceId">;
export const candidateMailDispatchLock = (scope: MailOwner) => ["candidate-mail", scope.spaceId, scope.userId];

/** Take this before thread and run locks, in the same order as dispatch. */
export async function lockCandidateMailDispatch(tx: Prisma.TransactionClient, owner: MailOwner) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(candidateMailDispatchLock(owner))}, 0))`;
}

/** The original effect owns its compact, rebuilt recipient evidence and its access policy. */
export function nativeCampaignReceiptsSql(spaces: Prisma.Sql) {
  return Prisma.sql`SELECT e."runId",e."spaceId",e."campaignContactReceipt" FROM external_effects e
      WHERE e."spaceId" IN (${spaces}) AND e.status='completed'
        AND e.kind IN ('instantly__instantly__activate_campaign','instantly__instantly__get_campaign')
        AND e."campaignContactReceipt" IS NOT NULL`;
}

/** Resolve only runs with actual delivery evidence, before joining to role sessions. */
export function campaignReceiptThreadsSql(spaces: Prisma.Sql) {
  return Prisma.sql`SELECT e."spaceId", op."userId", op."threadId", e."campaignContactReceipt"
    FROM (${nativeCampaignReceiptsSql(spaces)}) e
    JOIN runs op ON op.id=e."runId" AND op."spaceId"=e."spaceId"`;
}

export const nativeCampaignDeliverySql = Prisma.sql`e."campaignContactReceipt" IS NOT NULL
  AND e."campaignContactReceipt"->>'campaign'=c."campaignId"
  AND (e."campaignContactReceipt"->>'connection' IS NULL
       OR e."campaignContactReceipt"->>'connection'=c."mcpServerId")`;

export const nativeSentMailTimesSql = Prisma.sql`jsonb_each_text(e."campaignContactReceipt"->'delivered')`;

/**
 * Adds product_mail_events(role, person, direction, at) to a query with the actor's roles
 * CTE (id and thread_id). Only unambiguous identity and dated provider observations count.
 */
export function productMailSql(
  actor: Actor,
  roleIds: readonly string[] | undefined,
  keys: readonly string[] | undefined,
  directory = false,
) {
  return Prisma.sql`
    mail_roles AS MATERIALIZED (
      SELECT r.* FROM roles r
      WHERE true
        ${roleIds?.length ? Prisma.sql`AND r.id IN (${Prisma.join(roleIds)})` : Prisma.empty}
        ${keys?.length ? Prisma.sql`AND EXISTS (SELECT 1 FROM ${directory ? Prisma.sql`directory_people` : Prisma.sql`recruiting_candidates`} c WHERE c."roleId" = r.id AND c."candidateKey" IN (${Prisma.join(keys)}))` : Prisma.empty}
    ),
    role_campaigns AS MATERIALIZED (
      SELECT c.* FROM recruiting_role_campaigns c JOIN mail_roles r ON r.id = c."roleId"
      WHERE c."spaceId" = ${actor.spaceId} AND c."userId" = ${actor.userId}
    ),
    -- Both sides of product_mail_events are built once: the planner guesses one row for each and
    -- otherwise re-reads every mail source per address (40 s+ for a 222 x 2,824 join on stage).
    candidate_addresses AS MATERIALIZED (
      SELECT "roleId", email, min(person) AS person FROM (
        SELECT c."roleId", lower(btrim(l.value->>'email')) AS email, l.key AS person
        FROM role_campaigns c CROSS JOIN LATERAL jsonb_each(
          CASE WHEN jsonb_typeof(c.state->'leads') = 'object' THEN c.state->'leads' ELSE '{}'::jsonb END
        ) l JOIN recruiting_candidates rc ON rc."roleId" = c."roleId" AND rc."candidateKey" = l.key
        UNION ALL
        ${directory ? Prisma.sql`SELECT d."roleId", d."outreachEmail", d."candidateKey" FROM directory_people d JOIN mail_roles r ON r.id=d."roleId" WHERE d."outreachEmail" IS NOT NULL UNION ALL` : Prisma.empty}
        SELECT c."roleId", lower(c."contactEmail"), c."candidateKey"
        FROM recruiting_candidates c JOIN mail_roles r ON r.id=c."roleId"
        WHERE c."contactEmail" IS NOT NULL
        UNION ALL
        SELECT o."roleId", lower(btrim(o.email)), o."candidateKey"
        FROM recruiting_candidate_occurrences o JOIN mail_roles r ON r.id = o."roleId"
        WHERE o.email IS NOT NULL
        UNION ALL
        SELECT c."roleId", p.email, c."candidateKey"
        FROM recruiting_candidates c JOIN mail_roles r ON r.id = c."roleId"
        JOIN recruiting_saved_profiles p ON p."personKey" = c."candidateKey"
          AND p."ownerUserId" = ${actor.userId} AND p."spaceId" = ${actor.spaceId}
      ) addresses WHERE email <> '' GROUP BY "roleId", email HAVING min(person) = max(person)
    ),
    -- Scope the two kinds of dated send receipts using the space/kind/status index before joining
    -- role runs. Most runs contain no mail and must not probe their whole effect history.
    campaign_delivery_receipts AS MATERIALIZED (${campaignReceiptThreadsSql(Prisma.sql`${actor.spaceId}::text`)}),
    gmail_delivery_receipts AS MATERIALIZED (
      SELECT e."runId", coalesce(e.result#>'{structuredContent,result}',e.result->'structuredContent') AS payload
      FROM external_effects e
      WHERE e."spaceId"=${actor.spaceId} AND e.status='completed'
        AND e.kind=ANY(ARRAY(
          SELECT 'mcp__' || s.slug || '__send_message' FROM mcp_servers s
          WHERE s."userId"=${actor.userId} AND s."spaceId"=${actor.spaceId} AND s.endpoint=${GMAIL_MCP_ENDPOINT}
        ))
    ),
    gmail_receipt_threads AS MATERIALIZED (
      SELECT op."threadId", g.payload FROM gmail_delivery_receipts g
      JOIN runs op ON op.id = g."runId" AND op."userId" = ${actor.userId} AND op."spaceId" = ${actor.spaceId}
      WHERE g.payload->'sent' = 'true'::jsonb AND nullif(g.payload->>'messageId', '') IS NOT NULL
    ),
    observed_mail AS MATERIALIZED (
      SELECT m.role_id, a.email, m.direction, m.message_at AS at
      FROM recruiting_inbox_messages m JOIN mail_roles r ON r.id = m.role_id
      CROSS JOIN LATERAL unnest(m.addresses) a(email)
      WHERE m.user_id = ${actor.userId} AND m.space_id = ${actor.spaceId} AND m.message_at IS NOT NULL
      UNION ALL
      SELECT c."roleId", lower(btrim(sent.key)), 'sent',
        sent.value::timestamptz AT TIME ZONE 'UTC'
      FROM role_campaigns c JOIN mail_roles r ON r.id = c."roleId"
      JOIN campaign_delivery_receipts e ON e."threadId" = r.thread_id AND e."userId" = ${actor.userId}
        AND e."spaceId" = ${actor.spaceId} AND ${nativeCampaignDeliverySql}
      CROSS JOIN LATERAL ${nativeSentMailTimesSql} sent
      UNION ALL
      SELECT r.id, lower(btrim(g.payload->>'to')), 'sent',
        CASE WHEN pg_input_is_valid(g.payload->>'sentAt', 'timestamp with time zone')
          THEN (g.payload->>'sentAt')::timestamptz AT TIME ZONE 'UTC' END
      FROM gmail_receipt_threads g JOIN mail_roles r ON r.thread_id = g."threadId"
    ),
    product_mail_events AS (
      SELECT a."roleId" AS role, a.person, m.direction, m.at
      FROM observed_mail m JOIN candidate_addresses a ON a."roleId" = m.role_id AND a.email = m.email
      WHERE m.at IS NOT NULL
    ),`;
}

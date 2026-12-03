import type { Actor } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { Prisma } from "./client.js";

/** Narrow completed deliveries by the indexed space/kind/status before joining role runs. */
export function nativeCampaignReceiptsSql(spaces: Prisma.Sql) {
  return Prisma.sql`SELECT e."runId",e."spaceId",e.kind,e.status,e.request,e.result FROM external_effects e
      WHERE e."spaceId" IN (${spaces}) AND e.status='completed'
        AND e.kind IN ('instantly__instantly__activate_campaign','instantly__instantly__get_campaign')
        AND e.result#>>'{structuredContent,source}'='local_native_instantly_rest'`;
}

/** A native activation names campaignId; subsequent campaign reads use the supplier's id. */
export const nativeCampaignDeliverySql = Prisma.sql`e.status='completed'
  AND e.kind IN ('instantly__instantly__activate_campaign', 'instantly__instantly__get_campaign')
  AND e.result#>>'{structuredContent,source}'='local_native_instantly_rest'
  AND CASE e.kind WHEN 'instantly__instantly__activate_campaign' THEN e.result#>>'{structuredContent,result,campaignId}'
    WHEN 'instantly__instantly__get_campaign' THEN COALESCE(e.result#>>'{structuredContent,result,id}',e.result#>>'{structuredContent,result,campaignId}') END=c."campaignId"
  AND (e.kind<>'instantly__instantly__get_campaign' OR
    COALESCE(e.request#>>'{2,route,resourceId}',e.request#>>'{3,resourceId}')=c."mcpServerId")`;

export const nativeSentMailTimesSql = Prisma.sql`jsonb_each_text(CASE WHEN jsonb_typeof(e.result#>'{structuredContent,result,emailedAt}') = 'object'
  THEN e.result#>'{structuredContent,result,emailedAt}' ELSE '{}'::jsonb END)`;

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
    candidate_addresses AS (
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
        SELECT c."roleId", lower(btrim(p.profile->>'email')), c."candidateKey"
        FROM recruiting_candidates c JOIN mail_roles r ON r.id = c."roleId"
        JOIN recruiting_saved_profiles p ON p."personKey" = c."candidateKey"
          AND p."ownerUserId" = ${actor.userId} AND p."spaceId" = ${actor.spaceId}
      ) addresses WHERE email <> '' GROUP BY "roleId", email HAVING min(person) = max(person)
    ),
    -- Scope the two kinds of dated send receipts using the space/kind/status index before joining
    -- role runs. Most runs contain no mail and must not probe their whole effect history.
    campaign_delivery_receipts AS MATERIALIZED (${nativeCampaignReceiptsSql(Prisma.sql`${actor.spaceId}::text`)}),
    gmail_delivery_receipts AS MATERIALIZED (
      SELECT e."runId", coalesce(e.result#>'{structuredContent,result}',e.result->'structuredContent') AS payload
      FROM external_effects e
      WHERE e."spaceId"=${actor.spaceId} AND e.status='completed'
        AND e.kind=ANY(ARRAY(
          SELECT 'mcp__' || s.slug || '__send_message' FROM mcp_servers s
          WHERE s."userId"=${actor.userId} AND s."spaceId"=${actor.spaceId} AND s.endpoint=${GMAIL_MCP_ENDPOINT}
        ))
    ),
    observed_mail AS (
      SELECT m.role_id, lower(btrim(a.email)) AS email, m.direction, m.message_at AS at
      FROM recruiting_inbox_messages m JOIN mail_roles r ON r.id = m.role_id
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN m.direction = 'received' THEN jsonb_build_array(m.email->>'sender')
          WHEN m.direction = 'sent' AND jsonb_typeof(m.email->'recipients') = 'array'
            THEN m.email->'recipients' ELSE '[]'::jsonb END
      ) a(email)
      WHERE m.user_id = ${actor.userId} AND m.space_id = ${actor.spaceId} AND m.message_at IS NOT NULL
      UNION ALL
      SELECT c."roleId", lower(btrim(sent.key)), 'sent',
        CASE WHEN pg_input_is_valid(sent.value, 'timestamp with time zone') THEN sent.value::timestamptz AT TIME ZONE 'UTC' END
      FROM role_campaigns c JOIN mail_roles r ON r.id = c."roleId"
      JOIN runs op ON op."threadId" = r.thread_id AND op."userId" = ${actor.userId} AND op."spaceId" = ${actor.spaceId}
      JOIN campaign_delivery_receipts e ON e."runId" = op.id AND ${nativeCampaignDeliverySql}
      CROSS JOIN LATERAL ${nativeSentMailTimesSql} sent
      WHERE e.result#>'{structuredContent,result,emailed}' ? sent.key
      UNION ALL
      SELECT r.id, lower(btrim(g.payload->>'to')), 'sent',
        CASE WHEN pg_input_is_valid(g.payload->>'sentAt', 'timestamp with time zone')
          THEN (g.payload->>'sentAt')::timestamptz AT TIME ZONE 'UTC' END
      FROM mail_roles r JOIN runs op ON op."threadId" = r.thread_id AND op."userId" = ${actor.userId} AND op."spaceId" = ${actor.spaceId}
      JOIN gmail_delivery_receipts g ON g."runId" = op.id
      WHERE g.payload->'sent' = 'true'::jsonb AND nullif(g.payload->>'messageId', '') IS NOT NULL
    ),
    product_mail_events AS (
      SELECT a."roleId" AS role, a.person, m.direction, m.at
      FROM observed_mail m JOIN candidate_addresses a ON a."roleId" = m.role_id AND a.email = m.email
      WHERE m.at IS NOT NULL
    ),`;
}

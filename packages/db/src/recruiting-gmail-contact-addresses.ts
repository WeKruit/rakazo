import type { Actor } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { Prisma } from "./client.js";

type Owner = Pick<Actor, "spaceId" | "userId">;
type Thread = { sourceId: string; providerThreadId?: string | null; eaccount?: string | null };
type Binding = {
  roleId: string;
  candidateKey: string;
  address: string;
  threadId: string;
  sourceId: string;
  mailbox: string;
  sentId: string;
};
type AddressDb = Pick<Prisma.TransactionClient, "$queryRaw">;

/** Independent per-recipient delivery and its Sent original in this account, role and mailbox. */
export function reviewedGmailDeliveriesSql(
  owner: Owner,
  addresses?: readonly string[],
  includeSubmittedAttachment = false,
) {
  const mailbox = includeSubmittedAttachment
    ? Prisma.sql`COALESCE(m.email->>'eaccount', CASE WHEN m.thread_key::jsonb->>0=m.source_id
        AND m.thread_key::jsonb->>1 IS NOT DISTINCT FROM m.organization_id
        AND m.thread_key::jsonb->>3=m.email->>'providerThreadId' THEN m.thread_key::jsonb->>2 END)`
    : Prisma.sql`m.email->>'eaccount'`;
  return Prisma.sql`SELECT r.id AS "roleId",r."sourceThreadId",m.source_id AS "sourceId",m.email->>'providerThreadId' AS "threadId",
        m.email->>'providerMessageId' AS "sentId",${mailbox} AS mailbox,delivery->>'to' AS address,
        e.request->'candidateBindings'->(delivery->>'to') AS selected
        ${includeSubmittedAttachment ? Prisma.sql`,m.id AS inbox_id,e.id AS effect_id,op."initialRecruitingRoleRevisionId" AS dispatch_revision_id,
          e.request,delivery#>'{result,structuredContent,attachment}' AS submitted` : Prisma.empty}
      FROM recruiting_roles r JOIN runs op ON op."threadId"=r."sourceThreadId" AND op."userId"=r."userId" AND op."spaceId"=r."spaceId"
      JOIN external_effects e ON e."runId"=op.id AND e."spaceId"=op."spaceId"
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.result->'emails')='array' THEN e.result->'emails' ELSE '[]'::jsonb END) delivery
      JOIN recruiting_inbox_messages m ON m.user_id=r."userId" AND m.space_id=r."spaceId" AND m.role_id=r.id
        AND m.source_kind='observed' AND m.direction='sent'
        AND m.email->>'providerMessageId'=delivery#>>'{result,structuredContent,messageId}'
        AND m.email->>'providerThreadId'=delivery#>>'{result,structuredContent,threadId}'
        AND ${mailbox}=delivery#>>'{result,structuredContent,from}'
        AND m.email->'recipients'=jsonb_build_array(delivery->>'to')
      JOIN mcp_servers s ON s.id=m.source_id AND s."userId"=m.user_id AND s."spaceId"=m.space_id AND s.endpoint=${GMAIL_MCP_ENDPOINT}
      WHERE r."userId"=${owner.userId} AND r."spaceId"=${owner.spaceId} AND r."archivedAt" IS NULL
        AND e.kind='mcp__'||s.slug||'__send_message' AND e.request ? 'emails' AND e.result ? 'emails'
        ${addresses ? Prisma.sql`AND delivery->>'to'=ANY(${[...addresses]}::text[])` : Prisma.empty} AND e.status IN ('completed','uncertain')
        AND delivery->>'status'='sent' AND delivery#>'{result,structuredContent,sent}'='true'::jsonb
        AND delivery#>>'{result,structuredContent,to}'=delivery->>'to' AND e.request->>'mailbox'=delivery#>>'{result,structuredContent,from}'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.request->'emails')='array' THEN e.request->'emails' ELSE '[]'::jsonb END) item WHERE item->'to'=jsonb_build_array(delivery->>'to'))`;
}

function addressBindings(owner: Owner, addresses?: readonly string[]) {
  return Prisma.sql`WITH delivered AS MATERIALIZED (${reviewedGmailDeliveriesSql(owner, addresses)})
    SELECT DISTINCT "roleId",selected->>'candidateKey' AS "candidateKey",address,"threadId","sourceId",mailbox,"sentId"
      FROM delivered WHERE selected->>'roleId'="roleId" AND selected->>'sourceId'="sourceId"
    UNION
    SELECT d."roleId", c.result->>'candidateKey', d.address,d."threadId",d."sourceId",d.mailbox,d."sentId"
      FROM delivered d JOIN runs op ON op."threadId"=d."sourceThreadId" AND op."userId"=${owner.userId} AND op."spaceId"=${owner.spaceId}
      JOIN external_effects c ON c."runId"=op.id AND c."spaceId"=op."spaceId" AND c.kind='recruiting_contact_address' AND c.status='completed'
        AND c.result->>'roleId'=d."roleId" AND c.result->>'sourceId'=d."sourceId" AND c.result->>'sentId'=d."sentId"
        AND c.result->>'address'=d.address AND c.result->>'mailbox'=d.mailbox AND c.result->>'threadId'=d."threadId"`;
}

/** Only the matching original thread can disambiguate a shared contact address. */
export async function reviewedCandidateAddresses(
  db: AddressDb,
  owner: Owner,
  roleId: string,
  addresses: readonly string[],
  original?: Thread,
  roleChosenByRecruiter = false,
) {
  if (!addresses.length) return [];
  const found = await db.$queryRaw<Binding[]>`${addressBindings(owner, addresses)}`;
  return addresses.flatMap((address) => {
    const claims = found.filter((b) => b.address === address && (!roleChosenByRecruiter || b.roleId===roleId));
    const exact = original
      ? claims.filter(
          (b) =>
            b.sourceId === original.sourceId &&
            b.threadId === original.providerThreadId &&
            b.mailbox === original.eaccount,
        )
      : [];
    if (exact.length && !exact.some((b) => b.roleId === roleId))
      return [{ ...exact[0]!, candidateKey: "", ambiguous: true }];
    if (exact.length)
      return exact
        .filter((b) => b.roleId === roleId)
        .map((b) => ({
          ...b,
          ambiguous: exact.some(
            (other) => other.roleId !== roleId || other.candidateKey !== b.candidateKey,
          ),
        }));
    const local = claims.filter((b) => b.roleId === roleId);
    if (!local.length) return [];
    const ambiguous =
      new Set(claims.map((x) => JSON.stringify([x.roleId, x.candidateKey]))).size > 1;
    return local.map((b) => ({ ...b, ambiguous }));
  });
}

export async function roleContactAddressRows(
  db: AddressDb,
  actor: Owner,
  roleId: string,
  candidateKeys: readonly string[],
) {
  if (!candidateKeys.length) return [];
  return db.$queryRaw<Array<Omit<Binding, "roleId"> & { shared: boolean }>>`
    WITH bindings AS MATERIALIZED (${addressBindings(actor)})
    SELECT b.address,b."sourceId",b.mailbox,b."threadId",b."sentId",b."candidateKey",EXISTS(
      SELECT 1 FROM bindings other WHERE other.address=b.address AND (other."roleId",other."candidateKey")<>(b."roleId",b."candidateKey")
    ) AS shared
    FROM bindings b WHERE b."roleId"=${roleId} AND b."candidateKey"=ANY(${[...candidateKeys]}::text[])
    ORDER BY b.address,b."sourceId",b."threadId",b."sentId"`;
}

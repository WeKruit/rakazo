import { campaignReceiptThreadsSql, nativeCampaignDeliverySql, nativeSentMailTimesSql } from "./recruiting-product-mail.js";
import {
  readContactLookups,
  type SavedContactLookups,
} from "../candidates/recruiting-native-contact-receipts.js";
import type { Actor } from "@rakazo/contracts";
import { Prisma } from "@rakazo/db";
import { roleMaterialCandidateIdentities } from "../candidates/recruiting-candidate-identities.js";

/**
 * A named lead with a confirmed send, or a dated delivery to a named recipient of an approved
 * first email, establishes an address in its own role independently of current campaign membership. Staged leads, approvals, incoming mail and other roles do not create contacts.
 * A direct registration can also identify one matching sourced person before any send.
 * Both records must agree on name and address within this role.
 */
export function roleMailContactsSql(roleIds: Prisma.Sql) {
  return Prisma.sql`WITH visible_role_ids AS MATERIALIZED (${roleIds}), campaigns AS MATERIALIZED (
    SELECT c.*, r."sourceThreadId"
    FROM recruiting_role_campaigns c
    JOIN recruiting_roles r ON r.id=c."roleId" AND r."userId"=c."userId" AND r."spaceId"=c."spaceId"
    JOIN mcp_servers s ON s.id=c."mcpServerId" AND s."userId"=r."userId" AND s."spaceId"=r."spaceId" AND s.endpoint='https://mcp.instantly.ai/mcp'
    WHERE c."roleId" IN (SELECT * FROM visible_role_ids) AND r."archivedAt" IS NULL
  ), delivery_receipts AS MATERIALIZED (
    ${campaignReceiptThreadsSql(Prisma.sql`SELECT DISTINCT "spaceId" FROM campaigns`)}
  ), receipts AS MATERIALIZED (
    SELECT c.id AS campaign, e."campaignContactReceipt"
    FROM campaigns c JOIN delivery_receipts e ON e."threadId"=c."sourceThreadId"
      AND e."userId"=c."userId" AND e."spaceId"=c."spaceId" AND ${nativeCampaignDeliverySql}
  ), recipients AS (
    SELECT c.id AS campaign, l.key, lower(btrim(l.value->>'email')) AS email
    FROM campaigns c CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(c.state->'leads')='object' THEN c.state->'leads' ELSE '{}'::jsonb END
    ) l
    WHERE l.key='email:'||lower(btrim(l.value->>'email')) AND nullif(btrim(l.value->>'leadId'),'') IS NOT NULL
    UNION ALL
    SELECT e.campaign, 'email:'||lower(btrim(recipient)), lower(btrim(recipient))
    FROM receipts e CROSS JOIN LATERAL jsonb_array_elements_text(e."campaignContactReceipt"->'named') recipient
  ), delivered AS (
    SELECT e.campaign, lower(btrim(sent.key)) AS email
    FROM receipts e CROSS JOIN LATERAL ${nativeSentMailTimesSql} sent
    UNION ALL
    SELECT c.id, lower(btrim(a.email))
    FROM campaigns c JOIN recruiting_inbox_messages m
      ON m.role_id=c."roleId" AND m.space_id=c."spaceId" AND m.user_id=c."userId" AND m.source_id=c."mcpServerId"
    CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.email->'recipients')='array'
      THEN m.email->'recipients' ELSE '[]'::jsonb END) a(email)
    WHERE m.source_kind='observed' AND m.direction='sent' AND m.message_at IS NOT NULL
      AND nullif(m.email->>'providerMessageId','') IS NOT NULL
      AND (nullif(m.email->>'campaignId','') IS NULL OR m.email->>'campaignId'=c."campaignId")
  ), registered_aliases AS MATERIALIZED (
    SELECT c."roleId", c."candidateKey" AS key, lower(btrim(c."contactEmail")) AS email,
      min(o."candidateKey") AS person
    FROM recruiting_candidates c JOIN recruiting_candidate_occurrences o
      ON o."roleId"=c."roleId" AND o.email IS NOT NULL
      AND md5(lower(btrim(o.email)))=md5(lower(btrim(c."contactEmail")))
      AND lower(btrim(o.email))=lower(btrim(c."contactEmail"))
    JOIN recruiting_candidates person ON person."roleId"=o."roleId" AND person."candidateKey"=o."candidateKey"
    WHERE c."roleId" IN (SELECT * FROM visible_role_ids)
      AND c."candidateKey"='contact:'||lower(btrim(c."contactEmail"))
      AND nullif(btrim(c."contactName"),'') IS NOT NULL
    GROUP BY c."roleId", c."candidateKey"
    HAVING (c.revision=0 OR max(person.revision)=0) AND count(DISTINCT o."candidateKey")=1 AND min(o."candidateKey")<>c."candidateKey"
      AND bool_and(lower(btrim(o.name)) IS NOT DISTINCT FROM lower(btrim(c."contactName")))
  ), named AS MATERIALIZED (
    SELECT DISTINCT c."roleId", n.key, n.email FROM recipients n JOIN campaigns c ON c.id=n.campaign
    WHERE EXISTS (SELECT 1 FROM delivered d WHERE d.campaign=n.campaign AND d.email=n.email)
  )
  SELECT n.*, ARRAY(
    SELECT DISTINCT coalesce(a.person,claims.person) AS person FROM (
      SELECT o."candidateKey" AS person FROM recruiting_candidate_occurrences o
        WHERE o."roleId"=n."roleId" AND o.email IS NOT NULL AND md5(lower(btrim(o.email)))=md5(n.email) AND lower(btrim(o.email))=n.email
      UNION ALL
      SELECT rc."candidateKey" FROM recruiting_candidates rc
        WHERE rc."roleId"=n."roleId" AND lower(rc."contactEmail")=n.email
      UNION ALL
      SELECT rc."candidateKey" FROM recruiting_roles owner
        CROSS JOIN LATERAL (
          SELECT sp."personKey" FROM recruiting_saved_profiles sp
          WHERE sp."ownerUserId"=owner."userId" AND sp."spaceId"=owner."spaceId"
            AND sp.profile->>'email' IS NOT NULL AND md5(lower(btrim(sp.profile->>'email')))=md5(n.email)
            AND lower(btrim(sp.profile->>'email'))=n.email
          OFFSET 0
        ) matched
        JOIN recruiting_candidates rc ON rc."roleId"=n."roleId" AND rc."candidateKey"=matched."personKey"
        WHERE owner.id=n."roleId"
      UNION ALL
      SELECT lead.key FROM recruiting_role_campaigns c
        CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(c.state->'leads')='object'
          THEN c.state->'leads' ELSE '{}'::jsonb END) lead
        JOIN recruiting_candidates rc ON rc."roleId"=c."roleId" AND rc."candidateKey"=lead.key
        WHERE c."roleId"=n."roleId" AND lower(btrim(lead.value->>'email'))=n.email
          AND nullif(lead.value->>'leadId','') IS NOT NULL
    ) claims LEFT JOIN registered_aliases a ON a."roleId"=n."roleId" AND a.key=claims.person
    WHERE claims.person<>n.key ORDER BY person
  ) AS sources
  FROM named n
  UNION ALL SELECT a."roleId", a.key, a.email, ARRAY[a.person] FROM registered_aliases a`;
}

/** Role directory membership includes verifiably contacted people even before any sourcing run. */
export function roleDirectoryMembershipSql(
  roleIds: Prisma.Sql,
  contacts?: readonly RoleMailContact[],
  keys?: readonly string[],
) {
  const only = (column: Prisma.Sql) =>
    keys?.length ? Prisma.sql`AND ${column} IN (${Prisma.join([...keys])})` : Prisma.empty;
  if (contacts?.length === 0)
    return Prisma.sql`directory_people AS (
    SELECT c.*, NULL::text AS "outreachEmail", false AS "outreachOnly", c."candidateKey" AS "decisionKey"
    FROM "recruiting_candidates" c WHERE c."roleId" IN (${roleIds}) AND c."removedAt" IS NULL ${only(Prisma.sql`c."candidateKey"`)})`;
  const named = contacts
    ? Prisma.sql`SELECT * FROM jsonb_to_recordset(${JSON.stringify(contacts)}::jsonb) AS n("roleId" text,key text,email text,sources text[])`
    : roleMailContactsSql(roleIds);
  return Prisma.sql`named_outreach AS MATERIALIZED (
      SELECT n.*, CASE cardinality(n.sources) WHEN 0 THEN n.key WHEN 1 THEN n.sources[1] END AS person
      FROM (${named}) n
    ),
    directory_rows AS (
      SELECT c."roleId", c."candidateKey", c.shortlisted, c."shortlistedAt", c.revision, c.verdict, c.consideration, c.grade, c."gradedPageId", c."contactName", c."contactEmail", c."sourcingName", c."sourcingFirstSeenAt",
        CASE WHEN count(DISTINCT n.email)=1 THEN min(n.email) END AS "outreachEmail",
        coalesce(bool_or(n.key=c."candidateKey"),false) AS "outreachOnly"
      FROM recruiting_candidates c
      LEFT JOIN named_outreach n ON n."roleId"=c."roleId" AND n.person=c."candidateKey"
      WHERE c."roleId" IN (${roleIds}) AND c."removedAt" IS NULL ${only(Prisma.sql`c."candidateKey"`)} AND NOT EXISTS (
        SELECT 1 FROM named_outreach old WHERE old."roleId"=c."roleId" AND old.key=c."candidateKey" AND cardinality(old.sources)>0)
      GROUP BY c."roleId", c."candidateKey"
      UNION ALL
      SELECT n."roleId", n.key, false, NULL::timestamp, 0, NULL::jsonb, NULL::jsonb, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::timestamp, n.email, true
      FROM named_outreach n WHERE cardinality(n.sources)=0 ${only(Prisma.sql`n.key`)} AND NOT EXISTS (
        SELECT 1 FROM recruiting_candidates c WHERE c."roleId"=n."roleId" AND c."candidateKey"=n.key)
    ), named_decision_owners AS (
      SELECT n."roleId", n.sources[1] AS person, min(n.key) AS owner
      FROM named_outreach n JOIN recruiting_candidates old ON old."roleId"=n."roleId" AND old."candidateKey"=n.key
      WHERE cardinality(n.sources)=1 AND old.revision>0
      GROUP BY n."roleId", n.sources[1] HAVING count(DISTINCT n.key)=1
    ), directory_decisions AS (
      SELECT old."removedAt", c."roleId", c."candidateKey", coalesce(old.shortlisted,c.shortlisted) AS shortlisted,
        CASE WHEN old."candidateKey" IS NULL THEN c."shortlistedAt" ELSE old."shortlistedAt" END AS "shortlistedAt",
        coalesce(old.revision,c.revision) AS revision, coalesce(old.verdict,c.verdict) AS verdict,
        coalesce(old.consideration,c.consideration) AS consideration, c.grade, c."gradedPageId",
        c."contactName", c."contactEmail", c."sourcingName", c."sourcingFirstSeenAt", c."outreachEmail", c."outreachOnly", coalesce(old."candidateKey",c."candidateKey") AS "decisionKey"
      FROM directory_rows c LEFT JOIN named_decision_owners n ON c.revision=0 AND n."roleId"=c."roleId" AND n.person=c."candidateKey"
      LEFT JOIN recruiting_candidates old ON old."roleId"=n."roleId" AND old."candidateKey"=n.owner
    ), directory_people AS (
      SELECT * FROM directory_decisions WHERE "removedAt" IS NULL
    )`;
}

export type RoleMailContact = { roleId: string; key: string; email: string; sources: string[] };

export async function readRoleMailContacts(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "mcpServer" | "recruitingCandidate">,
  actor: Pick<Actor, "spaceId" | "userId">,
  roleId?: string,
  lookups?: SavedContactLookups,
) {
  const contacts = await tx.$queryRaw<RoleMailContact[]>(
    roleMailContactsSql(Prisma.sql`
    WITH visible_threads AS MATERIALIZED (
      SELECT t.id FROM chat_groups g JOIN threads t ON t."groupId"=g.id
      WHERE g."userId"=${actor.userId} AND g."spaceId"=${actor.spaceId} AND g."archivedAt" IS NULL
        AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
      UNION ALL
      SELECT t.id FROM threads t WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
        AND t."groupId" IS NULL
    )
    SELECT r.id FROM visible_threads t JOIN recruiting_roles r ON r."sourceThreadId"=t.id
    WHERE r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL
      ${roleId ? Prisma.sql`AND r.id=${roleId}` : Prisma.empty}
  `),
  );
  if (!contacts.length) return contacts;
  const addresses = new Set(contacts.map((row) => row.email));
  const byKey = new Map<string, Set<string>>();
  for (const [key, emails] of (lookups ?? (await readContactLookups(tx, actor, { addresses: [...addresses] }))).emails) {
    const verified = new Set(
      emails
        .filter((row) => row.status === "DELIVERABLE")
        .map((row) => row.address.trim().toLowerCase())
        .filter((address) => addresses.has(address)),
    );
    if (verified.size) byKey.set(key, verified);
  }
  if (!byKey.size) return contacts;
  const saved = await tx.recruitingCandidate.findMany({
    where: {
      roleId: { in: [...new Set(contacts.map((row) => row.roleId))] },
      candidateKey: { in: [...byKey.keys()] },
    },
    select: { roleId: true, candidateKey: true },
  });
  for (const contact of contacts) {
    const keys = saved.filter(
      (row) => row.roleId === contact.roleId && byKey.get(row.candidateKey)?.has(contact.email),
    );
    contact.sources = [...new Set([...contact.sources, ...keys.map((row) => row.candidateKey)])];
  }
  return contacts;
}

/** A unique source may appear after the first invitation already received a decision. */
export async function readPriorMailDecisionKeys(
  tx: Prisma.TransactionClient,
  actor: Actor,
  roleId: string,
  keys: readonly string[],
) {
  const result = new Map<string, string>();
  if (!keys.length) return result;
  const prior = await tx.recruitingCandidate.findMany({
    where: {
      roleId,
      role: { userId: actor.userId, spaceId: actor.spaceId },
      OR: [{ candidateKey: { startsWith: "email:" } }, { candidateKey: { startsWith: "contact:" } }],
      revision: { gt: 0 },
    },
    select: { candidateKey: true },
    take: 1,
  });
  if (!prior.length) return result;
  const contacts = await readRoleMailContacts(tx, actor, roleId);
  if (!contacts.length) return result;
  const owners = await tx.$queryRaw<{ candidateKey: string; decisionKey: string }[]>(Prisma.sql`
    WITH ${roleDirectoryMembershipSql(Prisma.sql`SELECT ${roleId}::text`, contacts)}
    SELECT "candidateKey", "decisionKey" FROM directory_decisions
    WHERE "decisionKey"<>"candidateKey" AND "candidateKey" IN (${Prisma.join(keys)})`);
  for (const owner of owners) result.set(owner.candidateKey, owner.decisionKey);
  return result;
}

/** Exact material keys proven to describe the same person in this role, including historical keys. */
export async function readRoleMailContactAliases(
  tx: Prisma.TransactionClient,
  actor: Actor,
  roleId: string,
  candidateKeys: readonly string[],
  identities?: Awaited<ReturnType<typeof roleMaterialCandidateIdentities>>,
): Promise<Map<string, string[]>> {
  if (!candidateKeys.length) return new Map<string, string[]>();
  const contacts = await readRoleMailContacts(tx, actor, roleId);
  if (!contacts.length) return new Map<string, string[]>();
  return mailAliases(
    contacts,
    candidateKeys,
    identities ?? (await roleMaterialCandidateIdentities(tx, actor, roleId)),
  );
}

function mailAliases(
  contacts: readonly RoleMailContact[],
  candidateKeys: readonly string[],
  { matches, crm }: Awaited<ReturnType<typeof roleMaterialCandidateIdentities>>,
) {
  const result = new Map<string, string[]>();
  for (const contact of contacts) {
    const crmKeys = [...crm]
      .filter(([, row]) => row.email?.trim().toLowerCase() === contact.email)
      .map(([key]) => key);
    if (contact.sources.length > 1 || crmKeys.length > 1) continue;
    const source = contact.sources[0] && `sourced:${contact.sources[0]}`;
    const crmKey = crmKeys[0];
    if (source && crmKey && matches.get(crmKey) !== source) continue;
    if (!source && crmKey && matches.has(crmKey)) continue;
    const aliases = [
      `sourced:${contact.key}`,
      ...(source ? [source] : []),
      ...(crmKey ? [crmKey] : []),
    ];
    for (const key of candidateKeys) {
      if (aliases.includes(key))
        result.set(key, [...new Set([...(result.get(key) ?? []), ...aliases])]);
    }
  }
  return result;
}

/** Account Contacts uses the same person keys as each authorized role's opened profile. */
export async function accountMailContactKeys(
  tx: Prisma.TransactionClient,
  actor: Actor,
  contacts: readonly RoleMailContact[],
  boundRoles: readonly { storedRoleId: string; roleId: string }[],
) {
  const result = new Map<string, string | null>();
  const possible = contacts.filter((row) => row.sources.length < 2);
  if (!possible.length) return result;
  // A role without a current CRM member at any of these addresses cannot have a CRM alias.
  // Full identity and authorization checks below remain authoritative where a member exists.
  const roles = await tx.$queryRaw<{ roleId: string }[]>(Prisma.sql`
    WITH named AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(possible.map(({roleId,email}) => ({roleId,email})))}::jsonb)
        AS n("roleId" text,email text)
    ), targets AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(boundRoles)}::jsonb) AS b("storedRoleId" text,"roleId" text)
      UNION
      SELECT cr.id, a."roleId" FROM recruiting_crm_workspace_attachments a
      JOIN recruiting_crm_roles cr ON cr."mcpServerId"=a."mcpServerId" AND cr."organizationId"=a."organizationId"
        AND cr."crmRoleId"=a."crmRoleId" AND cr."userId"=a."userId" AND cr."spaceId"=a."spaceId" AND cr."archivedAt" IS NULL
      WHERE a."userId"=${actor.userId} AND a."spaceId"=${actor.spaceId} AND a."roleId" IN (SELECT "roleId" FROM named)
    )
    SELECT DISTINCT n."roleId" FROM named n JOIN targets t ON t."roleId"=n."roleId"
    CROSS JOIN LATERAL (
      SELECT rc."contactId" FROM recruiting_crm_role_contacts rc
      WHERE rc."roleId"=t."storedRoleId" AND rc."archivedAt" IS NULL
      OFFSET 0
    ) member CROSS JOIN LATERAL (
      SELECT cc.email FROM recruiting_crm_contacts cc
      WHERE cc.id=member."contactId" AND cc."userId"=${actor.userId} AND cc."spaceId"=${actor.spaceId}
        AND cc."archivedAt" IS NULL AND cc.email IS NOT NULL
      OFFSET 0
    ) matched WHERE lower(btrim(matched.email))=n.email
  `);
  for (const { roleId } of roles) {
    const named = contacts.filter((row) => row.roleId === roleId);
    const identities = await roleMaterialCandidateIdentities(tx, actor, roleId);
    const refs = named.map((row) => `sourced:${row.key}`);
    for (const [key, aliases] of mailAliases(named, refs, identities)) {
      const crmKey = aliases.find((ref) => ref.startsWith("crm:"));
      const id = crmKey && identities.crm.get(crmKey)?.id;
      if (!id) continue;
      const canonical = (
        aliases.find((ref) => ref.startsWith("sourced:") && ref !== key) ?? key
      ).slice("sourced:".length);
      result.set(id, !result.has(id) || result.get(id) === canonical ? canonical : null);
    }
  }
  return result;
}

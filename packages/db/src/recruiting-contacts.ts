import {
  readContactLookups,
  type SavedContactLookups,
} from "./recruiting-native-contact-receipts.js";
import {
  roleDirectoryMembershipSql,
  accountMailContactKeys,
  readRoleMailContacts,
  type RoleMailContact,
} from "./recruiting-role-mail-contacts.js";
import type {
  Actor,
  ListRecruitingContactsInput,
  ListRecruitingContactsOutput,
  RecruitingContact,
  RecruitingContactFilters,
  RecruitingSavedProfile,
} from "@rakazo/contracts";
import {
  ListRecruitingContactsInput as ListInputSchema,
  RecruitingSavedProfileSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import {
  recruitingContactReceiptKeys,
  storedRecruitingRoleBindings,
} from "./recruiting-candidate-identities.js";
import { productMailSql } from "./recruiting-product-mail.js";

/**
 * Everyone in the account's open roles and its synced CRM, one row per person.
 *
 * A person is matched across roles and the CRM by LinkedIn profile (role candidates use
 * "linkedin:/in/<handle>", CRM contacts "li:linkedin.com/in/<handle>"), else by the CRM's email
 * key, else they stay their own row. Every read is one SQL statement scoped to the actor's
 * user + space through the indexed owner columns; filters, sorting and paging run in the
 * database so a large account never ships its whole pool to the server or the browser.
 */

type Row = {
  person_key: string;
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  linkedin_url: string | null;
  email: string | null;
  status: string;
  roles: RecruitingContact["roles"] | null;
  note_key: string;
  added_at: Date | null;
  last_contacted: Date | null;
  last_replied: Date | null;
  total: bigint | number;
};

const like = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

// An account-wide index groups duplicate identities once. Narrow reads can resolve the
// same ambiguity by probing the owner/identity index for just their matching contacts.
function storedPersonKey(actor: Actor, accountIndex: boolean) {
  const duplicate = accountIndex
    ? Prisma.sql`cc."identityKey" IN (SELECT other."identityKey" FROM recruiting_crm_contacts other
        WHERE other."userId"=${actor.userId} AND other."spaceId"=${actor.spaceId}
          AND other."archivedAt" IS NULL AND other."identityKey" IS NOT NULL
        GROUP BY other."identityKey" HAVING count(*) > 1)`
    : Prisma.sql`EXISTS (SELECT 1 FROM recruiting_crm_contacts other
        WHERE other."userId"=cc."userId" AND other."spaceId"=cc."spaceId"
          AND other."identityKey"=cc."identityKey" AND other.id<>cc.id AND other."archivedAt" IS NULL)`;
  return Prisma.sql`CASE
    WHEN cc."identityKey" IS NOT NULL AND ${duplicate} THEN 'crm:' || cc.id
    WHEN cc."identityKey" LIKE 'li:linkedin.com/in/%' THEN 'linkedin:' || substr(cc."identityKey", 16)
    WHEN cc."identityKey" IS NOT NULL THEN cc."identityKey"
    ELSE 'crm:' || cc.id END`;
}

/**
 * Find a page's possible CRM contacts by receipt id or the owner and identity index.
 */
function crmKeyLookup(keys: readonly string[], receiptKeys: Record<string, string>) {
  const identities = keys
    .filter((key) => !key.startsWith("crm:"))
    .map((key) =>
      key.startsWith("linkedin:") ? `li:linkedin.com${key.slice("linkedin:".length)}` : key,
    );
  const ids = keys.filter((key) => key.startsWith("crm:")).map((key) => key.slice("crm:".length));
  for (const [id, key] of Object.entries(receiptKeys)) if (keys.includes(key)) ids.push(id);
  const parts = [
    identities.length && Prisma.sql`cc."identityKey" IN (${Prisma.join(identities)})`,
    ids.length && Prisma.sql`cc.id IN (${Prisma.join(ids)})`,
  ].filter((part): part is Prisma.Sql => Boolean(part));
  return parts.length ? Prisma.sql`AND (${Prisma.join(parts, " OR ")})` : Prisma.sql`AND false`;
}

type PeopleOptions = {
  named: readonly RoleMailContact[];
  receiptKeys: Record<string, string>;
  claimedPersonKeys: string[];
  boundRoles: { storedRoleId: string; roleId: string }[];
  /** Only these people (a page's detail read). */
  keys?: readonly string[];
  /** Read outreach dates from campaign leads and stored mail. */
  activity: boolean;
  /** Only the latest dated observation is needed to select these page keys. */
  requiredActivity?: "contacted" | "replied";
  /** Each role entry, for display. */
  detail: boolean;
  /** Name, title, company, location, LinkedIn and note key, for display, name order or text filters. */
  display: "name" | "fields" | false;
  skills: boolean;
  query?: string;
  verifiedAddresses?: Record<string, string>;
  /** Only people with an entry in one of these roles (the role filter). */
  roleIds?: readonly string[];
};

/**
 * The account's people as CTEs ending in "people". The page read asks for the cheap columns of
 * everyone it must sort and filter; the detail read then fills in only that page's people.
 */
function peopleSql(actor: Actor, options: PeopleOptions) {
  const user = actor.userId;
  const space = actor.spaceId;
  const { keys, activity, detail, display, skills, query } = options;
  const readOccurrence = detail || display === "fields" || skills;
  const mappedRoleJoin = options.boundRoles.length
    ? Prisma.sql`LEFT JOIN jsonb_to_recordset(${JSON.stringify(options.boundRoles)}::jsonb) br("storedRoleId" text, "roleId" text) ON br."storedRoleId" = cr.id
        LEFT JOIN roles ar ON ar.id = COALESCE(a."roleId", br."roleId")`
    : Prisma.sql`LEFT JOIN roles ar ON ar.id = a."roleId"`;
  const hasReceipts = Object.keys(options.receiptKeys).length > 0;
  const reserved = options.claimedPersonKeys.map((key) =>
    key.startsWith("linkedin:") ? `li:linkedin.com${key.slice("linkedin:".length)}` : key,
  );
  const storedKey = storedPersonKey(actor, !keys && !query && !options.roleIds?.length && !options.requiredActivity);
  const needsRoleLinks = detail || Boolean(options.roleIds?.length);
  const weakKey = reserved.length
    ? Prisma.sql`CASE WHEN cc."identityKey" IN (SELECT jsonb_array_elements_text(${JSON.stringify(reserved)}::jsonb))
      THEN 'crm:' || cc.id ELSE ${storedKey} END`
    : storedKey;
  const personKey = hasReceipts
    ? Prisma.sql`COALESCE((SELECT key FROM receipt_keys WHERE receipt_keys.id = cc.id), ${weakKey})`
    : weakKey;
  const roleIds = keys ? undefined : options.roleIds?.length ? options.roleIds : undefined;
  const narrow = !keys && Boolean(query || roleIds);
  const only = (column: Prisma.Sql) =>
    keys
      ? Prisma.sql`AND ${column} IN (${Prisma.join(keys)})`
      : narrow
        ? Prisma.sql`AND ${column} IN (SELECT person_key FROM matching_keys)`
        : Prisma.empty;
  const pattern = query ? like(query) : "";
  const verified = options.verifiedAddresses && Object.keys(options.verifiedAddresses).length;
  const crmOwner = Prisma.sql`cc."userId" = ${user} AND cc."spaceId" = ${space} AND cc."archivedAt" IS NULL`;
  // The few CRM contacts a page or narrowed read needs, found once: links, sequences and mail
  // are then read by these ids through their own indexes instead of across the whole account.
  const matched = Boolean(keys || narrow);
  const crmCandidates = matched
    ? Prisma.sql`AND "crmCandidateId" IN (SELECT crm_candidate_id FROM matched_crm)`
    : Prisma.empty;
  return Prisma.sql`
    ${verified ? Prisma.sql`verified_addresses AS (SELECT key AS person_key, value AS email FROM jsonb_each_text(${JSON.stringify(options.verifiedAddresses)}::jsonb)),` : Prisma.empty}
    ${
      hasReceipts
        ? Prisma.sql`receipt_keys AS MATERIALIZED (
      SELECT key AS id, value AS key FROM jsonb_each_text(${JSON.stringify(options.receiptKeys)}::jsonb)
    ),`
        : Prisma.empty
    }
    roles AS (
      SELECT r.id, r.title, t."groupId" AS group_id, r."sourceThreadId" AS thread_id
      FROM recruiting_roles r
      JOIN threads t ON t.id = r."sourceThreadId"
      WHERE r."userId" = ${user} AND r."spaceId" = ${space} AND r."archivedAt" IS NULL
        -- A role whose chat was archived leaves the all-roles lists with it.
        AND NOT EXISTS (
          SELECT 1 FROM chat_groups g WHERE g.id = t."groupId" AND g."archivedAt" IS NOT NULL)
    ),
    ${roleDirectoryMembershipSql(Prisma.sql`SELECT id FROM roles`, options.named, keys)},
    ${
      narrow
        ? Prisma.sql`matching_keys AS MATERIALIZED (
      ${Prisma.join(
        [
          query &&
            Prisma.sql`(SELECT ${personKey} AS person_key FROM recruiting_crm_contacts cc
      WHERE ${crmOwner} AND concat_ws(' ',cc.name,cc.title,cc.company,cc.location,cc.email) ILIKE ${pattern}
      UNION
      SELECT o."candidateKey" FROM recruiting_candidate_occurrences o
      WHERE o."roleId" IN (SELECT id FROM roles)
        AND concat_ws(' ',o.name,o.title,o.company,o.location,o.email) ILIKE ${pattern}
      UNION
      SELECT d."candidateKey" FROM directory_people d WHERE
        (d."outreachEmail" ILIKE ${pattern} OR d."contactName" ILIKE ${pattern} OR d."contactEmail" ILIKE ${pattern})
      UNION
      SELECT sp."personKey" FROM recruiting_saved_profiles sp
      WHERE sp."ownerUserId"=${user} AND sp."spaceId"=${space} AND sp.profile->>'email' ILIKE ${pattern}
      ${verified ? Prisma.sql`UNION SELECT person_key FROM verified_addresses` : Prisma.empty})`,
          // A role filter reads only that role's people: its own candidates and the CRM
          // contacts linked to it (directly, or through the product role it is attached to).
          roleIds &&
            Prisma.sql`(SELECT c."candidateKey" AS person_key FROM directory_people c
      WHERE c."roleId" IN (SELECT id FROM roles WHERE id IN (${Prisma.join(roleIds)}))
      UNION
      SELECT ${personKey} FROM recruiting_crm_roles cr
      JOIN recruiting_crm_role_contacts rc ON rc."roleId" = cr.id AND rc."archivedAt" IS NULL
      JOIN recruiting_crm_contacts cc ON cc.id = rc."contactId" AND ${crmOwner}
      LEFT JOIN recruiting_crm_workspace_attachments a
        ON a."userId" = ${user} AND a."spaceId" = ${space}
        AND a."mcpServerId" = cr."mcpServerId" AND a."organizationId" = cr."organizationId"
        AND a."crmRoleId" = cr."crmRoleId"
      ${mappedRoleJoin}
      WHERE cr."userId" = ${user} AND cr."spaceId" = ${space} AND cr."archivedAt" IS NULL
        AND COALESCE(ar.id, 'crm:' || cr.id) IN (${Prisma.join(roleIds)}))`,
        ].filter((part): part is Prisma.Sql => Boolean(part)),
        "\n      INTERSECT\n      ",
      )}
    ),`
        : Prisma.empty
    }
    ${
      matched
        ? Prisma.sql`matched_crm AS MATERIALIZED (
      SELECT cc.id, cc."crmCandidateId" AS crm_candidate_id FROM recruiting_crm_contacts cc
      WHERE ${crmOwner} ${only(personKey)} ${keys ? crmKeyLookup(keys, options.receiptKeys) : Prisma.empty}
    ),`
        : Prisma.empty
    }
    -- Query matches narrow identities, not observations: canonical row selection still sees
    -- every occurrence/source for each identity and the final predicate remains authoritative.
    ${readOccurrence ? Prisma.sql`occ AS (
      SELECT DISTINCT ON (o."roleId", o."candidateKey")
        o."roleId", o."candidateKey", o.name, o.title, o.company, o.location, o."linkedinUrl", o.email,
        min(p."observedAt") OVER (PARTITION BY o."roleId", o."candidateKey") AS first_seen
      FROM recruiting_candidate_occurrences o
      JOIN recruiting_candidate_pages p ON p."effectId" = o."pageId"
      WHERE o."roleId" IN (SELECT id FROM roles) ${only(Prisma.sql`o."candidateKey"`)}
      ORDER BY o."roleId", o."candidateKey", (o.name IS NULL), p."observedAt" DESC, o."rowIndex", o."pageId" COLLATE "C"
    ),` : Prisma.empty}
    ${
      activity
        ? Prisma.sql`${productMailSql(actor, options.roleIds, keys, true)}
    product_mail AS (
      SELECT role, person, max(at) FILTER (WHERE direction = 'sent') AS contacted,
        max(at) FILTER (WHERE direction = 'received') AS replied
      FROM product_mail_events
      ${options.requiredActivity ? Prisma.sql`WHERE direction = ${options.requiredActivity === "contacted" ? "sent" : "received"}` : Prisma.empty}
      GROUP BY role, person
    ),`
        : Prisma.empty
    }
    product AS (
      SELECT
        c."candidateKey" AS person_key,
        ${readOccurrence ? Prisma.sql`COALESCE(occ.name, c."contactName") AS name, occ.title, occ.company, occ.location, occ."linkedinUrl" AS linkedin_url,
        COALESCE(NULLIF(btrim(occ.email), ''), c."contactEmail", c."outreachEmail") AS email`
          : Prisma.sql`COALESCE(c."sourcingName", c."contactName") AS name,
          NULL::text AS title, NULL::text AS company, NULL::text AS location, NULL::text AS linkedin_url, NULL::text AS email`},
        CASE
          WHEN c.shortlisted THEN 'shortlisted'
          WHEN c.consideration->>'operation' = 'pass' THEN 'passed'
          WHEN c.consideration->>'operation' = 'hold' THEN 'on_hold'
          ELSE 'saved'
        END AS status,
        0 AS source_rank,
        r.id AS role_id, r.title AS role_title, r.group_id,
        c."candidateKey" AS role_candidate_key,
        r.thread_id, c.revision,
        'sourced:' || c."candidateKey" AS note_key,
        c.shortlisted,
        ${readOccurrence ? Prisma.sql`occ.first_seen` : Prisma.sql`c."sourcingFirstSeenAt"`} AS added_at,
        ${activity ? Prisma.sql`pm.contacted AS last_contacted, pm.replied AS last_replied,` : Prisma.sql`NULL::timestamp AS last_contacted, NULL::timestamp AS last_replied,`}
        NULL::text AS skills
      FROM directory_people c
      JOIN roles r ON r.id = c."roleId"
      ${activity ? Prisma.sql`LEFT JOIN product_mail pm ON pm.role = c."roleId" AND pm.person = c."candidateKey"` : Prisma.empty}
      ${readOccurrence ? Prisma.sql`LEFT JOIN occ ON occ."roleId" = c."roleId" AND occ."candidateKey" = c."candidateKey"` : Prisma.empty}
      WHERE true ${only(Prisma.sql`c."candidateKey"`)}
        ${options.requiredActivity ? Prisma.sql`AND pm.${Prisma.raw(options.requiredActivity)} IS NOT NULL` : Prisma.empty}
    ),
    crm_links AS (
      SELECT rc."contactId" AS contact_id, cr."crmRoleId" AS crm_role_id,
        cr."mcpServerId" AS server_id, cr."organizationId" AS organization_id,
        COALESCE(ar.id, 'crm:' || cr.id) AS role_id,
        COALESCE(ar.title, cr."roleLabel") AS role_title,
        ar.group_id
      FROM recruiting_crm_roles cr
      JOIN recruiting_crm_role_contacts rc ON rc."roleId" = cr.id AND rc."archivedAt" IS NULL
      LEFT JOIN recruiting_crm_workspace_attachments a
        ON a."userId" = ${user} AND a."spaceId" = ${space}
        AND a."mcpServerId" = cr."mcpServerId" AND a."organizationId" = cr."organizationId"
        AND a."crmRoleId" = cr."crmRoleId"
      ${mappedRoleJoin}
      WHERE cr."userId" = ${user} AND cr."spaceId" = ${space} AND cr."archivedAt" IS NULL
        ${keys || query ? Prisma.sql`AND rc."contactId" IN (SELECT id FROM matched_crm)` : Prisma.empty}
    ),
${
  activity
    ? Prisma.sql`    crm_leads AS (
      SELECT l."crmCandidateId" AS candidate_id, l."mcpServerId" AS server_id, l."organizationId" AS organization_id,
        max(l."lastContactAt") AS contacted, max(l."lastReplyAt") AS replied
      FROM recruiting_crm_leads l
      WHERE l."userId" = ${user} AND l."spaceId" = ${space} AND l."archivedAt" IS NULL
        AND l."crmCandidateId" IS NOT NULL ${crmCandidates}
        ${
          options.roleIds?.length
            ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM recruiting_crm_campaigns campaign JOIN crm_links link
            ON link.crm_role_id = campaign."crmRoleId" AND link.server_id = campaign."mcpServerId"
            AND link.organization_id = campaign."organizationId"
          WHERE campaign."spaceId" = ${space} AND campaign."userId" = ${user}
            AND campaign."mcpServerId" = l."mcpServerId" AND campaign."organizationId" = l."organizationId"
            AND campaign."crmCampaignId" = l."crmCampaignId" AND link.role_id IN (${Prisma.join(options.roleIds)}))`
            : Prisma.empty
        }
      GROUP BY 1, 2, 3
    ),
    crm_mail AS (
      SELECT m."crmCandidateId" AS candidate_id, m."mcpServerId" AS server_id, m."organizationId" AS organization_id,
        max(m."sentAt") FILTER (WHERE m.direction = 'sent') AS contacted,
        max(m."sentAt") FILTER (WHERE m.direction = 'received') AS replied
      FROM recruiting_crm_messages m
      WHERE m."userId" = ${user} AND m."spaceId" = ${space} ${crmCandidates}
        ${
          options.roleIds?.length
            ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM crm_links link WHERE link.crm_role_id = m."crmRoleId"
            AND link.server_id = m."mcpServerId" AND link.organization_id = m."organizationId"
            AND link.role_id IN (${Prisma.join(options.roleIds)}))`
            : Prisma.empty
        }
      GROUP BY 1, 2, 3
    ),
`
    : Prisma.empty
}
    ${options.requiredActivity ? Prisma.sql`crm_activity AS (
      SELECT candidate_id, server_id, organization_id, max(at) AS at FROM (
        SELECT candidate_id, server_id, organization_id, ${Prisma.raw(options.requiredActivity)} AS at FROM crm_leads
        UNION ALL
        SELECT candidate_id, server_id, organization_id, ${Prisma.raw(options.requiredActivity)} FROM crm_mail
        ${options.requiredActivity === "replied" ? Prisma.sql`UNION ALL
          SELECT cc."crmCandidateId", cc."mcpServerId", cc."organizationId", cc."lastReplyAt"
          FROM recruiting_crm_contacts cc WHERE ${crmOwner} AND cc."lastReplyAt" IS NOT NULL` : Prisma.empty}
      ) observations WHERE at IS NOT NULL GROUP BY 1, 2, 3
    ),` : Prisma.empty}
    crm AS (
      SELECT
        ${hasReceipts ? Prisma.sql`COALESCE(bound.key, ${weakKey})` : weakKey} AS person_key,
        cc.name, cc.title, cc.company, cc.location, cc."linkedinUrl" AS linkedin_url, cc.email,
        COALESCE(NULLIF(cc.stage, ''), NULLIF(cc."outreachStatus", ''), cc."contactStatus") AS status,
        1 AS source_rank,
        ${needsRoleLinks ? Prisma.sql`cl.role_id, cl.role_title, cl.group_id` : Prisma.sql`NULL::text AS role_id, NULL::text AS role_title, NULL::text AS group_id`},
        'crm:' || cc."crmCandidateId" AS role_candidate_key,
        NULL::text AS thread_id, NULL::int AS revision,
        'crm:' || cc."crmCandidateId" AS note_key,
        false AS shortlisted,
        cc."firstSyncedAt" AS added_at,
        ${
          options.requiredActivity
            ? options.requiredActivity === "contacted"
              ? Prisma.sql`ca.at AS last_contacted, NULL::timestamp AS last_replied,`
              : Prisma.sql`NULL::timestamp AS last_contacted, ca.at AS last_replied,`
            : activity
            ? Prisma.sql`GREATEST(ld.contacted, ml.contacted) AS last_contacted,
        GREATEST(${options.roleIds?.length ? Prisma.sql`NULL::timestamp` : Prisma.sql`cc."lastReplyAt"`}, ld.replied, ml.replied) AS last_replied,`
            : Prisma.sql`NULL::timestamp AS last_contacted, NULL::timestamp AS last_replied,`
        }
        ${skills ? Prisma.sql`(cc.profile->'skills')::text` : Prisma.sql`NULL::text`} AS skills
      FROM ${matched ? Prisma.sql`matched_crm k JOIN recruiting_crm_contacts cc ON cc.id = k.id` : Prisma.sql`recruiting_crm_contacts cc`}
      ${hasReceipts ? Prisma.sql`LEFT JOIN receipt_keys bound ON bound.id = cc.id` : Prisma.empty}
      ${needsRoleLinks ? Prisma.sql`LEFT JOIN crm_links cl ON cl.contact_id = cc.id` : Prisma.empty}
      ${
        options.requiredActivity
          ? Prisma.sql`JOIN crm_activity ca ON ca.candidate_id = cc."crmCandidateId" AND ca.server_id = cc."mcpServerId" AND ca.organization_id = cc."organizationId"`
          : activity
          ? Prisma.sql`LEFT JOIN crm_leads ld ON ld.candidate_id = cc."crmCandidateId" AND ld.server_id = cc."mcpServerId" AND ld.organization_id = cc."organizationId"
      LEFT JOIN crm_mail ml ON ml.candidate_id = cc."crmCandidateId" AND ml.server_id = cc."mcpServerId" AND ml.organization_id = cc."organizationId"`
          : Prisma.empty
      }
      WHERE ${crmOwner}
    ),
    entries AS (
      SELECT * FROM product
      UNION ALL
      SELECT * FROM crm
    ),
    -- One pass groups each person's entries. The display fields come from one row, a role's own
    -- row before the CRM's copy; reads that neither show nor sort by them skip that ordering.
    totals AS (
      SELECT
        person_key,
        ${
          display
            ? Prisma.join(
                ["name", "title", "company", "location", "linkedin_url", "note_key"].map(
                  (column) => display === "name" && column !== "name"
                    ? Prisma.sql`NULL::text AS ${Prisma.raw(column)}`
                    : Prisma.sql`(array_agg(${Prisma.raw(column)} ORDER BY source_rank, (name IS NULL), added_at DESC NULLS LAST, note_key))[1] AS ${Prisma.raw(column)}`,
                ),
                ",\n        ",
              )
            : Prisma.sql`NULL::text AS name, NULL::text AS title, NULL::text AS company,
        NULL::text AS location, NULL::text AS linkedin_url, NULL::text AS note_key`
        },
        max(email) AS email,
        -- The CRM's pipeline stage says more than a saved/shortlisted mark when both exist.
        max(status) FILTER (WHERE source_rank = 1) AS crm_status,
        min(CASE status WHEN 'shortlisted' THEN 0 WHEN 'on_hold' THEN 1 WHEN 'passed' THEN 2 ELSE 3 END)
          FILTER (WHERE source_rank = 0) AS product_status,
        array_agg(role_id) FILTER (WHERE role_id IS NOT NULL) AS role_ids,
        ${
          detail
            ? Prisma.sql`jsonb_agg(jsonb_build_object(
          'id', role_id, 'title', role_title, 'groupId', group_id,
          'candidateKey', role_candidate_key, 'shortlisted', shortlisted,
          'threadId', thread_id, 'revision', revision
        )) FILTER (WHERE role_id IS NOT NULL)`
            : Prisma.sql`NULL::jsonb`
        } AS roles,
        bool_or(shortlisted) AS shortlisted,
        min(added_at) AS added_at,
        max(last_contacted) AS last_contacted,
        max(last_replied) AS last_replied
        ${skills ? Prisma.sql`, string_agg(concat_ws(' ', title, skills), ' ') AS skills` : Prisma.empty}
      FROM entries
      GROUP BY person_key
    ),
    people AS (
      SELECT t.person_key, t.name, t.title, t.company, t.location, t.linkedin_url, t.note_key,
        COALESCE(t.email, NULLIF(btrim(sp.profile->>'email'), '')${verified ? Prisma.sql`, v.email` : Prisma.empty}) AS email,
        t.role_ids, t.roles, t.shortlisted, t.added_at, t.last_contacted,
        t.last_replied, ${skills ? Prisma.sql`t.skills,` : Prisma.empty}
        COALESCE(t.crm_status,
          CASE t.product_status WHEN 0 THEN 'shortlisted' WHEN 1 THEN 'on_hold' WHEN 2 THEN 'passed' ELSE 'saved' END
        ) AS status
      FROM totals t
      ${verified ? Prisma.sql`LEFT JOIN verified_addresses v ON v.person_key = t.person_key` : Prisma.empty}
      LEFT JOIN recruiting_saved_profiles sp ON sp."personKey" = t.person_key
        AND sp."ownerUserId" = ${user} AND sp."spaceId" = ${space}
    )`;
}

function filterSql(actor: Actor, filters: RecruitingContactFilters) {
  const where: Prisma.Sql[] = [];
  const profile = (condition: Prisma.Sql) => Prisma.sql`EXISTS (
    SELECT 1 FROM recruiting_saved_profiles sp
    WHERE sp."spaceId" = ${actor.spaceId} AND sp."ownerUserId" = ${actor.userId}
      AND sp."personKey" = p.person_key AND ${condition})`;
  if (filters.query) {
    const pattern = like(filters.query);
    where.push(Prisma.sql`(p.name ILIKE ${pattern} OR p.title ILIKE ${pattern}
      OR p.company ILIKE ${pattern} OR p.location ILIKE ${pattern} OR p.email ILIKE ${pattern})`);
  }
  for (const [column, value] of [
    ["location", filters.location],
    ["company", filters.company],
    ["title", filters.title],
  ] as const) {
    if (!value) continue;
    const pattern = like(value);
    if (column === "company")
      where.push(
        Prisma.sql`(p.company ILIKE ${pattern} OR ${profile(
          Prisma.sql`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(sp.profile->'experience', '[]'::jsonb)) e
          WHERE e->>'company_name' ILIKE ${pattern} AND (e->>'is_current')::boolean IS DISTINCT FROM false)`,
        )})`,
      );
    else if (column === "title") where.push(Prisma.sql`p.title ILIKE ${pattern}`);
    else where.push(Prisma.sql`p.location ILIKE ${pattern}`);
  }
  if (filters.school) {
    const pattern = like(filters.school);
    where.push(
      profile(Prisma.sql`EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(sp.profile->'education', '[]'::jsonb)) e
        WHERE e->>'school_name' ILIKE ${pattern})`),
    );
  }
  if (filters.skills) {
    const pattern = like(filters.skills);
    where.push(
      Prisma.sql`(p.skills ILIKE ${pattern} OR ${profile(
        Prisma.sql`(sp.profile->>'headline' ILIKE ${pattern} OR (sp.profile->'skills')::text ILIKE ${pattern} OR (sp.profile->'experience')::text ILIKE ${pattern})`,
      )})`,
    );
  }
  if (filters.statuses?.length)
    where.push(Prisma.sql`p.status IN (${Prisma.join(filters.statuses)})`);
  if (filters.roleIds?.length)
    where.push(Prisma.sql`p.role_ids && ARRAY[${Prisma.join(filters.roleIds)}]::text[]`);
  if (filters.tags?.length)
    where.push(Prisma.sql`EXISTS (
      SELECT 1 FROM recruiting_contact_tags tg
      WHERE tg."spaceId" = ${actor.spaceId} AND tg."ownerUserId" = ${actor.userId}
        AND tg."personKey" = p.person_key AND tg.tag IN (${Prisma.join(filters.tags)}))`);
  const range = (column: Prisma.Sql, after?: string, before?: string) => {
    if (after) where.push(Prisma.sql`${column} >= ${new Date(after)}`);
    if (before) where.push(Prisma.sql`${column} < ${new Date(before)}`);
  };
  range(Prisma.sql`p.added_at`, filters.addedAfter, filters.addedBefore);
  range(Prisma.sql`p.last_contacted`, filters.contactedAfter, filters.contactedBefore);
  range(Prisma.sql`p.last_replied`, filters.repliedAfter, filters.repliedBefore);
  if (filters.contacted !== undefined)
    where.push(
      filters.contacted
        ? Prisma.sql`p.last_contacted IS NOT NULL`
        : Prisma.sql`p.last_contacted IS NULL`,
    );
  if (filters.replied !== undefined)
    where.push(
      filters.replied ? Prisma.sql`p.last_replied IS NOT NULL` : Prisma.sql`p.last_replied IS NULL`,
    );
  if (filters.shortlisted !== undefined)
    where.push(Prisma.sql`p.shortlisted = ${filters.shortlisted}`);
  return where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty;
}

/**
 * Name order ignores leading punctuation, digits, symbols and emoji (". Ann", "✨ Ann" sort as
 * "Ann"), and names with no letters at all ("2026-10-12 11:15") go last instead of first.
 */
const JUNK_PREFIX =
  "^[\\s0-9!-/:-@\\[-`{-~\\u00a0-\\u00bf\\u2000-\\u2bff\\u3000-\\u303f\\ufe00-\\ufe0f\\uff01-\\uff0f\\U0001f000-\\U0010ffff]+";
const NAME_KEY = Prisma.sql`lower(regexp_replace(coalesce(p.name, ''), ${JUNK_PREFIX}, ''))`;

const ORDER = {
  name: Prisma.sql`NULLIF(${NAME_KEY}, '') ASC NULLS LAST, p.person_key`,
  added: Prisma.sql`p.added_at DESC NULLS LAST, p.person_key`,
  contacted: Prisma.sql`p.last_contacted DESC NULLS LAST, p.person_key`,
  replied: Prisma.sql`p.last_replied DESC NULLS LAST, p.person_key`,
} as const;

/** One entry per role; a product role's own entry wins over its CRM copy. */
function roleList(roles: RecruitingContact["roles"]) {
  const byId = new Map<string, RecruitingContact["roles"][number]>();
  for (const role of roles) {
    const seen = byId.get(role.id);
    if (!seen || (!seen.threadId && role.threadId)) byId.set(role.id, role);
  }
  return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export async function listRecruitingContacts(
  prisma: PrismaClient,
  actor: Actor,
  rawInput: ListRecruitingContactsInput,
): Promise<ListRecruitingContactsOutput> {
  return prisma.$transaction(
    async (tx) =>
      listRecruitingContactsInTransaction(
        tx,
        actor,
        rawInput,
        await readContactLookups(tx, actor, { emailsOnly: true }),
      ),
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    },
  );
}

export async function listRecruitingContactsInTransaction(
  prisma: Prisma.TransactionClient,
  actor: Actor,
  rawInput: ListRecruitingContactsInput,
  lookups?: SavedContactLookups,
): Promise<ListRecruitingContactsOutput> {
  const input = ListInputSchema.parse(rawInput);
  const offset = input.cursor ? Number(input.cursor) : 0;
  const { filters } = input;
  const query = filters.query?.toLowerCase();
  // Only addresses relevant to this search or the requested detail page enter SQL.
  const verifiedEmails = new Map<string, string>();
  for (const [key, emails] of lookups?.emails ?? []) {
    const address = emails.find((row) => row.status === "DELIVERABLE" && row.address)?.address;
    if (address) verifiedEmails.set(key, address);
  }
  const matching = query
    ? Object.fromEntries(
        [...verifiedEmails].filter(([, email]) => email.toLowerCase().includes(query)),
      )
    : undefined;
  const nativeBindings = await storedRecruitingRoleBindings(prisma, actor);
  const boundRoles = nativeBindings.map(({ storedRoleId, binding }) => ({
    storedRoleId,
    roleId: binding.roleId,
  }));
  const { receiptKeys, claimedPersonKeys } = await recruitingContactReceiptKeys(
    prisma,
    actor,
    nativeBindings,
  );
  const named = await readRoleMailContacts(prisma, actor, undefined, lookups);
  for (const [id, person] of await accountMailContactKeys(prisma, actor, named, boundRoles)) {
    const receipt = receiptKeys[id];
    receiptKeys[id] = person && (!receipt || receipt === person) ? person : `crm:${id}`;
  }
  const activity =
    input.sort === "contacted" ||
    input.sort === "replied" ||
    [
      filters.contacted,
      filters.replied,
      filters.contactedAfter,
      filters.contactedBefore,
      filters.repliedAfter,
      filters.repliedBefore,
    ].some((value) => value !== undefined);
  // Which people, in order: only the columns the sort and filters need, for everyone.
  const page = await prisma.$queryRaw<{ person_key: string; total: bigint | number }[]>(Prisma.sql`
    WITH ${peopleSql(actor, {
      named,
      receiptKeys,
      claimedPersonKeys,
      boundRoles,
      activity,
      // Before merging directory identities, drop entries without an observation only when
      // their other fields cannot affect this page. The detail query still reads every source.
      requiredActivity:
        (input.sort === "contacted" || input.sort === "replied") &&
        filters[input.sort] === true && Object.keys(filters).every((key) => key === input.sort)
          ? input.sort : undefined,
      detail: false,
      display: filters.query || filters.location || filters.company || filters.title
        ? "fields" : input.sort === "name" ? "name" : false,
      skills: Boolean(filters.skills),
      query: filters.query,
      verifiedAddresses: matching,
      roleIds: filters.roleIds,
    })}
    SELECT p.person_key, count(*) OVER () AS total
    FROM people p
    ${filterSql(actor, filters)}
    ORDER BY ${ORDER[input.sort]}
    LIMIT ${input.limit} OFFSET ${offset}`);
  const order = page.map((row) => row.person_key);
  // Everything shown for just this page's people.
  const detail = order.length
    ? await prisma.$queryRaw<Row[]>(Prisma.sql`
        WITH ${peopleSql(actor, {
          named,
          receiptKeys,
          claimedPersonKeys,
          boundRoles,
          keys: order,
          verifiedAddresses: Object.fromEntries(
            order.flatMap((key) => {
              const email = verifiedEmails.get(key);
              return email ? [[key, email]] : [];
            }),
          ),
          roleIds: filters.roleIds,
          activity: true,
          detail: true,
          display: "fields",
          skills: false,
        })}
        SELECT p.person_key, p.name, p.title, p.company, p.location, p.linkedin_url, p.email,
          p.status, p.roles, p.note_key, p.added_at, p.last_contacted, p.last_replied, 0 AS total
        FROM people p`)
    : [];
  const byKey = new Map(detail.map((row) => [row.person_key, row]));
  const rows = order.flatMap((key) => byKey.get(key) ?? []);
  const keys = rows.map((row) => row.person_key);
  // Only the page's people: tags and already-saved media, each by its owner-scoped index.
  const [tags, profiles] = keys.length
    ? await Promise.all([
        prisma.$queryRaw<{ person_key: string; tags: string[] }[]>(Prisma.sql`
          SELECT "personKey" AS person_key, array_agg(tag ORDER BY tag) AS tags
          FROM recruiting_contact_tags
          WHERE "spaceId" = ${actor.spaceId} AND "ownerUserId" = ${actor.userId}
            AND "personKey" IN (${Prisma.join(keys)})
          GROUP BY 1`),
        prisma.$queryRaw<
          {
            person_key: string;
            provider: string;
            fetched_at: Date;
            profile: RecruitingSavedProfile;
          }[]
        >(Prisma.sql`
          SELECT "personKey" AS person_key, provider, "fetchedAt" AS fetched_at, profile
          FROM recruiting_saved_profiles
          WHERE "spaceId" = ${actor.spaceId} AND "ownerUserId" = ${actor.userId}
            AND "personKey" IN (${Prisma.join(keys)})`),
      ])
    : [[], []];
  const tagsByKey = new Map(tags.map((row) => [row.person_key, row.tags]));
  const profilesByKey = new Map(profiles.map((row) => [row.person_key, row]));
  const total = page.length ? Number(page[0]!.total) : 0;
  const iso = (date: Date | null) => (date ? date.toISOString() : null);
  return {
    items: rows.map((row) => {
      const saved = profilesByKey.get(row.person_key);
      const profile = saved?.profile;
      const parsed =
        saved &&
        RecruitingSavedProfileSchema.safeParse({
          ...profile,
          personKey: row.person_key,
          provider: saved.provider,
          fetchedAt: saved.fetched_at?.toISOString(),
        });
      const school = profile?.education[0];
      const currentJob = profile?.experience.find((job) => job.is_current === true);
      const company = row.company ?? currentJob?.company_name ?? null;
      const normalize = (name: string | null) => name?.trim().replace(/\s+/g, " ").toLowerCase();
      const employers =
        profile?.experience.filter(
          (job) => company && normalize(job.company_name) === normalize(company),
        ) ?? [];
      // A logo belongs to the displayed organization; conflicting retained assets stay unknown.
      const unique = (values: (string | null)[]) => {
        const urls = [...new Set(values.filter((value): value is string => Boolean(value)))];
        return urls.length === 1 ? urls[0]! : null;
      };
      return {
        personKey: row.person_key,
        name: row.name,
        title: row.title ?? currentJob?.title ?? null,
        company,
        location: row.location ?? currentJob?.location ?? null,
        school: school?.school_name ?? null,
        savedProfile: parsed?.success ? parsed.data : null,
        profileImageUrl: profile?.profileImageUrl ?? null,
        companyLogoUrl: unique(employers.map((job) => job.company_logo_url)),
        companyWebsiteUrl: unique(employers.map((job) => job.company_url)),
        schoolLogoUrl: school?.school_logo_url ?? null,
        schoolWebsiteUrl: school?.school_url ?? null,
        linkedinUrl: row.linkedin_url,
        email: row.email,
        status: row.status,
        noteKey: row.note_key,
        roles: roleList(row.roles ?? []),
        tags: tagsByKey.get(row.person_key) ?? [],
        addedAt: iso(row.added_at),
        lastContactedAt: iso(row.last_contacted),
        lastRepliedAt: iso(row.last_replied),
      };
    }),
    total,
    nextCursor: offset + page.length < total ? String(offset + page.length) : null,
  };
}

/** The roles, statuses and tags the account's filter menus can offer. */
export async function recruitingContactFacets(prisma: Prisma.TransactionClient, actor: Actor) {
  const boundIds = (await storedRecruitingRoleBindings(prisma, actor)).map(
    (row) => row.storedRoleId,
  );
  const [roles, statuses, tags] = await Promise.all([
    prisma.$queryRaw<{ id: string; title: string }[]>(Prisma.sql`
      SELECT r.id, r.title FROM recruiting_roles r
      JOIN threads t ON t.id = r."sourceThreadId"
      WHERE r."userId" = ${actor.userId} AND r."spaceId" = ${actor.spaceId} AND r."archivedAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM chat_groups g WHERE g.id = t."groupId" AND g."archivedAt" IS NOT NULL)
      UNION ALL
      SELECT 'crm:' || cr.id, cr."roleLabel" FROM recruiting_crm_roles cr
      WHERE cr."userId" = ${actor.userId} AND cr."spaceId" = ${actor.spaceId} AND cr."archivedAt" IS NULL
        ${boundIds.length ? Prisma.sql`AND cr.id NOT IN (${Prisma.join(boundIds)})` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM recruiting_crm_workspace_attachments a
          JOIN recruiting_roles r ON r.id = a."roleId" AND r."archivedAt" IS NULL
          WHERE a."userId" = ${actor.userId} AND a."spaceId" = ${actor.spaceId}
            AND a."mcpServerId" = cr."mcpServerId" AND a."organizationId" = cr."organizationId"
            AND a."crmRoleId" = cr."crmRoleId")`),
    prisma.$queryRaw<{ status: string }[]>(Prisma.sql`
      SELECT DISTINCT status FROM (
        SELECT COALESCE(NULLIF(stage, ''), NULLIF("outreachStatus", ''), "contactStatus") AS status
        FROM recruiting_crm_contacts
        WHERE "userId" = ${actor.userId} AND "spaceId" = ${actor.spaceId} AND "archivedAt" IS NULL
      ) s WHERE status IS NOT NULL`),
    prisma.$queryRaw<{ tag: string }[]>(Prisma.sql`
      SELECT DISTINCT tag FROM recruiting_contact_tags
      WHERE "spaceId" = ${actor.spaceId} AND "ownerUserId" = ${actor.userId}`),
  ]);
  return {
    roles: roles.sort((a, b) => a.title.localeCompare(b.title)),
    statuses: [
      ...new Set(["shortlisted", "saved", "on_hold", "passed", ...statuses.map((s) => s.status)]),
    ],
    tags: tags.map((row) => row.tag).sort((a, b) => a.localeCompare(b)),
  };
}

/** Adds and removes the recruiter's own labels; only the actor's own rows change. */
export async function updateRecruitingContactTags(
  prisma: PrismaClient,
  actor: Actor,
  input: { personKeys: string[]; add: string[]; remove: string[] },
) {
  const owner = { spaceId: actor.spaceId, ownerUserId: actor.userId };
  await prisma.$transaction([
    ...(input.remove.length
      ? [
          prisma.recruitingContactTag.deleteMany({
            where: { ...owner, personKey: { in: input.personKeys }, tag: { in: input.remove } },
          }),
        ]
      : []),
    ...(input.add.length
      ? [
          prisma.recruitingContactTag.createMany({
            data: input.personKeys.flatMap((personKey) =>
              input.add.map((tag) => ({ ...owner, personKey, tag })),
            ),
            skipDuplicates: true,
          }),
        ]
      : []),
  ]);
  return { ok: true as const };
}

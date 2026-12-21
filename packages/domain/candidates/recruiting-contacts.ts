import { createHash } from "node:crypto";
import {
  readContactLookups,
  type SavedContactLookups,
} from "./recruiting-native-contact-receipts.js";
import {
  roleDirectoryMembershipSql,
  accountMailContactKeys,
  readRoleMailContacts,
  type RoleMailContact,
} from "../mail/recruiting-role-mail-contacts.js";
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
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import {
  recruitingContactReceiptKeys,
  storedRecruitingRoleBindings,
} from "./recruiting-candidate-identities.js";
import { productMailSql } from "../mail/recruiting-product-mail.js";
import { withCompanyFacts } from "./recruiting-saved-profiles.js";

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

/**
 * A source with no name for someone stores their LinkedIn address in the name field (the CRM's
 * importer does this for most imported people); that is no name, so another entry's name or the
 * page's own fallback shows instead.
 */
function ownName(name: Prisma.Sql, linkedinUrl: Prisma.Sql) {
  return Prisma.sql`CASE WHEN rtrim(lower(${name}), '/') = rtrim(lower(${linkedinUrl}), '/') THEN NULL ELSE ${name} END`;
}

/**
 * The Contacts person of a CRM contact `cc`: its receipt's person, else its identity unless
 * a receipt claimed that identity or another live contact shares it. `personKey` reads the
 * "receipt_keys" CTE, which callers add when `hasReceipts`.
 */
function crmPersonKey(
  actor: Actor,
  options: Pick<PeopleOptions, "receiptKeys" | "claimedPersonKeys">,
  accountIndex: boolean,
) {
  const hasReceipts = Object.keys(options.receiptKeys).length > 0;
  const reserved = options.claimedPersonKeys.map((key) =>
    key.startsWith("linkedin:") ? `li:linkedin.com${key.slice("linkedin:".length)}` : key,
  );
  const storedKey = storedPersonKey(actor, accountIndex);
  const weakKey = reserved.length
    ? Prisma.sql`CASE WHEN cc."identityKey" IN (SELECT jsonb_array_elements_text(${JSON.stringify(reserved)}::jsonb))
      THEN 'crm:' || cc.id ELSE ${storedKey} END`
    : storedKey;
  const personKey = hasReceipts
    ? Prisma.sql`COALESCE((SELECT key FROM receipt_keys WHERE receipt_keys.id = cc.id), ${weakKey})`
    : weakKey;
  return { hasReceipts, weakKey, personKey };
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
  /** Each role entry, for display. */
  detail: boolean;
  /** Name, title, company, location, LinkedIn and note key, for display, name order or text filters. */
  display: "name" | "fields" | false;
  skills: boolean;
  verifiedAddresses?: Record<string, string>;
  /** Only people with an entry in one of these roles (the role filter). */
  roleIds?: readonly string[];
  /** Also end with "role_activity": each person's outreach dates per role (the read model's role filter). */
  roleActivity?: boolean;
};

/**
 * The account's people as CTEs ending in "people". The page read asks for the cheap columns of
 * everyone it must sort and filter; the detail read then fills in only that page's people.
 */
function peopleSql(actor: Actor, options: PeopleOptions) {
  const user = actor.userId;
  const space = actor.spaceId;
  const { keys, activity, detail, display, skills } = options;
  const readOccurrence = detail || display === "fields" || skills;
  const mappedRoleJoin = options.boundRoles.length
    ? Prisma.sql`LEFT JOIN jsonb_to_recordset(${JSON.stringify(options.boundRoles)}::jsonb) br("storedRoleId" text, "roleId" text) ON br."storedRoleId" = cr.id
        LEFT JOIN roles ar ON ar.id = COALESCE(a."roleId", br."roleId")`
    : Prisma.sql`LEFT JOIN roles ar ON ar.id = a."roleId"`;
  const { hasReceipts, weakKey, personKey } = crmPersonKey(actor, options, !keys);
  const only = (column: Prisma.Sql) =>
    keys ? Prisma.sql`AND ${column} IN (${Prisma.join(keys)})` : Prisma.empty;
  const verified = options.verifiedAddresses && Object.keys(options.verifiedAddresses).length;
  const crmOwner = Prisma.sql`cc."userId" = ${user} AND cc."spaceId" = ${space} AND cc."archivedAt" IS NULL`;
  // The few CRM contacts a page needs, found once: links, sequences and mail are then read by
  // these ids through their own indexes instead of across the whole account.
  const matched = Boolean(keys);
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
      matched
        ? Prisma.sql`matched_crm AS MATERIALIZED (
      SELECT cc.id, cc."crmCandidateId" AS crm_candidate_id FROM recruiting_crm_contacts cc
      WHERE ${crmOwner} ${only(personKey)} ${keys ? crmKeyLookup(keys, options.receiptKeys) : Prisma.empty}
    ),`
        : Prisma.empty
    }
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
      GROUP BY role, person
    ),`
        : Prisma.empty
    }
    product AS (
      SELECT
        c."candidateKey" AS person_key,
        ${readOccurrence ? Prisma.sql`COALESCE(${ownName(Prisma.sql`occ.name`, Prisma.sql`occ."linkedinUrl"`)}, c."contactName") AS name, occ.title, occ.company, occ.location, occ."linkedinUrl" AS linkedin_url,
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
        ${keys ? Prisma.sql`AND rc."contactId" IN (SELECT id FROM matched_crm)` : Prisma.empty}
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
    crm AS (
      SELECT
        ${hasReceipts ? Prisma.sql`COALESCE(bound.key, ${weakKey})` : weakKey} AS person_key,
        ${ownName(Prisma.sql`cc.name`, Prisma.sql`cc."linkedinUrl"`)} AS name, cc.title, cc.company, cc.location,
        cc."linkedinUrl" AS linkedin_url, cc.email,
        COALESCE(NULLIF(cc.stage, ''), NULLIF(cc."outreachStatus", ''), cc."contactStatus") AS status,
        1 AS source_rank,
        cl.role_id, cl.role_title, cl.group_id,
        'crm:' || cc."crmCandidateId" AS role_candidate_key,
        NULL::text AS thread_id, NULL::int AS revision,
        'crm:' || cc."crmCandidateId" AS note_key,
        false AS shortlisted,
        cc."firstSyncedAt" AS added_at,
        ${
          activity
            ? Prisma.sql`GREATEST(ld.contacted, ml.contacted) AS last_contacted,
        GREATEST(${options.roleIds?.length ? Prisma.sql`NULL::timestamp` : Prisma.sql`cc."lastReplyAt"`}, ld.replied, ml.replied) AS last_replied,`
            : Prisma.sql`NULL::timestamp AS last_contacted, NULL::timestamp AS last_replied,`
        }
        ${skills ? Prisma.sql`(cc.profile->'skills')::text` : Prisma.sql`NULL::text`} AS skills
      FROM ${matched ? Prisma.sql`matched_crm k JOIN recruiting_crm_contacts cc ON cc.id = k.id` : Prisma.sql`recruiting_crm_contacts cc`}
      ${hasReceipts ? Prisma.sql`LEFT JOIN receipt_keys bound ON bound.id = cc.id` : Prisma.empty}
      LEFT JOIN crm_links cl ON cl.contact_id = cc.id
      ${
        activity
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
        array_agg(role_id ORDER BY role_id) FILTER (WHERE role_id IS NOT NULL) AS role_ids,
        ${
          detail
            ? Prisma.sql`jsonb_agg(jsonb_build_object(
          'id', role_id, 'title', role_title, 'groupId', group_id,
          'candidateKey', role_candidate_key, 'shortlisted', shortlisted,
          'threadId', thread_id, 'revision', revision
        ) ORDER BY role_id) FILTER (WHERE role_id IS NOT NULL)`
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
    )${
      options.roleActivity && activity
        ? Prisma.sql`,
    -- Dates scoped to one role, as a role-filtered list reads them: a product role's own mail,
    -- and CRM sequences and mail of the CRM roles linked to it (no account-wide CRM reply date).
    crm_role_links AS (
      SELECT DISTINCT crm_role_id, server_id, organization_id, role_id FROM crm_links
    ),
    crm_role_activity AS (
      SELECT l."crmCandidateId" AS candidate_id, l."mcpServerId" AS server_id,
        l."organizationId" AS organization_id, link.role_id,
        max(l."lastContactAt") AS contacted, max(l."lastReplyAt") AS replied
      FROM recruiting_crm_leads l
      JOIN recruiting_crm_campaigns campaign ON campaign."spaceId" = ${space}
        AND campaign."userId" = ${user} AND campaign."mcpServerId" = l."mcpServerId"
        AND campaign."organizationId" = l."organizationId" AND campaign."crmCampaignId" = l."crmCampaignId"
      JOIN crm_role_links link ON link.crm_role_id = campaign."crmRoleId"
        AND link.server_id = campaign."mcpServerId" AND link.organization_id = campaign."organizationId"
      WHERE l."userId" = ${user} AND l."spaceId" = ${space} AND l."archivedAt" IS NULL
        AND l."crmCandidateId" IS NOT NULL ${crmCandidates}
      GROUP BY 1, 2, 3, 4
      UNION ALL
      SELECT m."crmCandidateId", m."mcpServerId", m."organizationId", link.role_id,
        max(m."sentAt") FILTER (WHERE m.direction = 'sent'),
        max(m."sentAt") FILTER (WHERE m.direction = 'received')
      FROM recruiting_crm_messages m
      JOIN crm_role_links link ON link.crm_role_id = m."crmRoleId"
        AND link.server_id = m."mcpServerId" AND link.organization_id = m."organizationId"
      WHERE m."userId" = ${user} AND m."spaceId" = ${space} ${crmCandidates}
      GROUP BY 1, 2, 3, 4
    ),
    role_activity AS (
      SELECT person_key, role_id, max(last_contacted) AS last_contacted, max(last_replied) AS last_replied
      FROM (
        SELECT person_key, role_id, last_contacted, last_replied FROM product
        UNION ALL
        SELECT ${hasReceipts ? Prisma.sql`COALESCE(bound.key, ${weakKey})` : weakKey}, a.role_id, a.contacted, a.replied
        FROM recruiting_crm_contacts cc
        ${hasReceipts ? Prisma.sql`LEFT JOIN receipt_keys bound ON bound.id = cc.id` : Prisma.empty}
        JOIN crm_role_activity a ON a.candidate_id = cc."crmCandidateId"
          AND a.server_id = cc."mcpServerId" AND a.organization_id = cc."organizationId"
        WHERE ${crmOwner} ${matched ? Prisma.sql`AND cc.id IN (SELECT id FROM matched_crm)` : Prisma.empty}
      ) dated
      WHERE last_contacted IS NOT NULL OR last_replied IS NOT NULL
      GROUP BY 1, 2
    )`
        : Prisma.empty
    }`;
}

type DateColumns = { contacted: Prisma.Sql; replied: Prisma.Sql };
const ACCOUNT_DATES: DateColumns = {
  contacted: Prisma.sql`p.last_contacted`,
  replied: Prisma.sql`p.last_replied`,
};
const ROLE_DATES: DateColumns = {
  contacted: Prisma.sql`ra.last_contacted`,
  replied: Prisma.sql`ra.last_replied`,
};

function filterSql(actor: Actor, filters: RecruitingContactFilters, dates: DateColumns) {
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
  if (filters.personKeys?.length)
    where.push(Prisma.sql`p.person_key IN (${Prisma.join(filters.personKeys)})`);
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
  range(dates.contacted, filters.contactedAfter, filters.contactedBefore);
  range(dates.replied, filters.repliedAfter, filters.repliedBefore);
  if (filters.contacted !== undefined)
    where.push(
      filters.contacted
        ? Prisma.sql`${dates.contacted} IS NOT NULL`
        : Prisma.sql`${dates.contacted} IS NULL`,
    );
  if (filters.replied !== undefined)
    where.push(
      filters.replied ? Prisma.sql`${dates.replied} IS NOT NULL` : Prisma.sql`${dates.replied} IS NULL`,
    );
  if (filters.shortlisted !== undefined)
    where.push(Prisma.sql`p.shortlisted = ${filters.shortlisted}`);
  return where.length ? Prisma.sql`AND ${Prisma.join(where, " AND ")}` : Prisma.empty;
}

/**
 * Name order ignores leading punctuation, digits, symbols and emoji (". Ann", "✨ Ann" sort as
 * "Ann"), and names with no letters at all ("2026-10-12 11:15") go last instead of first.
 */
const JUNK_PREFIX =
  "^[\\s0-9!-/:-@\\[-`{-~\\u00a0-\\u00bf\\u2000-\\u2bff\\u3000-\\u303f\\ufe00-\\ufe0f\\uff01-\\uff0f\\U0001f000-\\U0010ffff]+";
const NAME_KEY = Prisma.sql`lower(regexp_replace(coalesce(p.name, ''), ${JUNK_PREFIX}, ''))`;

function orderSql(sort: "name" | "added" | "contacted" | "replied", dates: DateColumns) {
  if (sort === "name") return Prisma.sql`p.name_key ASC NULLS LAST, p.person_key`;
  if (sort === "added") return Prisma.sql`p.added_at DESC NULLS LAST, p.person_key`;
  return Prisma.sql`${dates[sort]} DESC NULLS LAST, p.person_key`;
}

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
    async (tx) => listRecruitingContactsInTransaction(tx, actor, rawInput),
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    },
  );
}

/** What decides who is one person in this account: receipts, claimed keys, mail contacts. */
async function contactContext(
  prisma: Prisma.TransactionClient,
  actor: Actor,
  lookups?: SavedContactLookups,
) {
  const verifiedEmails = new Map<string, string>();
  for (const [key, emails] of lookups?.emails ?? []) {
    const address = emails.find((row) => row.status === "DELIVERABLE" && row.address)?.address;
    if (address) verifiedEmails.set(key, address);
  }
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
  return { verifiedEmails, boundRoles, receiptKeys, claimedPersonKeys, named };
}

/** A Contacts read model older than this is rebuilt on the next read (the daily reconcile). */
const CONTACT_PEOPLE_RECONCILE_MS = 24 * 60 * 60 * 1000;

/**
 * Bring one account's Contacts read model (recruiting_contact_people) up to date with its
 * sources, using the same person query the list used to run per request. Runs as the background
 * job `recruiting_contacts.build`, which the source tables' change triggers queue. The triggers
 * also record in recruiting_contact_people_pending which people changed (a transactional
 * outbox): the build rewrites only those people, or the whole account when a change can move
 * many people ('*', or no record, as for the first and the daily build).
 */
export async function buildRecruitingContactPeople(prisma: PrismaClient, actor: Actor) {
  return prisma.$transaction(
    async (tx) => {
      // A whole-account build of a large synced CRM runs past the pooled default.
      await tx.$executeRaw`SET LOCAL statement_timeout = '280s'`;
      return buildRecruitingContactPeopleInTransaction(tx, actor);
    },
    // One snapshot of every source; a whole-account build of a large account takes seconds.
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 300_000 },
  );
}

/** A keyed build bigger than this rebuilds the whole account instead (one statement). */
const KEYED_LIMIT = 20_000;

function identityDigest(context: Awaited<ReturnType<typeof contactContext>>) {
  const sorted = (values: Iterable<string>) => [...values].sort();
  return createHash("sha256")
    .update(
      JSON.stringify([
        Object.entries(context.receiptKeys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        sorted(context.claimedPersonKeys),
        sorted(context.named.map((contact) => JSON.stringify([contact.key, sorted(contact.sources)]))),
        sorted(context.boundRoles.map((role) => `${role.storedRoleId}:${role.roleId}`)),
      ]),
    )
    .digest("hex");
}

const CONTACT_COLUMN_LIST = ["name_key", "name", "title", "company", "location", "linkedin_url",
  "email", "skills", "status", "role_ids", "roles", "note_key", "shortlisted", "added_at",
  "last_contacted", "last_replied"];
const contactColumns = (prefix = "") =>
  Prisma.raw(CONTACT_COLUMN_LIST.map((column) => prefix + column).join(", "));

export async function buildRecruitingContactPeopleInTransaction(
  tx: Prisma.TransactionClient,
  actor: Actor,
) {
  // A job queued for an account deleted since has nothing to build.
  const [account] = await tx.$queryRaw<{ live: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "user" WHERE id = ${actor.userId})
      AND EXISTS (SELECT 1 FROM spaces WHERE id = ${actor.spaceId}) AS live`;
  if (!account?.live) {
    await tx.$executeRaw`DELETE FROM recruiting_contact_people_pending
      WHERE user_id = ${actor.userId} AND space_id = ${actor.spaceId}`;
    return { people: 0 };
  }
  // Taken in this transaction: a failed build leaves them for the retry.
  const pending = await tx.$queryRaw<{ person_key: string }[]>`
    DELETE FROM recruiting_contact_people_pending
    WHERE user_id = ${actor.userId} AND space_id = ${actor.spaceId}
    RETURNING person_key`;
  const owner = Prisma.sql`user_id = ${actor.userId} AND space_id = ${actor.spaceId}`;
  const queued = [...new Set(pending.map((row) => row.person_key))];
  const lookups = await readContactLookups(tx, actor, { emailsOnly: true });
  const context = await contactContext(tx, actor, lookups);
  // Who is one person (receipts, claimed keys, mail contacts) decides every row's key; when it
  // changed since the last build, rows can move between keys, so the whole account is rebuilt.
  const identity = identityDigest(context);
  const [last] = await tx.$queryRaw<{ identity_digest: string | null }[]>`
    SELECT identity_digest FROM recruiting_contact_people_builds WHERE ${owner}`;
  let whole = queued.length === 0 || queued.includes("*") || last?.identity_digest !== identity;
  const keys = queued.filter((key) => !key.startsWith("role:") && !key.startsWith("crmc:"));
  const roleIds = queued.filter((key) => key.startsWith("role:")).map((key) => key.slice(5));
  const contactIds = queued.filter((key) => key.startsWith("crmc:")).map((key) => key.slice(5));
  if (!whole && contactIds.length) {
    // A CRM contact whose identity and archive state stayed is still the same person.
    const { hasReceipts, personKey } = crmPersonKey(actor, context, false);
    const people = await tx.$queryRaw<{ key: string }[]>`
      ${hasReceipts ? Prisma.sql`WITH receipt_keys AS MATERIALIZED (
        SELECT key AS id, value AS key FROM jsonb_each_text(${JSON.stringify(context.receiptKeys)}::jsonb))` : Prisma.empty}
      SELECT DISTINCT ${personKey} AS key FROM recruiting_crm_contacts cc
      WHERE cc."userId" = ${actor.userId} AND cc."spaceId" = ${actor.spaceId}
        AND cc.id IN (${Prisma.join(contactIds)})`;
    const known = new Set(keys);
    for (const { key } of people) if (!known.has(key)) keys.push(key);
  }
  if (!whole && roleIds.length) {
    // A role's people: its candidates now, and everyone the last build placed in the role.
    const people = await tx.$queryRaw<{ key: string }[]>`
      SELECT "candidateKey" AS key FROM recruiting_candidates WHERE "roleId" IN (${Prisma.join(roleIds)})
      UNION SELECT person_key FROM recruiting_contact_people
        WHERE ${owner} AND role_ids && ${roleIds}::text[]
      UNION SELECT person_key FROM recruiting_contact_person_roles
        WHERE ${owner} AND role_id IN (${Prisma.join(roleIds)})`;
    for (const { key } of people) if (!keys.includes(key)) keys.push(key);
  }
  // A role change can expand to no current or previously indexed people.
  if (!whole && !keys.length)
    return tx.recruitingContactPeopleBuild.update({
      where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
      data: { builtAt: new Date() },
      select: { people: true },
    });
  if (keys.length > KEYED_LIMIT) whole = true;
  // A mail-only contact and the candidate it was matched to are rebuilt together.
  for (let grew = !whole; grew; ) {
    grew = false;
    for (const contact of context.named)
      if ([contact.key, ...contact.sources].some((key) => keys.includes(key)))
        for (const key of [contact.key, ...contact.sources])
          if (!keys.includes(key)) {
            keys.push(key);
            grew = true;
          }
  }
  const people = peopleSql(actor, {
    ...context,
    verifiedAddresses: Object.fromEntries(context.verifiedEmails),
    activity: true,
    detail: true,
    display: "fields",
    skills: true,
    roleActivity: true,
    ...(whole ? {} : { keys }),
  });
  await tx.$executeRaw`DELETE FROM recruiting_contact_person_roles WHERE ${owner}
    ${whole ? Prisma.empty : Prisma.sql`AND person_key IN (${Prisma.join(keys)})`}`;
  if (!whole)
    await tx.$executeRaw`DELETE FROM recruiting_contact_people
      WHERE ${owner} AND person_key IN (${Prisma.join(keys)})`;
  await tx.$queryRaw(Prisma.sql`
    WITH ${people},
    ${
      whole
        ? Prisma.sql`gone AS (
      DELETE FROM recruiting_contact_people x WHERE x.user_id = ${actor.userId}
        AND x.space_id = ${actor.spaceId}
        AND NOT EXISTS (SELECT 1 FROM people p WHERE p.person_key = x.person_key)
      RETURNING 1
    ),`
        : Prisma.empty
    }
    written_people AS (
      INSERT INTO recruiting_contact_people AS x (user_id, space_id, person_key, ${contactColumns()})
      SELECT ${actor.userId}, ${actor.spaceId}, p.person_key, NULLIF(${NAME_KEY}, ''), p.name,
        p.title, p.company, p.location, p.linkedin_url, p.email, p.skills, p.status,
        COALESCE(p.role_ids, ARRAY[]::text[]), COALESCE(p.roles, '[]'::jsonb), p.note_key,
        COALESCE(p.shortlisted, false), p.added_at, p.last_contacted, p.last_replied
      FROM people p
      -- Only rows that differ are written: most of a large account is unchanged, and
      -- rewriting every row on each build was much of its cost.
      ON CONFLICT (user_id, space_id, person_key) DO UPDATE
        SET (${contactColumns()}) = ROW(${contactColumns("excluded.")})
        WHERE (${contactColumns("x.")}) IS DISTINCT FROM (${contactColumns("excluded.")})
      RETURNING 1
    ),
    written_roles AS (
      INSERT INTO recruiting_contact_person_roles (user_id, space_id, person_key, role_id,
        last_contacted, last_replied)
      SELECT ${actor.userId}, ${actor.spaceId}, person_key, role_id, last_contacted, last_replied
      FROM role_activity
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM written_people) AS people`);
  const [total] = await tx.$queryRaw<{ people: bigint }[]>`
    SELECT count(*) AS people FROM recruiting_contact_people WHERE ${owner}`;
  const count = Number(total?.people ?? 0);
  await tx.$executeRaw`INSERT INTO recruiting_contact_people_builds
      (user_id, space_id, built_at, people, identity_digest)
    VALUES (${actor.userId}, ${actor.spaceId}, now(), ${count}, ${identity})
    ON CONFLICT (user_id, space_id) DO UPDATE SET built_at = excluded.built_at,
      people = excluded.people, identity_digest = excluded.identity_digest`;
  return { people: count };
}

export async function listRecruitingContactsInTransaction(
  prisma: Prisma.TransactionClient,
  actor: Actor,
  rawInput: ListRecruitingContactsInput,
): Promise<ListRecruitingContactsOutput> {
  const input = ListInputSchema.parse(rawInput);
  const offset = input.cursor ? Number(input.cursor) : 0;
  const { filters } = input;
  const [build] = await prisma.$queryRaw<{ built_at: Date; people: number; pending: boolean }[]>`
    SELECT built_at, people, EXISTS (
      SELECT 1 FROM recruiting_contact_people_pending p
      WHERE p.user_id = b.user_id AND p.space_id = b.space_id
    ) AS pending FROM recruiting_contact_people_builds b
    WHERE b.user_id = ${actor.userId} AND b.space_id = ${actor.spaceId}`;
  // Never built: build now, ahead of other accounts, and say the list is still being prepared.
  // Past the daily reconcile: queue a rebuild and serve the current rows. A finished build
  // re-reads open screens.
  if (!build) {
    await prisma.$executeRaw`SELECT public.rakazo_queue_contact_people_build(${actor.userId}, ${actor.spaceId}, true)`;
    return { items: [], total: 0, nextCursor: null, preparing: true };
  }
  const stale = Date.now() - build.built_at.getTime() > CONTACT_PEOPLE_RECONCILE_MS;
  if (stale)
    await prisma.$executeRaw`SELECT public.rakazo_queue_contact_people_build(${actor.userId}, ${actor.spaceId})`;
  // One indexed read of the account's read model: the page in order, with what it shows.
  // A role filter reads outreach dates of those roles only.
  const roleIds = filters.roleIds?.length ? filters.roleIds : undefined;
  const dates = roleIds ? ROLE_DATES : ACCOUNT_DATES;
  const from = Prisma.sql`FROM recruiting_contact_people p
    ${
      roleIds
        ? Prisma.sql`LEFT JOIN LATERAL (
      SELECT max(ra.last_contacted) AS last_contacted, max(ra.last_replied) AS last_replied
      FROM recruiting_contact_person_roles ra
      WHERE ra.user_id = p.user_id AND ra.space_id = p.space_id AND ra.person_key = p.person_key
        AND ra.role_id IN (${Prisma.join(roleIds)})
    ) ra ON true`
        : Prisma.empty
    }
    WHERE p.user_id = ${actor.userId} AND p.space_id = ${actor.spaceId} ${filterSql(actor, filters, dates)}`;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT p.person_key, p.name, p.title, p.company, p.location, p.linkedin_url, p.email,
      p.status, p.roles, p.note_key, p.added_at, ${dates.contacted} AS last_contacted,
      ${dates.replied} AS last_replied
    ${from}
    ORDER BY ${orderSql(input.sort, dates)}
    LIMIT ${input.limit} OFFSET ${offset}`);
  // The unfiltered total was counted by the build; a filtered one is counted here.
  const filtered = Object.values(filters).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined && value !== "",
  );
  const total = filtered
    ? Number(
        (await prisma.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT count(*) AS total ${from}`))[0]
          ?.total ?? 0,
      )
    : build.people;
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
  const iso = (date: Date | null) => (date ? date.toISOString() : null);
  const items = rows.map((row) => {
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
    });
  await withCompanyFacts(prisma, items.flatMap((item) => (item.savedProfile ? [item.savedProfile] : [])));
  // A homepage the company table gave links the shown company when the profile had none.
  for (const item of items) {
    if (item.companyWebsiteUrl || !item.company || !item.savedProfile) continue;
    const name = item.company.trim().toLowerCase();
    const sites = new Set(
      item.savedProfile.experience
        .filter((job) => job.company_name?.trim().toLowerCase() === name && job.company_url)
        .map((job) => job.company_url!),
    );
    if (sites.size === 1) item.companyWebsiteUrl = [...sites][0]!;
  }
  return {
    items,
    total,
    // Keep visible rows during refresh. An empty match cannot establish absence yet.
    ...(total === 0 && (build.pending || stale) ? { preparing: true } : {}),
    nextCursor: offset + rows.length < total ? String(offset + rows.length) : null,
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

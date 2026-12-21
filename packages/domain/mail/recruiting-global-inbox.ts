import { createHash } from "node:crypto";
import type {
  Actor,
  GlobalRecruitingInboxInput,
  GlobalRecruitingInboxOutput,
  RecruitingCorrespondence,
  RecruitingRoleCandidate,
} from "@rakazo/contracts";
import {
  GlobalRecruitingInboxInputSchema,
  inboxMessageKey,
  inboxThreadKey,
  isHtmlEmailBody,
  RecruitingCorrespondenceSchema,
  RecruitingCrmProfileSchema,
  RecruitingHistoryImportSchema,
  RecruitingRoleCandidateSchema,
  recruitingCandidateRanking,
} from "@rakazo/contracts";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { candidateIndexQuery } from "../roles/recruiting.js";
import { productMailSql } from "./recruiting-product-mail.js";
import { reviewedGmailDeliveriesSql } from "./recruiting-gmail-contact-addresses.js";
import { applyMailToNoReplyReminders } from "../outreach/recruiting-no-reply.js";
import { INTERESTED_CODES } from "../outreach/recruiting-outreach-people.js";
import { listRecruitingSavedProfiles } from "../candidates/recruiting-saved-profiles.js";
import { IsolationError } from "@rakazo/db";

type Email = RecruitingCorrespondence["emails"][number];
type Tx = Prisma.TransactionClient;
const emailSchema = RecruitingCorrespondenceSchema.shape.emails.element;
const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const date = (value: string | null) =>
  value && Number.isFinite(Date.parse(value)) ? new Date(value) : null;
const owned = (actor: Pick<Actor, "userId" | "spaceId">) => ({
  userId: actor.userId,
  spaceId: actor.spaceId,
});
const safeLike = (value: string) => `%${value.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const inboxMessageDedupeKey = inboxMessageKey;

async function requireRole(tx: Tx, actor: Pick<Actor, "userId" | "spaceId">, roleId: string) {
  // The conversation first, in its own statement: role writers and event appends lock it before
  // the role, so one statement locking the role first could deadlock with them.
  await tx.$queryRaw`SELECT t.id FROM threads t WHERE t.id=(SELECT "sourceThreadId" FROM recruiting_roles WHERE id=${roleId} AND "userId"=${actor.userId} AND "spaceId"=${actor.spaceId}) AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} FOR SHARE`;
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT r.id FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId"
    WHERE r.id=${roleId} AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL
    AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND t."activeRecruitingRoleId"=r.id FOR SHARE OF r`;
  if (!rows.length) throw new IsolationError();
}

/** A conversation of this user that is still open: the owner of mail it sent outside a role. */
async function requireConversation(
  tx: Tx,
  actor: Pick<Actor, "userId" | "spaceId">,
  threadId: string,
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM threads t
    WHERE t.id=${threadId} AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
    AND NOT EXISTS (SELECT 1 FROM chat_groups g WHERE g.id=t."groupId" AND g."archivedAt" IS NOT NULL)
    FOR SHARE OF t`;
  if (!rows.length) throw new IsolationError();
}

/** Stored mail belongs to one role, or to the conversation that sent it outside a role. */
export type RecruitingInboxOwner =
  | { roleId: string; conversationId?: undefined }
  | { roleId?: undefined; conversationId: string };

async function put(
  tx: Tx,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: RecruitingInboxOwner & {
    email: Email;
    observedAt: Date;
    kind: "observed" | "import" | "crm";
    receiptId?: string;
    ordinal?: number;
    person?: RecruitingRoleCandidate;
    organizationId?: string | null;
  },
) {
  const email = emailSchema.parse(input.email);
  const organizationId = input.organizationId ?? email.crm?.organizationId ?? null;
  const originKey = JSON.stringify([email.sourceId, organizationId, email.id]);
  const id = hash([
    actor.userId,
    actor.spaceId,
    // A role's rows keep the ids they were stored under before conversations could own mail.
    input.roleId ?? { conversation: input.conversationId },
    input.kind,
    input.receiptId ?? originKey,
    input.ordinal ?? 0,
  ]);
  const thread =
    email.sourceId && email.providerThreadId && email.eaccount
      ? inboxThreadKey({
          sourceId: email.sourceId,
          organizationId,
          mailbox: email.eaccount,
          threadId: email.providerThreadId,
        })
      : null;
  const search = [email.subject, email.sender, ...email.recipients, email.body, email.eaccount]
    .filter(Boolean)
    .join("\n");
  await tx.$executeRaw`INSERT INTO recruiting_inbox_messages
    (id,user_id,space_id,role_id,thread_id,origin_key,dedupe_key,thread_key,source_id,organization_id,source_kind,receipt_id,receipt_ordinal,observed_at,message_at,direction,search_text,email,person)
    VALUES (${id},${actor.userId},${actor.spaceId},${input.roleId ?? null},${input.conversationId ?? null},${originKey},${inboxMessageDedupeKey(email, organizationId)},${thread},${email.sourceId},${organizationId},${input.kind},${input.receiptId ?? null},${input.ordinal ?? null},${input.observedAt},${date(email.date)},${email.direction ?? email.crm?.direction ?? null},${search},${JSON.stringify(email)}::jsonb,${input.person ? JSON.stringify(input.person) : null}::jsonb)
    ON CONFLICT (id) DO UPDATE SET dedupe_key=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.dedupe_key WHEN EXCLUDED.source_kind='observed' AND (EXCLUDED.email->>'eaccount') IS NULL THEN recruiting_inbox_messages.dedupe_key ELSE EXCLUDED.dedupe_key END,thread_key=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.thread_key WHEN EXCLUDED.source_kind='observed' THEN COALESCE(EXCLUDED.thread_key,recruiting_inbox_messages.thread_key) ELSE EXCLUDED.thread_key END,source_id=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.source_id ELSE EXCLUDED.source_id END,observed_at=GREATEST(recruiting_inbox_messages.observed_at,EXCLUDED.observed_at),message_at=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.message_at WHEN EXCLUDED.source_kind='observed' THEN COALESCE(EXCLUDED.message_at,recruiting_inbox_messages.message_at) ELSE EXCLUDED.message_at END,direction=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.direction WHEN EXCLUDED.source_kind='observed' THEN COALESCE(EXCLUDED.direction,recruiting_inbox_messages.direction) ELSE EXCLUDED.direction END,search_text=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.search_text WHEN EXCLUDED.source_kind='observed' AND COALESCE((EXCLUDED.email->>'snippet')::boolean,false) AND NOT COALESCE((recruiting_inbox_messages.email->>'snippet')::boolean,false) THEN recruiting_inbox_messages.search_text ELSE EXCLUDED.search_text END,email=(CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.email WHEN EXCLUDED.source_kind='observed' AND COALESCE((EXCLUDED.email->>'snippet')::boolean,false) AND NOT COALESCE((recruiting_inbox_messages.email->>'snippet')::boolean,false)
      THEN recruiting_inbox_messages.email || EXCLUDED.email || jsonb_build_object('body',recruiting_inbox_messages.email->'body','snippet',false,'date',COALESCE(NULLIF(EXCLUDED.email->'date','null'::jsonb),recruiting_inbox_messages.email->'date'),'direction',COALESCE(NULLIF(EXCLUDED.email->'direction','null'::jsonb),recruiting_inbox_messages.email->'direction')) ELSE EXCLUDED.email END)
      || CASE WHEN EXCLUDED.source_kind='observed'
        AND EXCLUDED.observed_at >= recruiting_inbox_messages.observed_at
        AND EXCLUDED.email->>'eaccount' IS NULL
        AND recruiting_inbox_messages.thread_key::jsonb->>0 = EXCLUDED.source_id
        AND recruiting_inbox_messages.thread_key::jsonb->>1 IS NOT DISTINCT FROM EXCLUDED.organization_id
        AND recruiting_inbox_messages.thread_key::jsonb->>3 = EXCLUDED.email->>'providerThreadId'
        THEN jsonb_build_object('eaccount',recruiting_inbox_messages.thread_key::jsonb->>2)
        ELSE '{}'::jsonb END
      || CASE WHEN EXCLUDED.source_kind='observed' AND (recruiting_inbox_messages.email ? 'attachments' OR EXCLUDED.email ? 'attachments') THEN jsonb_build_object('attachments', (SELECT COALESCE(jsonb_agg(file),'[]'::jsonb) FROM (SELECT DISTINCT ON (file->>'id') file FROM jsonb_array_elements(CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN COALESCE(EXCLUDED.email->'attachments','[]'::jsonb)||COALESCE(recruiting_inbox_messages.email->'attachments','[]'::jsonb) ELSE COALESCE(recruiting_inbox_messages.email->'attachments','[]'::jsonb)||COALESCE(EXCLUDED.email->'attachments','[]'::jsonb) END) WITH ORDINALITY files(file,ordinal) ORDER BY file->>'id',ordinal DESC) exact_attachments)) ELSE '{}'::jsonb END,
      person=CASE WHEN recruiting_inbox_messages.observed_at > EXCLUDED.observed_at THEN recruiting_inbox_messages.person ELSE COALESCE(EXCLUDED.person,recruiting_inbox_messages.person) END
    WHERE recruiting_inbox_messages.observed_at <= EXCLUDED.observed_at OR (EXCLUDED.source_kind='observed' AND EXCLUDED.email ? 'attachments')`;
}

/** A display projection of an already authorized canonical read, never new provider authority. */
export async function projectRecruitingInboxMessages(
  prisma: PrismaClient,
  actor: Actor,
  input: RecruitingInboxOwner & {
    emails: readonly Email[];
    observedAt: Date;
    people?: readonly RecruitingRoleCandidate[];
  },
  authorize?: (tx: Tx) => Promise<void>,
) {
  await prisma.$transaction(async (tx) => {
    await projectRecruitingInboxInTransaction(tx, actor, input);
    await authorize?.(tx);
  });
}

export async function projectRecruitingInboxInTransaction<
  T extends Pick<Actor, "userId" | "spaceId">,
>(
  tx: Tx,
  actor: T,
  input: RecruitingInboxOwner & {
    emails: readonly Email[];
    observedAt: Date;
    people?: readonly RecruitingRoleCandidate[];
  },
) {
  if (input.roleId !== undefined) await requireRole(tx, actor, input.roleId);
  else await requireConversation(tx, actor, input.conversationId);
  for (const email of input.emails) {
    const people = input.people ?? [];
    const person = email.crm
      ? people.find(
          (candidate) =>
            candidate.crm?.serverId === email.sourceId &&
            candidate.crm?.organizationId === email.crm?.organizationId &&
            candidate.crm?.candidateId === email.crm?.candidateId,
        )
      : email.candidateKey
        ? people.find((candidate) => candidate.sourced?.candidateKey === email.candidateKey)
        : undefined;
    await put(tx, actor, { ...input, email, kind: "observed", person });
  }
  if (input.roleId !== undefined && input.emails.length)
    await applyMailToNoReplyReminders(tx, actor, input.roleId);
}

/** Missing receipt rows, not fabricated progress records, form the bounded backfill cursor. */
async function backfill(tx: Tx, actor: Actor) {
  const batchSize = 500;
  const people = new Map<string, RecruitingRoleCandidate | null>();
  const imports = await tx.$queryRaw<
    {
      roleId: string;
      receiptId: string;
      ordinal: bigint;
      createdAt: Date;
      email: unknown;
      metadata: unknown;
    }[]
  >`
    WITH receipts AS MATERIALIZED (
    SELECT r.id AS "roleId",e.id AS "receiptId",e."createdAt",jsonb_build_object('version',e.result->'version','roleId',e.result->'roleId','sourceSha256',e.result->'sourceSha256','importedAt',e.result->'importedAt') AS metadata,
      CASE WHEN jsonb_typeof(e.result->'emails')='array' THEN e.result->'emails' ELSE '[]'::jsonb END AS emails
    FROM external_effects e JOIN runs run ON run.id=e."runId" JOIN bots b ON b.id=run."botId"
    JOIN recruiting_role_revisions rev ON rev.id=run."initialRecruitingRoleRevisionId"
    JOIN recruiting_roles r ON r.id=rev."roleId" JOIN threads t ON t.id=run."threadId"
    WHERE e."spaceId"=${actor.spaceId} AND e.kind='recruiting_history_import' AND e.status='completed'
      AND run."userId"=${actor.userId} AND run."spaceId"=${actor.spaceId} AND run.trigger='tool_background' AND run.status='completed'
      AND b."userId"=${actor.userId} AND b."spaceId"=${actor.spaceId} AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
      AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL AND t."activeRecruitingRoleId"=r.id
      AND e.request->>'roleId'=r.id AND e.result->>'roleId'=r.id
    ) SELECT receipt."roleId",receipt."receiptId",mail.ordinality AS ordinal,receipt."createdAt",mail.value AS email,receipt.metadata
    FROM receipts receipt CROSS JOIN LATERAL jsonb_array_elements(receipt.emails) WITH ORDINALITY AS mail
    WHERE NOT EXISTS (SELECT 1 FROM recruiting_inbox_messages seen WHERE seen.user_id=${actor.userId} AND seen.space_id=${actor.spaceId} AND seen.receipt_id=receipt."receiptId" AND seen.receipt_ordinal=mail.ordinality)
    ORDER BY receipt."createdAt",receipt."receiptId",mail.ordinality LIMIT ${batchSize + 1}`;
  for (const row of imports.slice(0, batchSize)) {
    RecruitingHistoryImportSchema.pick({
      version: true,
      roleId: true,
      sourceSha256: true,
      importedAt: true,
    }).parse(row.metadata);
    const email = emailSchema.parse(row.email);
    if (email.savedRead || email.crm) throw new Error("Imported mail has live provider authority");
    await put(tx, actor, {
      roleId: row.roleId,
      receiptId: row.receiptId,
      ordinal: Number(row.ordinal),
      observedAt: row.createdAt,
      email: { ...email, imported: true },
      kind: "import",
    });
  }
  // Existing mirror ownership and exact role attachment supply provenance; missing mailbox stays unknown.
  const mirrors = await tx.$queryRaw<
    {
      roleId: string;
      id: string;
      sourceId: string;
      sourceName: string;
      organizationId: string;
      candidateId: string;
      messageId: string;
      providerThreadId: string | null;
      direction: string | null;
      sender: string | null;
      recipients: unknown;
      subject: string | null;
      body: string | null;
      sentAt: Date | null;
      syncedAt: Date;
    }[]
  >`
    SELECT r.id AS "roleId",m.id,m."mcpServerId" AS "sourceId",s.name AS "sourceName",m."organizationId",m."crmCandidateId" AS "candidateId",m."crmMessageId" AS "messageId",m."threadId" AS "providerThreadId",m.direction,m.sender,m.recipients,m.subject,m.body,m."sentAt",m."syncedAt"
    FROM recruiting_crm_messages m JOIN mcp_servers s ON s.id=m."mcpServerId"
    JOIN recruiting_roles r ON r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL
    JOIN threads t ON t.id=r."sourceThreadId"
    LEFT JOIN recruiting_crm_workspace_attachments a ON a."roleId"=r.id AND a."userId"=${actor.userId} AND a."spaceId"=${actor.spaceId}
    LEFT JOIN external_effects binding ON binding.id=r."crmBindingEffectId" AND binding."spaceId"=${actor.spaceId} AND binding.kind='recruiting_crm_target' AND binding.status='completed'
    WHERE m."userId"=${actor.userId} AND m."spaceId"=${actor.spaceId} AND s."userId"=${actor.userId} AND s."spaceId"=${actor.spaceId}
      AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND t."activeRecruitingRoleId"=r.id
      AND ((a."roleId" IS NOT NULL AND a."mcpServerId"=m."mcpServerId" AND a."organizationId"=m."organizationId" AND a."crmRoleId"=m."crmRoleId")
        OR (a."roleId" IS NULL AND binding.result->>'roleId'=r.id AND binding.result->'target'->>'mcpServerId'=m."mcpServerId" AND binding.result->'target'->>'organizationId'=m."organizationId" AND binding.result->'target'->>'crmRoleId'=m."crmRoleId"))
      AND NOT EXISTS (SELECT 1 FROM recruiting_inbox_messages seen WHERE seen.user_id=${actor.userId} AND seen.space_id=${actor.spaceId} AND seen.role_id=r.id AND seen.source_kind='crm' AND seen.receipt_id=m.id AND seen.observed_at>=m."syncedAt")
    ORDER BY m."syncedAt",m.id,r.id LIMIT ${batchSize + 1}`;
  for (const row of mirrors.slice(0, batchSize)) {
    const personKey = JSON.stringify([row.sourceId, row.organizationId, row.candidateId]);
    if (!people.has(personKey))
      people.set(
        personKey,
        await savedPerson(tx, actor, row.roleId, { sourceId: row.sourceId }, null, {
          organizationId: row.organizationId,
          candidateId: row.candidateId,
        }),
      );
    await put(tx, actor, {
      roleId: row.roleId,
      organizationId: row.organizationId,
      receiptId: row.id,
      observedAt: row.syncedAt,
      kind: "crm",
      person: people.get(personKey) ?? undefined,
      email: {
        id: JSON.stringify([row.sourceId, row.organizationId, row.candidateId, row.messageId]),
        sourceId: row.sourceId,
        sourceName: row.sourceName,
        providerMessageId: row.messageId,
        providerThreadId: row.providerThreadId,
        savedRead: null,
        sender: row.sender,
        recipients: zRecipients(row.recipients),
        subject: row.subject ?? "",
        body: row.body ?? "",
        snippet: row.body === null,
        date: row.sentAt?.toISOString() ?? null,
        direction:
          row.direction === "sent" || row.direction === "received" || row.direction === "manual"
            ? row.direction
            : null,
        url: null,
      },
    });
  }
  return { importsComplete: imports.length <= batchSize, crmComplete: mirrors.length <= batchSize };
}
/** One bounded background chunk; display reads never invoke it. */
export async function indexRecruitingInboxBatch(
  prisma: PrismaClient,
  actor: Actor,
  authorize?: () => Promise<void>,
) {
  return prisma.$transaction(
    async (tx) => {
      await authorize?.();
      const coverage = await backfill(tx, actor);
      await tx.recruitingInboxIndexProgress.upsert({
        where: { userId_spaceId: owned(actor) },
        create: { ...owned(actor), ...coverage },
        update: { ...coverage, checkedAt: new Date() },
      });
      await authorize?.();
      return coverage;
    },
    { timeout: 60_000 },
  );
}

function zRecipients(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

type CrmIdentity = { organizationId: string; candidateId: string };
type SavedCrmContacts = Map<string, Prisma.RecruitingCrmContactGetPayload<object>>;
const crmContactKey = (sourceId: string, identity: CrmIdentity) =>
  JSON.stringify([sourceId, identity.organizationId, identity.candidateId]);

/** The CRM person a mail row names: the mirror's identity, else the saved DTO's (identity only). */
function crmIdentityOf(
  email: Pick<Email, "sourceId" | "crm">,
  existing: unknown,
  crmIdentity?: CrmIdentity,
) {
  const supplied = existing ? RecruitingRoleCandidateSchema.parse(existing) : null;
  return (
    crmIdentity ?? email.crm ?? (supplied?.crm?.serverId === email.sourceId ? supplied.crm : null)
  );
}

/** One read for every CRM person on a page instead of one lookup per row. */
async function savedCrmContacts(
  tx: Tx,
  actor: Actor,
  people: { sourceId: string; identity: CrmIdentity }[],
): Promise<SavedCrmContacts> {
  if (!people.length) return new Map();
  const contacts = await tx.recruitingCrmContact.findMany({
    where: {
      ...owned(actor),
      archivedAt: null,
      OR: people.map(({ sourceId, identity }) => ({
        mcpServerId: sourceId,
        organizationId: identity.organizationId,
        crmCandidateId: identity.candidateId,
      })),
    },
  });
  return new Map(
    contacts.map((contact) => [
      crmContactKey(contact.mcpServerId, {
        organizationId: contact.organizationId,
        candidateId: contact.crmCandidateId,
      }),
      contact,
    ]),
  );
}

/** The role's person at each address, by the one address match product mail uses (one person only). */
async function rolePeopleByAddress(
  tx: Tx,
  actor: Actor,
  wanted: { roleId: string; addresses: string[] }[],
): Promise<Map<string, string>> {
  const roleIds = [...new Set(wanted.map((item) => item.roleId))];
  const addresses = [...new Set(wanted.flatMap((item) => item.addresses))];
  if (!roleIds.length || !addresses.length) return new Map();
  const rows = await tx.$queryRaw<{ roleId: string; email: string; person: string }[]>(Prisma.sql`
    WITH roles AS (
      SELECT r.id, r."sourceThreadId" AS thread_id FROM recruiting_roles r
      WHERE r."userId" = ${actor.userId} AND r."spaceId" = ${actor.spaceId} AND r.id IN (${Prisma.join(roleIds)})
    ), ${productMailSql(actor, roleIds, undefined)}
    wanted AS (SELECT "roleId", email, person FROM candidate_addresses WHERE email IN (${Prisma.join(addresses)}))
    SELECT * FROM wanted`);
  return new Map(rows.map((row) => [`${row.roleId}\u0000${row.email}`, row.person]));
}

/** Reuse saved role rows and owned lookup profiles; never fetch a provider to decorate a card. */
async function savedPerson(
  tx: Tx,
  actor: Actor,
  roleId: string,
  email: Pick<Email, "sourceId" | "candidateKey" | "crm">,
  existing: unknown,
  crmIdentity?: CrmIdentity,
  crmContacts?: SavedCrmContacts,
  sourced?: SavedSourcedPeople,
): Promise<RecruitingRoleCandidate | null> {
  const supplied = existing ? RecruitingRoleCandidateSchema.parse(existing) : null;
  // Saved DTOs establish identity, never the current grade or role revision.
  const identity = crmIdentityOf(email, existing, crmIdentity);
  if (identity) {
    const contact = crmContacts
      ? (crmContacts.get(crmContactKey(email.sourceId, identity)) ?? null)
      : await tx.recruitingCrmContact.findFirst({
          where: {
            ...owned(actor),
            mcpServerId: email.sourceId,
            organizationId: identity.organizationId,
            crmCandidateId: identity.candidateId,
            archivedAt: null,
          },
        });
    if (!contact) return null;
    const profile = RecruitingCrmProfileSchema.safeParse(contact.profile);
    return RecruitingRoleCandidateSchema.parse({
      key: `crm:${contact.crmCandidateId}`,
      name: contact.name,
      title: contact.title,
      location: contact.location,
      email: contact.email,
      linkedinUrl: contact.linkedinUrl,
      sourced: null,
      shortlisted: false,
      shortlistedAt: null,
      crm: {
        serverId: contact.mcpServerId,
        organizationId: contact.organizationId,
        candidateId: contact.crmCandidateId,
        stage: contact.stage,
        contactStatus: contact.contactStatus,
        outreachStatus: contact.outreachStatus,
        phone: contact.phone,
        company: contact.company,
        ...(profile.success ? { profile: profile.data } : {}),
        interest: contact.interest,
        reviewed: contact.reviewed,
        lastReplyAt: contact.lastReplyAt?.toISOString() ?? null,
        resumeReceived: contact.resumeReceived,
      },
    });
  }
  const candidateKey = email.candidateKey ?? supplied?.sourced?.candidateKey;
  if (!candidateKey) return null;
  const people = sourced ?? (await savedSourcedPeople(tx, actor, [{ roleId, candidateKey }]));
  return people.get(sourcedPersonKey(roleId, candidateKey)) ?? null;
}

type SavedSourcedPeople = Map<string, RecruitingRoleCandidate>;
const sourcedPersonKey = (roleId: string, candidateKey: string) => `${roleId}\u0000${candidateKey}`;

/**
 * One ranking read per role for every sourced person on a page. The role's candidate index is
 * built whole before it is filtered, so one read per row repeated it for each person (stage
 * 12-17: 14–18 reads of about 1 s each ran past the request's 15 s transaction).
 */
async function savedSourcedPeople(
  tx: Tx,
  actor: Actor,
  wanted: { roleId: string; candidateKey: string }[],
): Promise<SavedSourcedPeople> {
  const keysByRole = new Map<string, Set<string>>();
  for (const { roleId, candidateKey } of wanted)
    keysByRole.set(roleId, (keysByRole.get(roleId) ?? new Set()).add(candidateKey));
  if (!keysByRole.size) return new Map();
  const rows: (SourcedRow & { roleId: string })[] = [];
  for (const [roleId, keys] of keysByRole) {
    const found = await tx.$queryRaw<SourcedRow[]>(
      Prisma.sql`${candidateIndexQuery(roleId, "ranking")} SELECT DISTINCT ON ("candidateKey") * FROM base WHERE "candidateKey" IN (${Prisma.join([...keys])})`,
    );
    rows.push(...found.map((row) => ({ ...row, roleId })));
  }
  if (!rows.length) return new Map();
  const roles = await tx.recruitingRole.findMany({
    where: { id: { in: [...new Set(rows.map((row) => row.roleId))] } },
    select: { id: true, currentRevisionId: true },
  });
  const revisions = new Map(roles.map((role) => [role.id, role.currentRevisionId]));
  const profiles = await listRecruitingSavedProfiles(tx, actor, [
    ...new Set(rows.map((row) => row.candidateKey)),
  ]);
  return new Map(
    rows.filter((row) => revisions.has(row.roleId)).map((row) => [
      sourcedPersonKey(row.roleId, row.candidateKey),
      RecruitingRoleCandidateSchema.parse({
        key: `sourced:${row.candidateKey}`,
        name: row.name,
        title: row.title,
        location: row.location,
        email: null,
        linkedinUrl: row.linkedinUrl,
        shortlisted: row.shortlisted,
        shortlistedAt: row.shortlistedAt,
        crm: null,
        sourced: {
          candidateKey: row.candidateKey,
          savedProfile: profiles.get(row.candidateKey) ?? null,
          ranking: recruitingCandidateRanking({
            source: row.reviewerRoleRevisionId ? "exa" : "none",
            roleRevisionId: row.reviewerRoleRevisionId,
            sourceEffectId: row.reviewerPageId,
            ...(row.gradeProviderEffectId
              ? { providerEffectId: row.gradeProviderEffectId, reason: row.gradeReason }
              : {}),
            currentRoleRevisionId: revisions.get(row.roleId)!,
            grade: row.reviewerGrade,
            score: row.reviewerScore === null ? null : Number(row.reviewerScore),
          }),
          score: null,
          rank: null,
          tier: null,
          matchSummary: null,
          criteria: [],
        },
      }),
    ]),
  );
}

type SourcedRow = {
  candidateKey: string;
  name: string | null;
  title: string | null;
  location: string | null;
  linkedinUrl: string | null;
  shortlisted: boolean;
  shortlistedAt: string | null;
  reviewerRoleRevisionId: string | null;
  reviewerPageId: string | null;
  reviewerGrade: string | null;
  reviewerScore: number | null;
  gradeProviderEffectId: string | null;
  gradeReason: string | null;
  providerPageId: string | null;
  providerScore: number | null;
  providerRoleRevisionId: string | null;
};

/** Canonical corrections first; then the existing complete-body/live-source preference and aliases. */
function corpus(actor: Actor, scope = Prisma.empty, roleThreadId?: string) {
  // Sort immutable identity and observed scalars, never full message/profile JSON. Bodies and
  // alias attachments are read only after the requested page is selected below.
  // Resolve the set of visible owners once for the account, including on a freshly imported mailbox.
  // role_id is the mail's owner: its role, or the conversation that sent it outside a role (role
  // and conversation ids never coincide); conversation_id says which.
  return Prisma.sql`WITH origins AS (
    SELECT DISTINCT ON (COALESCE(m.role_id,m.thread_id),m.origin_key)
      m.id,COALESCE(m.role_id,m.thread_id) AS role_id,m.thread_id AS conversation_id,m.origin_key,m.dedupe_key,m.thread_key,m.direction,m.message_at,
      m.source_id,m.observed_at,m.search_text,m.email->>'providerMessageId' AS provider_message_id,
      COALESCE((m.email->>'snippet')::boolean,false) AS snippet,
      COALESCE((m.email->>'imported')::boolean,false) AS imported,m.addresses
    FROM recruiting_inbox_messages m
    WHERE m.user_id=${actor.userId} AND m.space_id=${actor.spaceId} ${scope}
      AND (m.role_id IN (
        SELECT r.id FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId"
        WHERE r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL
          AND t."userId"=r."userId" AND t."spaceId"=r."spaceId" AND t."activeRecruitingRoleId"=r.id
          ${roleThreadId ? Prisma.sql`AND t.id=${roleThreadId}` : Prisma.empty}
          AND NOT EXISTS (SELECT 1 FROM chat_groups g WHERE g.id=t."groupId" AND g."archivedAt" IS NOT NULL)
      ) OR m.thread_id IN (
        SELECT t.id FROM threads t WHERE t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
          AND NOT EXISTS (SELECT 1 FROM chat_groups g WHERE g.id=t."groupId" AND g."archivedAt" IS NOT NULL)
      ))
    ORDER BY COALESCE(m.role_id,m.thread_id),m.origin_key,(m.source_kind<>'crm') DESC,m.observed_at DESC,m.receipt_id DESC NULLS LAST,m.receipt_ordinal DESC NULLS LAST,m.id DESC
  ), preferred AS (
    SELECT DISTINCT ON (role_id,dedupe_key) * FROM origins
    ORDER BY role_id,dedupe_key,snippet,imported,observed_at DESC,id DESC
  ), mail AS (SELECT *, COALESCE(thread_key,'message:'||id) AS view_key FROM preferred)`;
}

// Attachments with distinct IDs may arrive through separate observations of one message.
function pageFiles(actor: Actor) {
  return Prisma.sql`stored_files AS (
      SELECT DISTINCT ON(alias.role_id,alias.dedupe_key,file->>'id') alias.role_id,alias.dedupe_key,file
      FROM origins alias JOIN page ON page.role_id=alias.role_id AND page.dedupe_key=alias.dedupe_key
      JOIN recruiting_inbox_messages stored ON stored.id=alias.id
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(stored.email->'attachments','[]'::jsonb)) file
      ORDER BY alias.role_id,alias.dedupe_key,file->>'id',alias.observed_at DESC
    ), submitted_files AS (
      SELECT p.role_id,p.dedupe_key,jsonb_build_object('id',a.id,'name',a.name,'mimeType',a."mimeType",'size',a.size) AS file
      FROM (${reviewedGmailDeliveriesSql(actor, undefined, true)}) d
      JOIN page p ON p.id=d.inbox_id AND p.direction='sent'
      JOIN recruiting_role_revisions dispatch_role ON dispatch_role.id=d.dispatch_revision_id AND dispatch_role."roleId"=p.role_id
      JOIN artifacts a ON a.id=d.submitted->>'id' AND a."userId"=${actor.userId} AND a."spaceId"=${actor.spaceId}
        AND a."mimeType"='application/pdf'
        AND d.submitted=jsonb_build_object('id',a.id,'name',a.name,'hash',a.hash,'version',a.version,'size',a.size)
      WHERE d.request->'attachments'->d.address=d.submitted AND d.request->'emails' @>
        jsonb_build_array(jsonb_build_object('to',jsonb_build_array(d.address),'attachmentArtifactId',a.id))
        AND EXISTS (
          SELECT 1 FROM messages card JOIN runs origin ON origin.id=card."runId" AND origin."threadId"=card."threadId"
            AND origin."userId"=${actor.userId} AND origin."spaceId"=${actor.spaceId} AND origin."botId"=card."botId"
          JOIN recruiting_role_revisions card_role ON card_role.id=origin."initialRecruitingRoleRevisionId" AND card_role."roleId"=p.role_id
          JOIN LATERAL (SELECT e.payload FROM events e WHERE e.type='effect.approval.answered'
            AND e."spaceId"=${actor.spaceId} AND e."threadId"=card."threadId" AND e."runId"=card."runId"
            AND e.payload->>'effectId'=d.effect_id AND e.payload->>'messageId'=card.id ORDER BY e.seq DESC LIMIT 1) decision ON true
          WHERE card."threadId"=d."sourceThreadId" AND card.role='bot'
            AND decision.payload->>'answeredByUserId'=${actor.userId} AND decision.payload->>'answer' IN ('allow','always')
            AND card.blocks @> jsonb_build_array(
              jsonb_build_object('kind','ask','approvalEffectId',d.effect_id,'status','answered','answer',decision.payload->>'answer'),
              jsonb_build_object('kind','file','artifactId',a.id,'name',a.name,'mimeType',a."mimeType",'size',a.size)))
    ), page_files AS (
      SELECT role_id,dedupe_key,jsonb_agg(file ORDER BY file->>'id') AS attachments
      FROM (SELECT DISTINCT ON(role_id,dedupe_key,file->>'id') role_id,dedupe_key,file FROM (
        SELECT *,1 AS priority FROM stored_files UNION ALL SELECT *,0 AS priority FROM submitted_files
      ) files ORDER BY role_id,dedupe_key,file->>'id',priority) exact_files GROUP BY role_id,dedupe_key
    )`;
}

// A later provider read can refresh the body without repeating the verified mailbox
// or direction. Both Inbox views use the facts already indexed for this exact original.
const displayEmail = Prisma.sql`original.email
  || jsonb_strip_nulls(jsonb_build_object(
    'direction', original.direction,
    'eaccount', CASE WHEN original.email->>'eaccount' IS NULL
      AND original.thread_key::jsonb->>0 = original.email->>'sourceId'
      AND original.thread_key::jsonb->>1 IS NOT DISTINCT FROM original.organization_id
      AND original.thread_key::jsonb->>3 = original.email->>'providerThreadId'
      THEN original.thread_key::jsonb->>2 END))
  || CASE WHEN files.attachments IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('attachments',files.attachments) END`;

export async function readObservedRoleMail(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; threadId: string; sourceIds: string[]; limit: number },
) {
  if (!input.sourceIds.length) return [];
  const base = corpus(
    actor,
    Prisma.sql`AND m.role_id=${input.roleId}
    AND m.source_kind='observed' AND m.source_id IN (${Prisma.join(input.sourceIds)})`,
    input.threadId,
  );
  const rows = await prisma.$queryRaw<{ email: unknown; observedAt: Date }[]>(Prisma.sql`${base},
    page AS MATERIALIZED (SELECT * FROM mail ORDER BY message_at DESC NULLS LAST FETCH FIRST ${input.limit} ROWS WITH TIES),
    ${pageFiles(actor)}
    SELECT ${displayEmail} AS email, page.observed_at AS "observedAt"
    FROM page JOIN recruiting_inbox_messages original ON original.id=page.id
    LEFT JOIN page_files files ON files.role_id=page.role_id AND files.dedupe_key=page.dedupe_key
    ORDER BY page.message_at DESC NULLS LAST,page.id DESC`);
  return rows.map((row) => ({
    email: emailSchema.parse(row.email),
    checkedAt: row.observedAt.toISOString(),
  }));
}

const mailCursor = (at: Date | null, id: string) =>
  Buffer.from(JSON.stringify({ at: at?.toISOString() ?? null, id })).toString("base64url");

const cursorSchema = {
  parse(value: string) {
    const parsed = record(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (
      typeof parsed.id !== "string" ||
      !(
        parsed.at === null ||
        (typeof parsed.at === "string" && Number.isFinite(Date.parse(parsed.at)))
      )
    )
      throw new Error("Invalid mail cursor");
    return { id: parsed.id, at: parsed.at as string | null };
  },
};

// Both views use the thread key exposed to markRecruitingThreadHandled, even for
// single-message threads without a provider key. Reading or marking unread is independent.
function inboxCursor(actor: Actor) {
  return Prisma.sql`LEFT JOIN recruiting_inbox_cursors c ON c.user_id=${actor.userId}
    AND c.space_id=${actor.spaceId} AND c.thread_key=mail.view_key`;
}

const needsReply = Prisma.sql`NOT unknown AND latest_incoming_at IS NOT NULL
  AND latest_incoming_at>=latest_at AND (c.handled_at IS NULL OR latest_incoming_at>c.handled_at)`;

export async function readGlobalRecruitingInbox(
  prisma: PrismaClient,
  actor: Actor,
  raw: GlobalRecruitingInboxInput,
  authorize?: () => Promise<void>,
): Promise<GlobalRecruitingInboxOutput> {
  const input = GlobalRecruitingInboxInputSchema.parse({
    query: raw.query,
    roleId: raw.roleId,
    sourceId: raw.sourceId,
    unreadOnly: raw.unreadOnly,
    state: raw.state,
    thread: raw.thread,
    cursor: raw.cursor,
    offset: raw.offset,
    limit: raw.limit,
  });
  if (input.cursor && input.offset) throw new Error("Pass either a cursor or an offset.");
  const cursor = input.cursor ? cursorSchema.parse(input.cursor) : null;
  return prisma.$transaction(async (tx) => {
    await authorize?.();
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const initialization = await tx.recruitingInboxInitialization.findUnique({
      where: { userId_spaceId: owned(actor) },
    });
    const baseline = { initializedAt: initialization?.initializedAt ?? new Date() };
    const roles = await tx.recruitingRole.findMany({
      where: {
        ...owned(actor),
        archivedAt: null,
        sourceThread: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          OR: [{ groupId: null }, { group: { archivedAt: null } }],
        },
      },
      include: { sourceThread: { select: { groupId: true } } },
      orderBy: { id: "asc" },
    });
    // Conversations that sent mail outside a role, named as the chat itself is.
    const conversations = await tx.thread.findMany({
      where: {
        ...owned(actor),
        OR: [{ groupId: null }, { group: { archivedAt: null } }],
        recruitingInboxMessages: { some: owned(actor) },
      },
      select: {
        id: true,
        groupId: true,
        botId: true,
        group: { select: { name: true } },
        bot: { select: { name: true } },
      },
      orderBy: { id: "asc" },
    });
    const base = corpus(actor);
    const filter = Prisma.sql`${input.roleId ? Prisma.sql`AND mail.role_id=${input.roleId}` : Prisma.empty}${input.sourceId ? Prisma.sql`AND source_id=${input.sourceId}` : Prisma.empty}`;
    const thread = input.thread;
    // Both windows sort by thread first. Keep large search text and source metadata out of the returned page.
    const searchPattern = input.query && !thread ? safeLike(input.query) : null;
    // Scheduled and Interested are what the mail service says about the thread's person for the
    // thread's role (recruiting_outreach_people, kept by the outreach sync), joined by address.
    const personState =
      input.state === "scheduled"
        ? Prisma.sql`(o.status='waiting' OR o."nextAt">(CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))`
        : input.state === "interested"
          ? Prisma.sql`o.interest = ANY(${[...INTERESTED_CODES]}::int[])`
          : null;
    const rows = await tx.$queryRaw<
      {
        id: string;
        role_id: string;
        conversation_id: string | null;
        view_key: string;
        email: unknown;
        display_email?: unknown;
        person: unknown;
        addresses: string[] | null;
        message_at: Date | null;
        latest_incoming_at: Date | null;
        total: bigint;
      }[]
    >(Prisma.sql`${base}, annotated AS (
      SELECT id,role_id,conversation_id,dedupe_key,view_key,thread_key,direction,message_at,source_id,provider_message_id,
        ${searchPattern ? Prisma.sql`bool_or(search_text ILIKE ${searchPattern}) OVER(PARTITION BY view_key,role_id)` : Prisma.sql`true`} AS matches,
        bool_or(direction IS NULL OR (direction='received' AND (message_at IS NULL OR message_at>(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))) OVER(PARTITION BY view_key) AS unknown,
        CASE WHEN bool_or(direction IS NULL OR (direction='received' AND message_at IS NULL)) OVER(PARTITION BY view_key) THEN NULL
          ELSE max(message_at) FILTER(WHERE direction='received') OVER(PARTITION BY view_key) END AS latest_incoming_at,
        max(message_at) OVER(PARTITION BY view_key) AS latest_at
      FROM mail ${thread ? Prisma.sql`WHERE view_key=${thread.key}` : Prisma.empty}
    ), ${
      personState
        ? Prisma.sql`flagged AS (
      SELECT DISTINCT m.view_key FROM mail m
      JOIN recruiting_outreach_people o ON o."userId"=${actor.userId} AND o."spaceId"=${actor.spaceId}
        AND o."roleId"=m.role_id AND ${personState}
      WHERE EXISTS (SELECT 1 FROM unnest(m.addresses) a WHERE a=o.email OR a LIKE '%<'||o.email||'>')
    ),`
        : Prisma.empty
    } eligible AS (
      SELECT mail.* FROM annotated mail ${input.unreadOnly || input.state === "needs_reply" ? inboxCursor(actor) : Prisma.empty}
      WHERE true ${filter}
      ${thread ? Prisma.sql`AND role_id=${thread.roleId}` : Prisma.empty}
      ${thread?.emailId ? Prisma.sql`AND mail.provider_message_id=${thread.emailId}` : Prisma.empty}
      ${personState ? Prisma.sql`AND view_key IN (SELECT view_key FROM flagged)` : Prisma.empty}
      ${input.state === "needs_reply" ? Prisma.sql`AND ${needsReply}` : input.state === "awaiting" ? Prisma.sql`AND NOT unknown AND (latest_incoming_at IS NULL OR latest_incoming_at<latest_at)` : Prisma.empty}
      ${input.unreadOnly ? Prisma.sql`AND mail.thread_key IS NOT NULL AND NOT unknown AND latest_incoming_at IS NOT NULL AND (COALESCE(c.unread,false) OR latest_incoming_at>COALESCE(c.last_read_at,${baseline.initializedAt}))` : Prisma.empty}
    ), selected AS (
      ${thread ? Prisma.sql`SELECT * FROM eligible` : Prisma.sql`SELECT DISTINCT ON(role_id,view_key) * FROM eligible WHERE matches ORDER BY role_id,view_key,(direction='received') DESC NULLS LAST,message_at DESC NULLS LAST,id DESC`}
    ), page AS MATERIALIZED (
      SELECT *, count(*) OVER() AS total FROM selected WHERE true ${cursor ? Prisma.sql`AND (COALESCE(message_at,'-infinity'::timestamp),id)<(COALESCE(${date(cursor.at)},'-infinity'::timestamp),${cursor.id})` : Prisma.empty}
      ORDER BY message_at DESC NULLS LAST,id DESC LIMIT ${input.limit + 1} OFFSET ${input.offset ?? 0}
    ), ${pageFiles(actor)} SELECT page.*, original.email,original.person,original.addresses,
      ${displayEmail} AS display_email
    FROM page JOIN recruiting_inbox_messages original ON original.id=page.id
    LEFT JOIN page_files files ON files.role_id=page.role_id AND files.dedupe_key=page.dedupe_key
    ORDER BY page.message_at DESC NULLS LAST,page.id DESC`);
    // A person whose first email has not gone out has no thread yet; Scheduled lists them too.
    const queued =
      input.state === "scheduled" && !thread && !cursor && !input.offset
        ? await tx.$queryRaw<{ role_id: string; email: string; next_at: Date | null }[]>(Prisma.sql`
          SELECT DISTINCT ON (o."roleId",o.email) o."roleId" AS role_id,o.email,o."nextAt" AS next_at
          FROM recruiting_outreach_people o
          WHERE o."userId"=${actor.userId} AND o."spaceId"=${actor.spaceId} AND o.status='waiting'
            AND o."roleId" IN (${roles.length ? Prisma.join(roles.map((role) => role.id)) : Prisma.sql`NULL`})
            ${input.roleId ? Prisma.sql`AND o."roleId"=${input.roleId}` : Prisma.empty}
            ${searchPattern ? Prisma.sql`AND o.email ILIKE ${searchPattern}` : Prisma.empty}
            AND NOT EXISTS (SELECT 1 FROM recruiting_inbox_messages m WHERE m.user_id=${actor.userId}
              AND m.space_id=${actor.spaceId} AND m.role_id=o."roleId" AND o.email=ANY(m.addresses))
          ORDER BY o."roleId",o.email,o."observedAt" DESC
          LIMIT 50`)
        : null;
    const summary = await inboxSummary(tx, actor, baseline.initializedAt);
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const emails = page.map((row) => emailSchema.parse(row.display_email ?? row.email));
    const crmPeople = page.flatMap((row, index) => {
      const identity = row.conversation_id ? null : crmIdentityOf(emails[index]!, row.person);
      return identity ? [{ sourceId: emails[index]!.sourceId, identity }] : [];
    });
    const crmContacts = await savedCrmContacts(tx, actor, crmPeople);
    // Mail the product observed carries only addresses: name it by the role's person at that
    // address, the same match Contacts and the role's mail counts use.
    const addressed = await rolePeopleByAddress(
      tx,
      actor,
      page.flatMap((row, index) =>
        row.conversation_id || emails[index]!.candidateKey || crmIdentityOf(emails[index]!, row.person)
          ? []
          : [{ roleId: row.role_id, addresses: row.addresses ?? [] }],
      ),
    );
    // A person is saved for a role; mail sent outside one names only its address.
    const named = page.map((row, index) => {
      if (row.conversation_id) return null;
      const email = emails[index]!;
      const candidateKey =
        email.candidateKey ??
        (row.addresses ?? []).map((address) => addressed.get(`${row.role_id}\u0000${address}`)).find(Boolean);
      return candidateKey ? { ...email, candidateKey } : email;
    });
    const sourced = await savedSourcedPeople(
      tx,
      actor,
      page.flatMap((row, index) => {
        const email = named[index];
        if (!email || crmIdentityOf(email, row.person)) return [];
        const candidateKey = email.candidateKey ?? (row.person ? RecruitingRoleCandidateSchema.safeParse(row.person).data?.sourced?.candidateKey : undefined);
        return candidateKey ? [{ roleId: row.role_id, candidateKey }] : [];
      }),
    );
    const people: (RecruitingRoleCandidate | null)[] = [];
    for (const [index, row] of page.entries()) {
      const email = named[index];
      people.push(email ? await savedPerson(tx, actor, row.role_id, email, row.person, undefined, crmContacts, sourced) : null);
    }
    await authorize?.();
    return {
      roles: roles.map((role) => ({
        id: role.id,
        title: role.title,
        threadId: role.sourceThreadId,
        groupId: role.sourceThread.groupId,
      })),
      conversations: conversations.map((conversation) => ({
        id: conversation.id,
        title: conversation.group?.name ?? conversation.bot?.name ?? "",
        threadId: conversation.id,
        groupId: conversation.groupId,
        ...(conversation.botId ? { botId: conversation.botId } : {}),
      })),
      items: page.map((row, index) => {
        const email = emails[index]!;
        const preview =
          thread || !isHtmlEmailBody(email.body) ? email.body : htmlToPlainText(email.body);
        return {
          key: row.view_key,
          roleId: row.role_id,
          latestIncomingAt: row.latest_incoming_at?.toISOString() ?? null,
          email: thread
            ? email
            : {
                ...email,
                // A list row shows the start of what the email says, never its HTML source.
                body: preview.slice(0, 300),
                snippet: email.snippet || preview.length > 300,
              },
          person: people[index] ?? null,
        };
      }),
      ...(queued
        ? {
            queued: queued.map((row) => ({
              roleId: row.role_id,
              email: row.email,
              nextAt: row.next_at?.toISOString() ?? null,
            })),
          }
        : {}),
      nextCursor:
        rows.length > input.limit && last
          ? mailCursor(last.message_at, last.id)
          : null,
      // count(*) OVER() is taken before LIMIT/OFFSET; a page past the end has no row to carry it.
      total: cursor ? null : rows[0] ? Number(rows[0].total) : input.offset ? null : 0,
      ...summary,
    };
  });
}

async function inboxSummary(tx: Tx, actor: Actor, baseline: Date) {
  const progress = await tx.recruitingInboxIndexProgress.findUnique({
    where: { userId_spaceId: owned(actor) },
  });
  const eligible =
    !progress?.importsComplete || !progress?.crmComplete
      ? await tx.$queryRaw<
          { present: boolean }[]
        >`SELECT EXISTS(SELECT 1 FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId" WHERE r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId} AND r."archivedAt" IS NULL AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId} AND t."activeRecruitingRoleId"=r.id AND NOT EXISTS(SELECT 1 FROM chat_groups g WHERE g.id=t."groupId" AND g."archivedAt" IS NOT NULL)) AND (EXISTS(SELECT 1 FROM external_effects e JOIN runs run ON run.id=e."runId" WHERE e."spaceId"=${actor.spaceId} AND e.kind='recruiting_history_import' AND e.status='completed' AND run."userId"=${actor.userId}) OR EXISTS(SELECT 1 FROM recruiting_crm_messages m WHERE m."userId"=${actor.userId} AND m."spaceId"=${actor.spaceId})) AS present`
      : [{ present: true }];
  // Nothing to backfill (no active role, imported history or CRM mail) is a complete index.
  const empty = !eligible[0]?.present;
  const counts = await tx.$queryRaw<
    { unread: bigint; unknown: bigint }[]
  >(Prisma.sql`${corpus(actor)}, inbox_threads AS (
      SELECT COALESCE(thread_key,'message:'||id) AS key,thread_key,max(message_at) FILTER (WHERE direction='received') AS incoming,
        bool_or(direction='received' AND message_at IS NULL) OR bool_or(direction IS NULL) AS unknown
      FROM mail GROUP BY COALESCE(thread_key,'message:'||id),thread_key
      HAVING bool_or(direction='received' OR direction IS NULL)
    ) SELECT count(*) FILTER (WHERE t.thread_key IS NOT NULL AND NOT t.unknown AND t.incoming IS NOT NULL AND t.incoming<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND (COALESCE(c.unread,false) OR t.incoming>COALESCE(c.last_read_at,${baseline}))) AS unread,
      count(*) FILTER (WHERE t.thread_key IS NULL OR t.unknown OR t.incoming IS NULL OR t.incoming>(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS unknown
      FROM inbox_threads t LEFT JOIN recruiting_inbox_cursors c ON c.user_id=${actor.userId} AND c.space_id=${actor.spaceId} AND c.thread_key=t.thread_key`);

  return {
    unread: {
      count: Number(counts[0]?.unread ?? 0),
      unknownThreads: Number(counts[0]?.unknown ?? 0),
      scope: "indexed_stored_mail" as const,
    },
    coverage: {
      importsComplete: empty || (progress?.importsComplete ?? false),
      crmComplete: empty || (progress?.crmComplete ?? false),
      native: "observed" as const,
      providerComplete: false as const,
      checkedAt: progress?.checkedAt.toISOString() ?? new Date().toISOString(),
    },
  };
}

/** Navigation reads only the canonical counts and concrete last-indexed coverage. */
export async function readGlobalRecruitingInboxSummary(
  prisma: PrismaClient,
  actor: Actor,
  authorize?: () => Promise<void>,
) {
  await authorize?.();
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const baseline = await tx.recruitingInboxInitialization.findUnique({
      where: { userId_spaceId: owned(actor) },
    });
    return inboxSummary(tx, actor, baseline?.initializedAt ?? new Date());
  });
  await authorize?.();
  return summary;
}

/**
 * Role email threads whose newest message is the person's, received since the inbox started and
 * after any "no reply needed" the recruiter gave; longest waiting first. Reading a thread does
 * not handle it. The same thread rule as the list's needs_reply filter.
 */
export async function readRepliesToHandle(
  prisma: PrismaClient,
  actor: Actor,
  roleId?: string,
  replyCursor?: string,
) {
  const cursor = replyCursor ? cursorSchema.parse(replyCursor) : null;
  if (cursor && !cursor.at) throw new Error("Invalid reply cursor");
  const limit = 50;
  const rows = await prisma.$queryRaw<
    {
      id: string;
      role_id: string;
      view_key: string;
      provider_message_id: string | null;
      sender: string | null;
      subject: string | null;
      latest_incoming_at: Date;
    }[]
  >(Prisma.sql`${corpus(actor)}, annotated AS (
      SELECT id,role_id,conversation_id,view_key,direction,message_at,provider_message_id,
        bool_or(direction IS NULL OR (direction='received' AND (message_at IS NULL OR message_at>(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))) OVER(PARTITION BY view_key) AS unknown,
        max(message_at) FILTER(WHERE direction='received') OVER(PARTITION BY view_key) AS latest_incoming_at,
        max(message_at) OVER(PARTITION BY view_key) AS latest_at
      FROM mail
    ), waiting AS (
      SELECT DISTINCT ON (role_id,view_key) mail.* FROM annotated mail ${inboxCursor(actor)}
      WHERE conversation_id IS NULL AND direction='received' AND message_at=latest_incoming_at
        ${roleId ? Prisma.sql`AND mail.role_id=${roleId}` : Prisma.empty}
        AND ${needsReply}
        AND latest_incoming_at>COALESCE((SELECT initialized_at FROM recruiting_inbox_initializations
          WHERE user_id=${actor.userId} AND space_id=${actor.spaceId}),CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ORDER BY role_id,view_key,id DESC
    )
    SELECT w.id,w.role_id,w.view_key,w.provider_message_id,original.email->>'sender' AS sender,
      original.email->>'subject' AS subject,w.latest_incoming_at
    FROM waiting w JOIN recruiting_inbox_messages original ON original.id=w.id
    ${cursor ? Prisma.sql`WHERE (w.latest_incoming_at,w.id)>(${date(cursor.at)},${cursor.id})` : Prisma.empty}
    ORDER BY w.latest_incoming_at,w.id LIMIT ${limit + 1}`);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last ? mailCursor(last.latest_incoming_at, last.id) : null,
  };
}

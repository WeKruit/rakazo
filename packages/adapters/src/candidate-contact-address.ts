import type { Actor } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import {
  IsolationError,
  Prisma,
  type PrismaClient,
  readRoleDecisionPeople,
  humanMessageInclude,
  isNativeHumanMessage,
} from "@rakazo/db";

type Owner = Pick<Actor, "spaceId" | "userId">;
export type ReviewedCandidateAddress = {
  roleId: string;
  candidateKey: string;
  name: string;
  sourceId: string;
};

/** The name shown alongside a non-public address comes from the selected role's actual person. */
export async function candidateAddressForCard(
  db: PrismaClient,
  owner: Owner,
  threadId: string,
  sourceId: string,
  requestedKey: string,
): Promise<ReviewedCandidateAddress> {
  const thread = await db.thread.findFirst({
    where: {
      ...owner,
      id: threadId,
      activeRecruitingRole: { ...owner, sourceThreadId: threadId, archivedAt: null },
    },
    select: { activeRecruitingRoleId: true },
  });
  const roleId = thread?.activeRecruitingRoleId;
  if (!roleId)
    throw new IsolationError("Select a candidate in the current role before assigning an address.");
  const [person] = await readRoleDecisionPeople(
    db,
    { ...owner, email: "", isDeploymentOwner: false },
    roleId,
    [requestedKey.replace(/^sourced:/, "")],
  );
  if (!person) throw new IsolationError("The selected person is not in this role.");
  const occurrence = await db.recruitingCandidateOccurrence.findFirst({
    where: { roleId, candidateKey: person.candidateKey, name: { not: null } },
    orderBy: [{ page: { observedAt: "desc" } }, { pageId: "desc" }, { rowIndex: "asc" }],
    select: { name: true },
  });
  const name = occurrence?.name?.trim() || person.displayName?.trim();
  if (!name)
    throw new IsolationError(
      "Open the candidate's saved role profile before assigning an address.",
    );
  return { roleId, candidateKey: person.candidateKey, name, sourceId };
}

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
function deliveredMail(owner: Owner, addresses?: readonly string[]) {
  return Prisma.sql`SELECT r.id AS "roleId",r."sourceThreadId",m.source_id AS "sourceId",m.email->>'providerThreadId' AS "threadId",
        m.email->>'providerMessageId' AS "sentId",m.email->>'eaccount' AS mailbox,delivery->>'to' AS address,
        e.request->'candidateBindings'->(delivery->>'to') AS selected
      FROM recruiting_roles r JOIN runs op ON op."threadId"=r."sourceThreadId" AND op."userId"=r."userId" AND op."spaceId"=r."spaceId"
      JOIN external_effects e ON e."runId"=op.id AND e."spaceId"=op."spaceId"
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.result->'emails')='array' THEN e.result->'emails' ELSE '[]'::jsonb END) delivery
      JOIN recruiting_inbox_messages m ON m.user_id=r."userId" AND m.space_id=r."spaceId" AND m.role_id=r.id
        AND m.source_kind='observed' AND m.direction='sent'
        AND m.email->>'providerMessageId'=delivery#>>'{result,structuredContent,messageId}'
        AND m.email->>'providerThreadId'=delivery#>>'{result,structuredContent,threadId}'
        AND m.email->>'eaccount'=delivery#>>'{result,structuredContent,from}'
        AND m.email->'recipients'=jsonb_build_array(delivery->>'to')
      JOIN mcp_servers s ON s.id=m.source_id AND s."userId"=m.user_id AND s."spaceId"=m.space_id AND s.endpoint=${GMAIL_MCP_ENDPOINT}
      WHERE r."userId"=${owner.userId} AND r."spaceId"=${owner.spaceId} AND r."archivedAt" IS NULL
        AND e.kind='mcp__'||s.slug||'__send_message' AND e.request ? 'emails' AND e.result ? 'emails'
        ${addresses ? Prisma.sql`AND delivery->>'to'=ANY(${[...addresses]}::text[])` : Prisma.empty} AND e.status IN ('completed','uncertain')
        AND delivery->>'status'='sent' AND delivery#>'{result,structuredContent,sent}'='true'::jsonb
        AND delivery#>>'{result,structuredContent,to}'=delivery->>'to' AND e.request->>'mailbox'=m.email->>'eaccount'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.request->'emails')='array' THEN e.request->'emails' ELSE '[]'::jsonb END) item WHERE item->'to'=jsonb_build_array(delivery->>'to'))`;
}

function addressBindings(owner: Owner, addresses?: readonly string[]) {
  return Prisma.sql`WITH delivered AS MATERIALIZED (${deliveredMail(owner, addresses)})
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
) {
  if (!addresses.length) return [];
  const found = await db.$queryRaw<Binding[]>`${addressBindings(owner, addresses)}`;
  return addresses.flatMap((address) => {
    const claims = found.filter((b) => b.address === address);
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

/** Associate a previously delivered invitation after the recruiter explicitly identifies the
 * address. The original recruiter message and the provider's delivered recipient remain auditable. */
export async function confirmCandidateAddress(
  db: PrismaClient,
  actor: Actor,
  context: { threadId: string; runId: string; roleId: string },
  input: {
    candidateKey: string;
    address: string;
    sourceId: string;
    sentMessageId: string;
    authorizationQuote: string;
  },
) {
  const address = input.address.trim().toLowerCase();
  const selected = await candidateAddressForCard(
    db,
    { userId: actor.userId, spaceId: actor.spaceId },
    context.threadId,
    input.sourceId,
    input.candidateKey,
  );
  if (selected.roleId !== context.roleId) throw new IsolationError();
  const quote = input.authorizationQuote.trim();
  const quotedAddresses = new Set(
    (quote.match(/[\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+\.[\w-]+/gu) ?? []).map((s) => s.toLowerCase()),
  );
  if (!quote.includes(selected.name) || quotedAddresses.size !== 1 || !quotedAddresses.has(address))
    throw new IsolationError(
      "Cite the recruiter's own statement that names the candidate and designates this specific address.",
    );
  const sources = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT m.id FROM messages m CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
    WHERE m."threadId"=${context.threadId} AND m.role='user' AND b->>'kind'='text'
      AND strpos(b->>'text',${quote})>0
  `;
  const messages = await db.message.findMany({
    where: { id: { in: sources.map((s) => s.id) }, threadId: context.threadId },
    include: humanMessageInclude,
    orderBy: { seq: "desc" },
  });
  const human = messages.find(isNativeHumanMessage);
  if (!human)
    throw new IsolationError("The quoted designation does not come from this role's recruiter.");
  // A cited passage naming two role candidates cannot settle which person owns the address.
  const named = await db.recruitingCandidateOccurrence.findMany({
    where: { roleId: context.roleId, name: { not: null } },
    select: { candidateKey: true, name: true },
    distinct: ["candidateKey", "name"],
  });
  if (
    named.some((p) => p.candidateKey !== selected.candidateKey && p.name && quote.includes(p.name))
  )
    throw new IsolationError("The designation includes more than one role candidate.");
  const [delivery] = await db.$queryRaw<{ mailbox: string; threadId: string }[]>(Prisma.sql`
    SELECT DISTINCT mailbox,"threadId" FROM (${deliveredMail(actor, [address])}) sent
    WHERE "roleId"=${context.roleId} AND "sourceId"=${input.sourceId} AND "sentId"=${input.sentMessageId}`);
  if (!delivery)
    throw new IsolationError(
      "The recruiter's approved Gmail send has no matching delivery to this address in the role.",
    );
  const result = {
    ...selected,
    address,
    ...delivery,
    sentId: input.sentMessageId,
    sourceMessageId: human.id,
  };
  const key = JSON.stringify([
    "recruiting_contact_address",
    context.roleId,
    input.sourceId,
    input.sentMessageId,
    selected.candidateKey,
  ]);
  const receipt = await db.externalEffect.upsert({
    where: { idempotencyKey: key },
    create: {
      spaceId: actor.spaceId,
      runId: context.runId,
      kind: "recruiting_contact_address",
      status: "completed",
      idempotencyKey: key,
      request: input,
      result,
    },
    update: {},
  });
  const saved = receipt.result;
  if (
    !saved ||
    typeof saved !== "object" ||
    Array.isArray(saved) ||
    typeof saved.sourceMessageId !== "string"
  )
    throw new IsolationError();
  return { ...result, sourceMessageId: saved.sourceMessageId, receiptId: receipt.id };
}

/** Reads only this role candidate’s confirmed addresses. A shared address identifies a specific
 * correspondence thread, without asserting that every message from it belongs to this person. */
export async function listCandidateContactAddresses(
  db: PrismaClient,
  actor: Actor,
  roleId: string,
  key: string,
) {
  const [person] = await readRoleDecisionPeople(db, actor, roleId, [key.replace(/^sourced:/, "")]);
  if (!person) throw new IsolationError("Select a candidate in the current role.");
  return { addresses: await roleContactAddressRows(db, actor, roleId, [person.candidateKey]) };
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

import type { Actor } from "@rakazo/contracts";
import {
  IsolationError,
  Prisma,
  reviewedGmailDeliveriesSql,
  roleContactAddressRows,
  type PrismaClient,
  readRoleDecisionPeople,
  humanMessageInclude,
  isNativeHumanMessage,
} from "@rakazo/db";

export { reviewedCandidateAddresses, roleContactAddressRows } from "@rakazo/db";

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
    SELECT DISTINCT mailbox,"threadId" FROM (${reviewedGmailDeliveriesSql(actor, [address])}) sent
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

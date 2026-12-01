import type { Actor, RecruitingCrmCandidateSync, RecruitingCrmTarget } from "@rakazo/contracts";
import { RecruitingConflictError } from "./recruiting-errors.js";
import { matchRoleCandidateIdentities } from "@rakazo/core";
import { Prisma, type PrismaClient } from "./client.js";
import {
  attachedCrmTarget,
  candidateIndexQuery,
  crmBindingReceipt,
  crmSourceSync,
  requireRecruitingRoleForRead,
} from "./recruiting.js";

type Tx = Prisma.TransactionClient;

export function candidateMatchesText(query: string) {
  return Prisma.sql`strpos(lower(regexp_replace(concat_ws(' ', b."name", b."title", b."company", b."location", b."linkedinUrl", b."candidateKey"), '[[:space:]]+', ' ', 'g')), lower(regexp_replace(${query}, '[[:space:]]+', ' ', 'g'))) > 0`;
}

/** Read the latest import state and every verified identity from this role's current binding. */
export async function candidateCrmIdentities(
  tx: Tx,
  actor: Actor,
  roleId: string,
  binding: Awaited<ReturnType<typeof crmBindingReceipt>> | null,
  candidateKeys?: readonly string[],
  pages: ReadonlyMap<
    string,
    Prisma.RecruitingCandidatePageGetPayload<Record<string, never>>
  > = new Map(),
) {
  const syncs = new Map<string, RecruitingCrmCandidateSync>();
  const identityIds = new Map<string, Set<string>>();
  if (!binding || candidateKeys?.length === 0) return { syncs, identityIds };
  const imports = await tx.recruitingCrmImport.findMany({
    where: {
      bindingEffectId: binding.bindingEffectId,
      occurrence: {
        roleId,
        ...(candidateKeys ? { candidateKey: { in: [...candidateKeys] } } : {}),
      },
    },
    include: { effect: true, occurrence: { include: { page: true } } },
    orderBy: [{ effect: { createdAt: "desc" } }, { effectId: "desc" }],
  });
  const projected = await crmSourceSync(tx, actor, imports, {
    pages,
    sources: imports.map((link) => link.occurrence),
    binding,
  });
  for (const link of imports) {
    const key = link.occurrence.candidateKey;
    const sync = projected.get(link.effectId)!;
    if (!syncs.has(key)) syncs.set(key, sync);
    if (sync.receipt) {
      const ids = identityIds.get(key) ?? new Set<string>();
      ids.add(sync.receipt.candidate_id);
      identityIds.set(key, ids);
    }
  }
  return { syncs, identityIds };
}

/** Active product and stored CRM roles connected by the owner’s native binding receipt. */
export async function storedRecruitingRoleBindings(tx: Tx, actor: Actor) {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const roles = await tx.recruitingRole.findMany({
    where: {
      ...owner,
      archivedAt: null,
      sourceThread: {
        ...owner,
        OR: [{ groupId: null }, { group: { ...owner, archivedAt: null } }],
      },
      crmBindingEffectId: { not: null },
    },
    select: { id: true, crmBindingEffectId: true },
  });
  const bindings: {
    storedRoleId: string;
    binding: Awaited<ReturnType<typeof crmBindingReceipt>>;
  }[] = [];
  for (const role of roles) {
    if (!role.crmBindingEffectId) continue;
    const binding = await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId);
    const { mcpServerId, organizationId, crmRoleId, serverRevision } = binding.target;
    const storedRole = await tx.recruitingCrmRole.findFirst({
      where: {
        ...owner,
        mcpServerId,
        organizationId,
        crmRoleId,
        archivedAt: null,
        mcpServer: { ...owner, enabled: true, revision: serverRevision },
      },
      select: { id: true },
    });
    if (storedRole) bindings.push({ binding, storedRoleId: storedRole.id });
  }
  return bindings;
}

/** Link stored contacts through verified imports and observed membership of the same CRM role. */
export async function recruitingContactReceiptKeys(
  tx: Tx,
  actor: Actor,
  bindings: Awaited<ReturnType<typeof storedRecruitingRoleBindings>>,
) {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const keys = new Map<string, string | null>();
  const claimedPersonKeys = new Set<string>();
  for (const { binding, storedRoleId } of bindings) {
    const { mcpServerId, organizationId } = binding.target;
    const scope = { ...owner, mcpServerId, organizationId, archivedAt: null };
    const { identityIds } = await candidateCrmIdentities(tx, actor, binding.roleId, binding);
    for (const key of identityIds.keys()) claimedPersonKeys.add(key);
    const sources = [...identityIds].map(([key, ids]) => ({ key, crmCandidateIds: [...ids] }));
    const claimed = [...new Set(sources.flatMap((row) => row.crmCandidateIds))];
    if (!claimed.length) continue;
    const links = await tx.recruitingCrmRoleContact.findMany({
      where: {
        archivedAt: null,
        roleId: storedRoleId,
        role: scope,
        contact: {
          ...scope,
          crmCandidateId: { in: claimed },
        },
      },
      select: { contact: { select: { id: true, crmCandidateId: true } } },
    });
    if (!links.length) continue;
    const contacts = links.map(({ contact }) => ({
      key: contact.id,
      crmCandidateId: contact.crmCandidateId,
    }));
    const matches = matchRoleCandidateIdentities(sources, contacts, { complete: false });
    for (const contact of contacts) {
      const person = matches.get(contact.key) ?? null;
      const previous = keys.get(contact.key);
      keys.set(contact.key, previous === undefined || previous === person ? person : null);
    }
  }
  return {
    receiptKeys: Object.fromEntries([...keys].map(([id, key]) => [id, key ?? `crm:${id}`])),
    claimedPersonKeys: [...claimedPersonKeys],
  };
}

/** Role-wide identity projection used to join the paged results to this authorized CRM role. */
export async function listRecruitingRoleCandidateIdentities(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  target: RecruitingCrmTarget,
  query?: string,
) {
  return prisma.$transaction(
    async (tx) => {
      const role = await requireRecruitingRoleForRead(tx, actor, roleId);
      const binding = role.crmBindingEffectId
        ? await crmBindingReceipt(tx, actor, roleId, role.crmBindingEffectId)
        : null;
      const current =
        (await attachedCrmTarget(tx, actor, role.id, role.sourceThreadId)) ?? binding?.target;
      const sameRole =
        current &&
        current.mcpServerId === target.mcpServerId &&
        current.serverRevision === target.serverRevision &&
        current.organizationId === target.organizationId &&
        current.crmRoleId === target.crmRoleId;
      if (!sameRole)
        throw new RecruitingConflictError("The role CRM binding changed during this read.");
      const { identityIds } = await candidateCrmIdentities(tx, actor, roleId, binding);
      const rows = await tx.$queryRaw<
        { key: string; linkedinUrl: string | null; matchesQuery: boolean }[]
      >(
        Prisma.sql`${candidateIndexQuery(roleId)} SELECT b."candidateKey" AS key, b."linkedinUrl",
        ${query ? candidateMatchesText(query) : Prisma.sql`true`} AS "matchesQuery" FROM base b`,
      );
      return rows.map((row) => ({
        ...row,
        crmCandidateIds: [...(identityIds.get(row.key) ?? [])],
      }));
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

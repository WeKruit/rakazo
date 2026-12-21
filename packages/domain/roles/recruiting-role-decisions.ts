import { type Actor, RecruitingCandidateConsiderationSchema } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { isNativeHumanMessage, type SourceMessage } from "@rakazo/db";
import {
  isRoleCrmDecisionKey,
  readRoleCrmDecisionPeople,
} from "../candidates/recruiting-candidate-identities.js";
import {
  readRoleMailContacts,
  readPriorMailDecisionKeys,
} from "../mail/recruiting-role-mail-contacts.js";
import { continueChangedRoleDiscovery } from "../search/recruiting-request-progress.js";
import { RecruitingConflictError } from "./recruiting-errors.js";
import { IsolationError } from "@rakazo/db";

type Tx = Prisma.TransactionClient;

function compareHumanMessages(
  left: Pick<SourceMessage, "threadId" | "seq" | "createdAt">,
  right: Pick<SourceMessage, "threadId" | "seq" | "createdAt">,
): number {
  return left.threadId === right.threadId
    ? left.seq - right.seq
    : left.createdAt.getTime() - right.createdAt.getTime();
}

export function candidateConsideration(actor: Pick<Actor, "userId" | "spaceId">, value: Prisma.JsonValue | null) {
  if (value === null) return null;
  const state = RecruitingCandidateConsiderationSchema.parse(value);
  if (state.source.actor.userId !== actor.userId || state.source.actor.spaceId !== actor.spaceId)
    throw new IsolationError();
  return state;
}

/** Resolve the selected person's current role membership before reading or changing local state. */
export async function readRoleDecisionPeople(
  tx: Tx,
  actor: Actor,
  roleId: string,
  inputKeys: readonly string[],
) {
  // Directory rows qualify source identities for display. Resolve decisions against the
  // role's stored identity, retaining the caller's key for correlating the result.
  const keys = inputKeys.map(key => key.replace(/^sourced:/, ""));
  const known = new Map<string, { candidateKey: string; displayName: string; email?: string | null }>();
  if (keys.some((key) => key.startsWith("email:") || key.startsWith("contact:"))) {
    for (const contact of await readRoleMailContacts(tx, actor, roleId)) {
      if (!contact.sources.length)
        known.set(contact.key, { candidateKey: contact.key, displayName: contact.email, email: contact.email });
      else if (contact.key.startsWith("contact:") && contact.sources.length === 1)
        known.set(contact.key, { candidateKey: contact.sources[0]!, displayName: contact.email, email: contact.email });
    }
  }
  for (const member of await readRoleCrmDecisionPeople(tx, actor, roleId, keys))
    known.set(member.requestedKey, member);
  const accepted = new Set(keys.filter(
    (key) =>
      known.has(key) ||
      (!key.startsWith("email:") &&
        !key.startsWith("crm:") &&
        !key.startsWith("crm-contact:") &&
        !isRoleCrmDecisionKey(key)),
  ));
  const targets = Array.from(accepted).map((key) => known.get(key)?.candidateKey ?? key);
  const decisionOwners = await readPriorMailDecisionKeys(
    tx,
    actor,
    roleId,
    targets.filter((key) => !key.startsWith("email:") && !isRoleCrmDecisionKey(key)),
  );
  const stored = await tx.recruitingCandidate.findMany({
    where: {
      roleId,
      role: { userId: actor.userId, spaceId: actor.spaceId },
      candidateKey: { in: targets.map((key) => decisionOwners.get(key) ?? key) },
    },
    select: {
      candidateKey: true,
      contactName: true,
      contactEmail: true,
      revision: true,
      consideration: true,
      verdict: true,
      removedAt: true,
      shortlisted: true,
      shortlistedAt: true,
    },
  });
  const byKey = new Map(stored.map((row) => [row.candidateKey, row]));
  return inputKeys.flatMap((inputKey) => {
    const requestedKey = inputKey.replace(/^sourced:/, "");
    if (!accepted.has(requestedKey)) return [];
    const member = known.get(requestedKey),
      candidateKey = member?.candidateKey ?? requestedKey;
    const stateKey = decisionOwners.get(candidateKey) ?? candidateKey;
    const row = byKey.get(stateKey);
    const displayName = member?.displayName ?? row?.contactName ?? row?.contactEmail ?? undefined;
    if (!row && !displayName) return [];
    return [
      {
        requestedKey: inputKey,
        candidateKey,
        stateKey,
        decisionEmails: [member?.email, row?.contactEmail].filter((email): email is string => !!email),
        revision: row?.revision ?? 0,
        consideration: row?.consideration ?? null,
        verdict: row?.verdict ?? null,
        removedAt: row?.removedAt ?? null,
        shortlisted: row?.shortlisted ?? false,
        shortlistedAt: row?.shortlistedAt ?? null,
        displayName,
        persisted: !!row,
      },
    ];
  });
}
export type DecisionPerson = Awaited<ReturnType<typeof readRoleDecisionPeople>>[number];

/** Only the actual state change creates a row for a verified directory member. */
export async function persistRoleDecisionPeople(
  tx: Tx,
  roleId: string,
  people: readonly DecisionPerson[],
) {
  const data = people
    .filter((p) => !p.persisted)
    .map(({ candidateKey }) => ({ roleId, candidateKey }));
  if (data.length) await tx.recruitingCandidate.createMany({ data, skipDuplicates: true });
}

export async function candidateDecisionTarget(
  tx: Tx,
  actor: Actor,
  roleId: string,
  keys: readonly string[],
  revisions: { candidateKey: string; expectedRevision: number }[],
  operation: "hold" | "pass" | "resume",
  human: SourceMessage,
  allowRecorded = false,
  removeFromRole = false,
) {
  if (!isNativeHumanMessage(human)) throw new IsolationError();
  const candidates = await readRoleDecisionPeople(tx, actor, roleId, keys);
  if (
    candidates.length !== keys.length ||
    new Set(candidates.map((person) => person.stateKey)).size !== keys.length
  )
    throw new IsolationError();
  let recorded = 0;
  for (const candidate of candidates) {
    const prior = candidateConsideration(actor, candidate.consideration);
    if (prior?.source.messageId === human.id) {
      if (!allowRecorded || prior.operation !== operation) throw new RecruitingConflictError();
      // A pass from this message may still need to remove the person from the role.
      if (operation !== "pass" || !removeFromRole || candidate.removedAt) {
        recorded++;
        continue;
      }
    } else if (prior && compareHumanMessages(human, {
      ...prior.source,
      createdAt: new Date(prior.source.createdAt),
    }) <= 0) {
      throw new RecruitingConflictError();
    }
    const expected = revisions.find((item) => item.candidateKey === candidate.requestedKey)!;
    if (candidate.revision !== expected.expectedRevision) throw new RecruitingConflictError();
  }
  if (recorded && recorded !== keys.length) throw new RecruitingConflictError();
  return { candidates, recorded: recorded > 0 };
}

export async function setCandidateDecisionInTransaction(
  tx: Tx,
  actor: Actor,
  roleId: string,
  keys: readonly string[],
  revisions: { candidateKey: string; expectedRevision: number }[],
  operation: "hold" | "pass" | "resume",
  human: SourceMessage,
  quote: string,
  allowRecorded = false,
  removeFromRole = false,
) {
  const { candidates, recorded } = await candidateDecisionTarget(
    tx,
    actor,
    roleId,
    keys,
    revisions,
    operation,
    human,
    allowRecorded,
    removeFromRole,
  );
  if (recorded) return "already_recorded" as const;
  const consideration = RecruitingCandidateConsiderationSchema.parse({
    operation,
    source: {
      messageId: human.id,
      threadId: human.threadId,
      seq: human.seq,
      createdAt: human.createdAt.toISOString(),
      quote,
      actor: { userId: actor.userId, spaceId: actor.spaceId },
    },
  });
  await persistRoleDecisionPeople(tx, roleId, candidates);
  for (const candidate of candidates) {
    const prior = candidate.removedAt && operation !== "resume"
      ? candidateConsideration(actor, candidate.consideration) : null;
    const removalMessageIds = new Set(prior?.removalMessageIds ?? (prior ? [prior.source.messageId] : []));
    if (operation === "pass" && removeFromRole) removalMessageIds.add(human.id);
    const changed = await tx.recruitingCandidate.updateMany({
      where: { roleId, candidateKey: candidate.stateKey, revision: candidate.revision },
      data: {
        revision: { increment: 1 },
        consideration: removalMessageIds.size ? { ...consideration, removalMessageIds: [...removalMessageIds] } : consideration,
        // Off the role on the recruiter's word; a resume puts them back (user 12-20).
        ...(operation === "pass" && removeFromRole ? { removedAt: new Date(), shortlisted: false, shortlistedAt: null } : {}),
        ...(operation === "resume" ? { removedAt: null } : {}),
      },
    });
    if (changed.count !== 1) throw new RecruitingConflictError();
  }
  if (operation === "pass")
    await continueChangedRoleDiscovery(tx, { ...actor, roleId }, `decision:${human.id}`);
  return "recorded" as const;
}

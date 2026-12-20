import type { Actor } from "@rakazo/contracts";
import { RecruitingCandidateConsiderationSchema } from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { listRoleCampaigns, roleCampaignLeadAddresses } from "@rakazo/db"
import { listRecruitingSchedulingPlans } from "@rakazo/domain/interviews"
import { readRoleDecisionPeople } from "@rakazo/domain/roles"
import { readRoleMailContacts } from "@rakazo/domain/mail"
import { recruitingRoleContactScope } from "@rakazo/domain/candidates";
import { roleCandidateMailHistory } from "../../candidate-mail-arrival.js";
import { readContactLookups } from "../search/research.js";
import { reviewedCandidateAddresses } from "./candidate-contact-address.js";

/**
 * A candidate's record in one role, by their email address: what the agent drafts a reply
 * against (the recruiter's hold or pass, the recruiter's verdict, the synced CRM stage, the mail
 * stored with this address and any interview planned). Facts from stored records only; no
 * connector call and no reading of anyone's words (P9). An unread source is said as unread.
 */
export type CandidateRecord = {
  email: string;
  /** The saved person in this role with this address; null when the role has none. */
  candidateKey: string | null;
  identityAmbiguous?: true;
  confirmedContactAddress?: true;
  /** The recruiter's latest hold, pass or resume for this person in this role. */
  decision: { operation: "hold" | "pass" | "resume"; at: string } | null;
  /** The recruiter's latest word on the person ("good_example" | "not_fit"). */
  verdict: string | null;
  /** The person's synced CRM contact, when one has this address. */
  crm: {
    candidateId: string;
    stage: string | null;
    contactStatus: string;
    outreachStatus: string;
    interest: string | null;
  } | null;
  /** The role's stored mail with this address. */
  mail: { source: "saved_role_inbox"; sent: number; received: number; lastAt: string | null };
  /** Interviews planned in this conversation with this address; "unread" when they could not be read. */
  interviews: Array<{ start: string; booking: string | null }> | "unread";
};

const same = (left: unknown, right: string) =>
  typeof left === "string" && left.trim().toLowerCase() === right;

export async function readCandidateRecords(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    roleId: string;
    threadId: string;
    emails: readonly string[];
    original?: { sourceId: string; providerThreadId?: string | null; eaccount?: string | null };
    excludeReviewedAddress?: boolean;
  },
): Promise<Map<string, CandidateRecord>> {
  const emails = [...new Set(input.emails.map((email) => email.trim().toLowerCase()))].filter(
    Boolean,
  );
  const records = new Map<string, CandidateRecord>();
  if (!emails.length) return records;
  const owner = { userId: actor.userId, spaceId: actor.spaceId },
    roleId = input.roleId;
  const whereEmail = emails.map((email) => ({
    email: { equals: email, mode: "insensitive" as const },
  }));
  const lookups = await readContactLookups(prisma, actor, { addresses: emails });
  const [contactsByAddress, occurrences, campaigns, namedContacts, reviewed] = await Promise.all([
    prisma.recruitingCandidate.findMany({
      where: {
        roleId,
        role: owner,
        OR: emails.map((email) => ({ contactEmail: { equals: email, mode: "insensitive" } })),
      },
      select: { candidateKey: true, contactEmail: true },
    }),
    prisma.recruitingCandidateOccurrence.findMany({
      where: { roleId, candidate: { role: owner }, OR: whereEmail },
      select: { candidateKey: true, email: true },
    }),
    listRoleCampaigns(prisma, { ...owner, roleId }),
    readRoleMailContacts(prisma, actor, roleId, lookups),
    input.excludeReviewedAddress
      ? []
      : reviewedCandidateAddresses(prisma, actor, roleId, emails, input.original),
  ]);
  const claims = new Map(emails.map((email) => [email, new Set<string>()]));
  const claim = (candidateKey: string, email: string | null) =>
    email && claims.get(email.trim().toLowerCase())?.add(candidateKey);
  for (const contact of contactsByAddress) claim(contact.candidateKey, contact.contactEmail);
  for (const binding of reviewed) claim(binding.candidateKey, binding.address);
  for (const occurrence of occurrences) claim(occurrence.candidateKey, occurrence.email);
  for (const [key, rows] of lookups.emails)
    for (const row of rows) if (row.status === "DELIVERABLE") claim(key, row.address);
  for (const [key, address] of roleCampaignLeadAddresses(campaigns, true)) {
    if (!key.startsWith("email:")) claim(key, address);
  }
  const namedByEmail = new Map(namedContacts.map((row) => [row.email, row]));
  for (const contact of namedContacts) {
    if (contact.sources.length === 1) claims.get(contact.email)?.delete(contact.key);
  }
  for (const named of namedContacts) for (const source of named.sources) claim(source, named.email);
  const keys = [
    ...new Set([
      ...[...claims.values()].flatMap((keys) => [...keys]),
      ...namedContacts
        .filter((contact) => !contact.sources.length && claims.has(contact.email))
        .map((contact) => contact.key),
    ]),
  ];
  const role = await recruitingRoleContactScope(prisma, actor, roleId, keys);
  const plans =
    role.sourceThreadId === input.threadId
      ? await listRecruitingSchedulingPlans(prisma, actor, { threadId: input.threadId }).then(
          (read) => read.plans,
          () => "unread" as const,
        )
      : ("unread" as const);
  const candidates = keys.length
    ? await prisma.recruitingCandidate.findMany({
        where: { roleId, role: owner, candidateKey: { in: keys } },
        select: { candidateKey: true, consideration: true, verdict: true },
      })
    : [];
  const byKey = new Map(candidates.map((person) => [person.candidateKey, person]));
  const joined = namedContacts.flatMap((contact) =>
    contact.sources.length === 1 && claims.has(contact.email) ? contact.sources : [],
  );
  if (joined.length) {
    for (const identity of await readRoleDecisionPeople(prisma, actor, roleId, [
      ...new Set(joined),
    ])) {
      const source = byKey.get(identity.requestedKey);
      if (source) {
        source.consideration = identity.consideration;
        source.verdict = identity.verdict;
      }
    }
  }
  const target = role.target;
  const reviewedCrm = reviewed.filter((b) => b.candidateKey.startsWith("crm-contact:"));
  const localContactIds = reviewedCrm.map((b) => b.candidateKey.slice("crm-contact:".length));
  const contacts = target
    ? await prisma.recruitingCrmContact.findMany({
        where: {
          ...owner,
          archivedAt: null,
          OR: [...whereEmail, ...(localContactIds.length ? [{ id: { in: localContactIds } }] : [])],
          mcpServerId: target.mcpServerId,
          organizationId: target.organizationId,
          roles: {
            some: {
              archivedAt: null,
              role: {
                ...owner,
                archivedAt: null,
                mcpServerId: target.mcpServerId,
                organizationId: target.organizationId,
                crmRoleId: target.crmRoleId,
                mcpServer: { enabled: true, revision: target.serverRevision },
              },
            },
          },
        },
        select: {
          id: true,
          email: true,
          crmCandidateId: true,
          linkedinUrl: true,
          stage: true,
          contactStatus: true,
          outreachStatus: true,
          interest: true,
        },
      })
    : [];
  const crmKeys = contacts.map((person) => `crm-contact:${person.id}`);
  if (crmKeys.length) {
    const decisions = await prisma.recruitingCandidate.findMany({
      where: { roleId, role: owner, candidateKey: { in: crmKeys } },
      select: { candidateKey: true, consideration: true, verdict: true },
    });
    for (const person of decisions) byKey.set(person.candidateKey, person);
  }
  for (const email of emails) {
    const matches = [...claims.get(email)!]
      .filter((key) => key !== namedByEmail.get(email)?.key)
      .flatMap((key) => byKey.get(key) ?? []);
    const crmMatches = contacts.filter(
      (row) =>
        same(row.email, email) ||
        reviewedCrm.some((b) => b.address === email && b.candidateKey === "crm-contact:" + row.id),
    );
    const source = matches[0],
      crm = crmMatches[0];
    const ids = source && role.identityIds.get(source.candidateKey);
    const sameIdentity =
      source &&
      crm &&
      (source.candidateKey === "crm-contact:" + crm.id ||
        (ids?.size
          ? ids.size === 1 && ids.has(crm.crmCandidateId)
          : source.candidateKey === recruitingLinkedinPersonKey(crm.linkedinUrl ?? "")));
    const ambiguous =
      reviewed.some((b) => b.address === email && b.ambiguous) ||
      matches.length > 1 ||
      crmMatches.length > 1 ||
      Boolean(source && crm && !sameIdentity);
    const named = namedByEmail.get(email);
    const crmDecision = crm && byKey.get(`crm-contact:${crm.id}`);
    const saved = ambiguous
      ? undefined
      : (crmDecision ??
        source ??
        (named && !named.sources.length ? byKey.get(named.key) : undefined));
    const contact = ambiguous ? undefined : crm;
    const consideration = RecruitingCandidateConsiderationSchema.safeParse(
      saved?.consideration,
    ).data;
    const verdict = saved?.verdict as { fit?: unknown } | null | undefined;
    const counts: CandidateRecord["mail"] = {
      source: "saved_role_inbox",
      sent: 0,
      received: 0,
      lastAt: null,
    };
    let cursor: string | undefined;
    do {
      const page = await roleCandidateMailHistory(prisma, actor, roleId, email, cursor);
      for (const message of page.messages) {
        if (message.direction === "sent" || message.direction === "received")
          counts[message.direction]++;
        if (
          message.date &&
          (!counts.lastAt || Date.parse(message.date) > Date.parse(counts.lastAt))
        )
          counts.lastAt = message.date;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    records.set(email, {
      email,
      candidateKey: ambiguous
        ? null
        : (saved?.candidateKey ?? namedByEmail.get(email)?.key ?? null),
      ...(ambiguous ? { identityAmbiguous: true } : {}),
      ...(!ambiguous &&
      reviewed.some((b) => b.address === email && b.candidateKey === saved?.candidateKey)
        ? { confirmedContactAddress: true as const }
        : {}),
      decision: consideration
        ? { operation: consideration.operation, at: consideration.source.createdAt }
        : null,
      verdict: typeof verdict?.fit === "string" ? verdict.fit : null,
      crm: contact
        ? {
            candidateId: contact.crmCandidateId,
            stage: contact.stage,
            contactStatus: contact.contactStatus,
            outreachStatus: contact.outreachStatus,
            interest: contact.interest,
          }
        : null,
      mail: counts,
      interviews:
        plans === "unread"
          ? "unread"
          : plans
              .filter((plan) => same(plan.candidate.email, email))
              .map((plan) => ({
                start: plan.calendar.start,
                booking: "bookingStatus" in plan ? String(plan.bookingStatus ?? "") || null : null,
              })),
    });
  }
  return records;
}

/** One line of facts for a reply's wake; empty when the role holds nothing about the address. */
export function candidateRecordLine(record: CandidateRecord | undefined): string {
  if (!record) return "";
  const facts = [
    record.identityAmbiguous
      ? "multiple saved people in this role share this address"
      : record.candidateKey || record.crm
        ? "saved in this role"
        : "not saved in this role",
    record.confirmedContactAddress
      ? `recruiter-confirmed contact address for ${record.candidateKey}`
      : "",
    record.decision
      ? `${record.decision.operation === "resume" ? "resumed" : `on ${record.decision.operation}`} since ${record.decision.at.slice(0, 10)}`
      : "",
    record.verdict ? `recruiter's verdict: ${record.verdict}` : "",
    record.crm
      ? `CRM: stage ${record.crm.stage ?? "none"}, ${record.crm.contactStatus}, outreach ${record.crm.outreachStatus}${record.crm.interest ? `, interest ${record.crm.interest}` : ""}`
      : "",
    `stored mail with this address: ${record.mail.sent} sent, ${record.mail.received} received`,
    record.interviews === "unread"
      ? "interviews: not read"
      : record.interviews.length
        ? `interviews: ${record.interviews.map((item) => `${item.start}${item.booking ? ` (${item.booking})` : ""}`).join(", ")}`
        : "no interview planned",
  ].filter(Boolean);
  return `  Record: ${facts.join("; ")}.`;
}

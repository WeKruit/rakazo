import type { Actor } from "@rakazo/contracts";
import { RecruitingCandidateConsiderationSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { listRecruitingSchedulingPlans } from "@rakazo/db";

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
  /** The recruiter's latest hold, pass or resume for this person in this role. */
  decision: { operation: "hold" | "pass" | "resume"; at: string } | null;
  /** The recruiter's latest word on the person ("good_example" | "not_fit"). */
  verdict: string | null;
  /** The person's synced CRM contact, when one has this address. */
  crm: {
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
  input: { roleId: string; threadId: string; emails: readonly string[] },
): Promise<Map<string, CandidateRecord>> {
  const emails = [...new Set(input.emails.map((email) => email.trim().toLowerCase()))].filter(
    Boolean,
  );
  const records = new Map<string, CandidateRecord>();
  if (!emails.length) return records;
  const [occurrences, contacts, mail, plans] = await Promise.all([
    prisma.recruitingCandidateOccurrence.findMany({
      where: {
        roleId: input.roleId,
        OR: emails.map((email) => ({ email: { equals: email, mode: "insensitive" as const } })),
      },
      select: {
        email: true,
        candidateKey: true,
        candidate: { select: { consideration: true, verdict: true } },
      },
    }),
    prisma.recruitingCrmContact.findMany({
      where: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        archivedAt: null,
        OR: emails.map((email) => ({ email: { equals: email, mode: "insensitive" as const } })),
      },
      orderBy: { syncedAt: "desc" },
      select: {
        email: true,
        stage: true,
        contactStatus: true,
        outreachStatus: true,
        interest: true,
      },
    }),
    prisma.$queryRaw<Array<{ address: string; direction: string | null; at: Date | null }>>`
      SELECT address, m.direction, m.message_at AS at
      FROM recruiting_inbox_messages m,
        LATERAL unnest(${emails}::text[]) AS address
      WHERE m.user_id = ${actor.userId} AND m.space_id = ${actor.spaceId} AND m.role_id = ${input.roleId}
        AND (position(address IN lower(coalesce(m.email->>'sender', ''))) > 0
          OR position(address IN lower(coalesce(m.email->>'recipients', ''))) > 0)`,
    listRecruitingSchedulingPlans(prisma, actor, { threadId: input.threadId }).then(
      (read) => read.plans,
      // Outside the role's own conversation, or on any failed read, interviews are unread.
      () => "unread" as const,
    ),
  ]);
  for (const email of emails) {
    const saved = occurrences.find((row) => same(row.email, email));
    const consideration = RecruitingCandidateConsiderationSchema.safeParse(
      saved?.candidate.consideration,
    ).data;
    const verdict = saved?.candidate.verdict as { fit?: unknown } | null | undefined;
    const contact = contacts.find((row) => same(row.email, email));
    const mine = mail.filter((row) => row.address === email);
    const last = mine
      .map((row) => row.at?.getTime() ?? 0)
      .reduce((latest, at) => Math.max(latest, at), 0);
    records.set(email, {
      email,
      candidateKey: saved?.candidateKey ?? null,
      decision: consideration
        ? { operation: consideration.operation, at: consideration.source.createdAt }
        : null,
      verdict: typeof verdict?.fit === "string" ? verdict.fit : null,
      crm: contact
        ? {
            stage: contact.stage,
            contactStatus: contact.contactStatus,
            outreachStatus: contact.outreachStatus,
            interest: contact.interest,
          }
        : null,
      mail: {
        source: "saved_role_inbox",
        sent: mine.filter((row) => row.direction === "sent").length,
        received: mine.filter((row) => row.direction === "received").length,
        lastAt: last ? new Date(last).toISOString() : null,
      },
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
    record.candidateKey ? "saved in this role" : "not saved in this role",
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

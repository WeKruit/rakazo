import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  getRecruitingWorkspace,
  readRecruitingClientCompany,
  recruitingRoleClientSection,
} from "@rakazo/db";
import { z } from "zod";
import { fold, quotedInConversation } from "./named-address.js";

/**
 * Every fact a candidate email states comes from a saved record, quoted as it is there: the role's
 * brief, the client company's context, or the recruiter's own words. The writer lists each fact
 * with its source and quote; the quote is looked up in that record before the emails are saved,
 * tested or sent, and the card shows each fact beside its source (user 12-18 "发之前跟我们对比",
 * 12-19: a candidate's first contact must not go out wrong). The model reads the words and passes
 * the structured field; code checks only that the quoted words are in the named record (P9).
 */
export const EmailFact = z.strictObject({
  claim: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe("One statement in the emails that could be true or false, in the emails' words."),
  source: z
    .enum(["role", "company", "recruiter"])
    .describe(
      "Where it comes from: the role's saved brief, the client company's saved context, or the recruiter's own words in this conversation.",
    ),
  quote: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("The words in that source that say it, copied exactly as they are there."),
});
export type EmailFact = z.output<typeof EmailFact>;
export const EmailFacts = z
  .array(EmailFact)
  .max(40)
  .describe(
    "Each statement of fact in these emails (role, pay, place, company, the person, anything that could be untrue) with its source; the greeting, the ask and the signature are not facts.",
  );

const SOURCE_NAMES = {
  role: "the role's brief",
  company: "the client company's context",
  recruiter: "the recruiter's messages",
} as const;

/** Every string value of a record, one per line, so a quote can match any field's text. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object") return Object.values(value).map(textOf).join("\n");
  return "";
}

/**
 * Why these facts cannot go in an email, or null when each quote is in the record it names. A
 * run with no linked role has no role or company record, so only the recruiter's words can back a
 * fact there.
 */
export async function factSourceRefusal(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId">,
  facts: readonly EmailFact[],
): Promise<string | null> {
  if (!facts.length) return null;
  const run = context.runId
    ? await prisma.run.findFirst({
        where: { id: context.runId, spaceId: context.spaceId, userId: context.userId },
        select: { threadId: true },
      })
    : null;
  const actor = { spaceId: context.spaceId, userId: context.userId } as Parameters<
    typeof getRecruitingWorkspace
  >[1];
  const records: Partial<Record<EmailFact["source"], string>> = {};
  const record = async (source: EmailFact["source"]) => {
    if (records[source] !== undefined || !run) return records[source] ?? "";
    if (source === "role") {
      const workspace = await getRecruitingWorkspace(prisma, actor, run).catch(() => null);
      records.role = workspace ? fold(textOf([workspace.role, workspace.revision])) : "";
    } else if (source === "company") {
      const workspace = await getRecruitingWorkspace(prisma, actor, run).catch(() => null);
      const section = workspace
        ? await recruitingRoleClientSection(prisma, actor, {
            threadId: run.threadId,
            roleId: workspace.role.id,
          }).catch(() => null)
        : null;
      const client = section
        ? await readRecruitingClientCompany(prisma, actor, section).catch(() => null)
        : null;
      records.company = client ? fold(textOf(client)) : "";
    }
    return records[source] ?? "";
  };
  const unsourced: EmailFact[] = [];
  for (const fact of facts) {
    const found =
      fact.source === "recruiter"
        ? Boolean(context.runId) && (await quotedInConversation(prisma, context.runId!, fact.quote))
        : (await record(fact.source)).includes(fold(fact.quote));
    if (!found) unsourced.push(fact);
  }
  if (!unsourced.length) return null;
  return `Nothing was saved or sent: ${unsourced
    .map(
      (fact) =>
        `"${fact.quote}" is not in ${SOURCE_NAMES[fact.source]} (given for "${fact.claim}")`,
    )
    .join("; ")}.`;
}

/**
 * Emails an agent writes are saved, tested or sent only with every fact sourced; emails the
 * recruiter wrote on the role's page are their own words.
 */
export async function requireFactSources(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "runId" | "spaceId" | "userId" | "recruiterWrittenEmails">,
  facts: readonly EmailFact[] | undefined,
) {
  if (context.recruiterWrittenEmails) return;
  if (!facts)
    throw new Error(
      "Nothing was saved or sent: facts, each statement of fact in these emails with its source and the exact words there, was not given.",
    );
  const refusal = await factSourceRefusal(prisma, context, facts);
  if (refusal) throw new Error(refusal);
}

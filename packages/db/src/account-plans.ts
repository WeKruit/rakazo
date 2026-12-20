import type { PrismaClient } from "./client.js";
import { RECRUITING_OPERATOR_EMAIL_DOMAIN } from "./recruiting-bootstrap.js";

/** Plan limits and use (docs/superpowers/plans/2026-12-07-account-plans.md). Null = no limit. */
export interface AccountPlanUse {
  planId: string;
  planName: string;
  /** `mailboxes` includes the mailboxes the account pays for on top of its plan. */
  limits: {
    mailboxes: number;
    contactedPeople: number | null;
    shortlist: number | null;
    /** New people looked up per calendar month (UTC). */
    emailLookups: number | null;
  };
  used: { mailboxes: number; contactedPeople: number; shortlist: number; emailLookups: number };
  purchasedMailboxes: number;
}

export type PlanLimit = "mailboxes" | "contactedPeople" | "shortlist" | "emailLookups";

/** A write past the account's plan limit; its message is the facts, safe to show. */
export class AccountPlanLimitError extends Error {
  constructor(
    readonly limit: PlanLimit,
    readonly allowed: number,
    readonly used: number,
    readonly planName: string,
  ) {
    super(
      `Not done: this account's ${planName} plan allows ${allowed} ${LIMIT_WORDS[limit]} and ${used} are used.`,
    );
    this.name = "AccountPlanLimitError";
  }
}

/** A paid pack is one new pre-warmed domain, which comes with exactly 5 mailboxes (quote 12-07). */
export const MAILBOXES_PER_PACK = 5;

const LIMIT_WORDS: Record<PlanLimit, string> = {
  mailboxes: "sending addresses",
  contactedPeople: "people contacted",
  shortlist: "shortlisted people",
  emailLookups: "new people's email lookups this month",
};

/**
 * The account's plan with what it has used, counted from the records the product keeps. Null for
 * the deployment owner and operator accounts, which plan limits do not apply to (the same rule as
 * the monthly spend cap); checked first so their use is never counted.
 */
export async function accountPlan(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
): Promise<AccountPlanUse | null> {
  const [exempt] = await prisma.$queryRaw<Array<{ exempt: boolean }>>`
    SELECT (a.operator OR COALESCE(s."ownerUserId" = ${userId}, false)) AS "exempt"
    FROM public.rakazo_account_operator(${userId}, ${RECRUITING_OPERATOR_EMAIL_DOMAIN}) a
    LEFT JOIN "deployment_settings" s ON s."id" = ${"default"}`;
  if (exempt?.exempt) return null;
  const [row] = await prisma.$queryRaw<
    Array<{
      planId: string;
      planName: string;
      mailboxLimit: number;
      contactedPeopleLimit: number | null;
      shortlistLimit: number | null;
      mailboxes: number;
      contactedPeople: number;
      shortlistedPeople: number;
      purchasedMailboxes: number;
      emailLookupLimit: number | null;
      emailLookups: number;
    }>
  >`SELECT * FROM public.rakazo_account_plan(${userId})`;
  // No row means the asking connection may not read this account, or its plan row is gone: never
  // treat that as "no limits".
  if (!row) throw new Error(`No plan readable for this account.`);
  return {
    planId: row.planId,
    planName: row.planName,
    limits: {
      mailboxes: row.mailboxLimit + row.purchasedMailboxes,
      contactedPeople: row.contactedPeopleLimit,
      shortlist: row.shortlistLimit,
      emailLookups: row.emailLookupLimit,
    },
    used: {
      mailboxes: row.mailboxes,
      contactedPeople: row.contactedPeople,
      shortlist: row.shortlistedPeople,
      emailLookups: row.emailLookups,
    },
    purchasedMailboxes: row.purchasedMailboxes,
  };
}

/** How many more of a limit the account may use; null when it has no limit. */
export function planRoom(plan: AccountPlanUse | null, limit: PlanLimit): number | null {
  const allowed = plan?.limits[limit];
  if (allowed === null || allowed === undefined) return null;
  return Math.max(0, allowed - plan!.used[limit]);
}

/** Refuses one more of a limit the account has used up. */
export function requirePlanRoom(plan: AccountPlanUse | null, limit: PlanLimit, wanted = 1) {
  const room = planRoom(plan, limit);
  if (room !== null && room < wanted)
    throw new AccountPlanLimitError(
      limit,
      plan!.limits[limit] as number,
      plan!.used[limit],
      plan!.planName,
    );
}

/**
 * The account takes the oldest pool mailbox, sending under the account's own name, while it holds
 * fewer than `limit` addresses (null: no limit); null when the pool is empty or the account is at
 * its limit. Parallel claims by one account never pass the limit, and concurrent accounts never
 * take the same mailbox.
 */
export async function claimPoolMailbox(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
  limit: number | null,
): Promise<{ email: string; poolLeft: number } | null> {
  const claim = async () =>
    (await prisma.$queryRaw<Array<{ email: string; poolLeft: number }>>`
      SELECT * FROM public.rakazo_claim_pool_mailbox(${userId}, ${limit}::int)`)[0];
  return (await claim()) ?? ((await returnIdlePoolMailbox(prisma)) ? ((await claim()) ?? null) : null);
}

/** With no free address, the one held longest by an account unused for 7 days goes back to the pool. */
async function returnIdlePoolMailbox(prisma: Pick<PrismaClient, "$queryRaw">): Promise<boolean> {
  const [row] = await prisma.$queryRaw<Array<{ returned: boolean }>>`
    SELECT public.rakazo_return_idle_pool_mailbox() AS "returned"`;
  return row?.returned ?? false;
}

/**
 * One more of the product's ready addresses for an approved send that needs more room today than
 * the account's addresses have left; not capped at the free plan's number of pool addresses.
 */
export async function claimPoolMailboxForSend(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
): Promise<{ email: string; poolLeft: number } | null> {
  const claim = async () =>
    (await prisma.$queryRaw<Array<{ email: string; poolLeft: number }>>`
      SELECT * FROM public.rakazo_claim_pool_mailbox_for_send(${userId})`)[0];
  return (await claim()) ?? ((await returnIdlePoolMailbox(prisma)) ? ((await claim()) ?? null) : null);
}

/** A claimed pool mailbox the mail service cannot use leaves the account and the pool. */
export async function releasePoolMailbox(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
  email: string,
): Promise<boolean> {
  const [row] = await prisma.$queryRaw<Array<{ released: boolean }>>`
    SELECT public.rakazo_release_pool_mailbox(${userId}, ${email}) AS "released"`;
  return row?.released ?? false;
}

/** The addresses among these that the account's own outreach already counts. */
export async function alreadyContacted(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
  emails: string[],
): Promise<Set<string>> {
  if (!emails.length) return new Set();
  const rows = await prisma.$queryRaw<Array<{ email: string }>>`
    SELECT email FROM public.rakazo_account_contacted(${userId}, ${emails}::text[])`;
  return new Set(rows.map((row) => row.email));
}

/** Mailboxes the pool still holds for new accounts. */
export function poolMailboxCount(prisma: Pick<PrismaClient, "sendingMailboxAssignment">) {
  return prisma.sendingMailboxAssignment.count({
    where: { userId: null, pooledAt: { not: null } },
  });
}

/** The owner's view: every plan, and how many mailboxes the pool still holds. */
export async function accountPlansOverview(
  prisma: Pick<PrismaClient, "accountPlan" | "sendingMailboxAssignment">,
) {
  const [plans, poolMailboxes] = await Promise.all([
    prisma.accountPlan.findMany({
      orderBy: { mailboxLimit: "asc" },
      select: {
        id: true,
        name: true,
        mailboxLimit: true,
        contactedPeopleLimit: true,
        shortlistLimit: true,
        emailLookupLimit: true,
      },
    }),
    poolMailboxCount(prisma),
  ]);
  return { plans, poolMailboxes };
}

/**
 * The items the account's remaining room takes, in order, and the ones past it. Items whose key is
 * already counted, or repeats a kept key, take no room.
 */
export function splitByPlanRoom<T>(
  plan: AccountPlanUse | null,
  limit: PlanLimit,
  items: T[],
  key?: (item: T) => string,
  counted: ReadonlySet<string> = new Set(),
) {
  const room = planRoom(plan, limit);
  if (room === null) return { kept: items, over: [] as T[] };
  const kept: T[] = [];
  const over: T[] = [];
  const taken = new Set<string>();
  let used = 0;
  for (const item of items) {
    const id = key?.(item);
    if (id !== undefined && (counted.has(id) || taken.has(id))) kept.push(item);
    else if (used >= room) over.push(item);
    else {
      used += 1;
      if (id !== undefined) taken.add(id);
      kept.push(item);
    }
  }
  return { kept, over };
}

/** The limit a refusal ran into, as facts for the caller's result. */
export function planLimitFacts(plan: AccountPlanUse, limit: PlanLimit) {
  return { plan: plan.planName, allowed: plan.limits[limit], used: plan.used[limit] };
}

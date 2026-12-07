import type { PrismaClient } from "./client.js";
import { RECRUITING_OPERATOR_EMAIL_DOMAIN } from "./recruiting-bootstrap.js";

/** Plan limits and use (docs/superpowers/plans/2026-12-07-account-plans.md). Null = no limit. */
export interface AccountPlanUse {
  planId: string;
  planName: string;
  limits: { mailboxes: number; contactedPeople: number | null; shortlist: number | null };
  used: { mailboxes: number; contactedPeople: number; shortlist: number };
}

export type PlanLimit = "mailboxes" | "contactedPeople" | "shortlist";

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

const LIMIT_WORDS: Record<PlanLimit, string> = {
  mailboxes: "sending addresses",
  contactedPeople: "people contacted",
  shortlist: "shortlisted people",
};

/**
 * The account's plan with what it has used, counted from the records the product keeps. Null for
 * the deployment owner and operator accounts, which plan limits do not apply to (the same rule as
 * the monthly spend cap).
 */
export async function accountPlan(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
): Promise<AccountPlanUse | null> {
  const [row] = await prisma.$queryRaw<
    Array<{
      exempt: boolean;
      planId: string;
      planName: string;
      mailboxLimit: number;
      contactedPeopleLimit: number | null;
      shortlistLimit: number | null;
      mailboxes: number;
      contactedPeople: number;
      shortlistedPeople: number;
    }>
  >`
    SELECT (a.operator OR COALESCE(s."ownerUserId" = ${userId}, false)) AS "exempt", p.*
    FROM public.rakazo_account_plan(${userId}) p
    CROSS JOIN public.rakazo_account_operator(${userId}, ${RECRUITING_OPERATOR_EMAIL_DOMAIN}) a
    LEFT JOIN "deployment_settings" s ON s."id" = ${"default"}`;
  if (!row || row.exempt) return null;
  return {
    planId: row.planId,
    planName: row.planName,
    limits: {
      mailboxes: row.mailboxLimit,
      contactedPeople: row.contactedPeopleLimit,
      shortlist: row.shortlistLimit,
    },
    used: {
      mailboxes: row.mailboxes,
      contactedPeople: row.contactedPeople,
      shortlist: row.shortlistedPeople,
    },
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
 * The account takes the oldest pool mailbox, sending under the account's own name; null when the
 * pool is empty. Concurrent claims never take the same mailbox (row lock, skip locked).
 */
export async function claimPoolMailbox(
  prisma: Pick<PrismaClient, "$queryRaw">,
  userId: string,
): Promise<string | null> {
  const [row] = await prisma.$queryRaw<Array<{ email: string | null }>>`
    SELECT public.rakazo_claim_pool_mailbox(${userId}) AS "email"`;
  return row?.email ?? null;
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
      },
    }),
    prisma.sendingMailboxAssignment.count({ where: { userId: null } }),
  ]);
  return { plans, poolMailboxes };
}

/** The items the account's remaining room takes, in order, and the ones past it. */
export function splitByPlanRoom<T>(plan: AccountPlanUse | null, limit: PlanLimit, items: T[]) {
  const room = planRoom(plan, limit);
  if (room === null || items.length <= room) return { kept: items, over: [] as T[] };
  return { kept: items.slice(0, room), over: items.slice(room) };
}

/** The limit a refusal ran into, as facts for the caller's result. */
export function planLimitFacts(plan: AccountPlanUse, limit: PlanLimit) {
  return { plan: plan.planName, allowed: plan.limits[limit], used: plan.used[limit] };
}

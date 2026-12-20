import type { PrismaClient } from "@rakazo/db";
import { accountPlan, splitByPlanRoom } from "@rakazo/domain/accounts";
import type { SavedContactLookups } from "../search/research.js";
import type { FindEmailsInput } from "./contact-lookup.js";
import { linkedinPersonKey } from "./profiles.js";

/**
 * Anyone can be looked up, shortlisted or not; an account looks up at most its plan's number of
 * new people a calendar month (decided 2026-12-18). People already looked up, and people without a
 * LinkedIn link, cost nothing and take no room. Every caller of find_emails (the role agent, the
 * person's Find email and the table's bulk Find email) passes through here. Returns the people to
 * look up, the names past the month's room, and the month's use when the plan has a limit.
 */
export async function withinMonthlyLookups(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: { userId: string },
  input: FindEmailsInput,
  saved: Pick<SavedContactLookups, "emails" | "searched">,
): Promise<{
  input: FindEmailsInput;
  overMonthlyLimit: string[];
  month: { used: number; limit: number } | null;
}> {
  const asked = input.people ?? [];
  if (!asked.length) return { input, overMonthlyLimit: [], month: null };
  const plan = await accountPlan(prisma, actor.userId);
  const limit = plan?.limits.emailLookups ?? null;
  if (limit === null) return { input, overMonthlyLimit: [], month: null };
  const keyOf = (person: (typeof asked)[number]) =>
    linkedinPersonKey(person.linkedin_url) ?? `no-profile:${person.linkedin_url}`;
  const free = new Set(
    asked
      .map(keyOf)
      .filter(
        (key) =>
          key.startsWith("no-profile:") ||
          (!input.recheck && (saved.emails.get(key)?.length || saved.searched.get(key)?.size)),
      ),
  );
  const { kept, over } = splitByPlanRoom(plan, "emailLookups", asked, keyOf, free);
  return {
    input: { ...input, people: kept },
    overMonthlyLimit: over.map((person) => person.name),
    month: { used: plan!.used.emailLookups, limit },
  };
}

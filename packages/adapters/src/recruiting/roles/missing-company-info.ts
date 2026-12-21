import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { raiseAdminFlag } from "../../admin-flags.js";

/**
 * The role agent's word that an email needs something about the client company that neither the
 * saved record nor a web search gave (user 12-18 "搜不到再提醒", 12-19). Raised to the team once
 * per role and set of missing items, through the one flag interface (admin-flags.ts), by the
 * worker (job admin_flag.missing_company_info; admin_flags is server-only). Returns
 * whether this attempt notified anyone; a failed flag never stops the save.
 */
export async function flagMissingCompanyInfo(
  deps: {
    prisma: Pick<PrismaClient, "adminFlag" | "user" | "$queryRaw">;
    email?: TransactionalEmailProvider;
  },
  input: {
    spaceId: string;
    userId: string;
    threadId: string;
    roleId: string;
    roleTitle?: string;
    company?: string | null;
    missing: readonly string[];
  },
): Promise<{ teamTold: boolean; notTold?: string }> {
  const missing = [...new Set(input.missing.map((item) => item.trim()).filter(Boolean))].sort();
  if (!missing.length) return { teamTold: false };
  const company = input.company ?? "no company named";
  const role = input.roleTitle ?? "a role";
  try {
    const { notified } = await raiseAdminFlag(deps, {
      kind: "missing_company_info",
      labels: missing,
      dedupeKey: `missing_company_info:${input.roleId}:${missing.join("|")}`,
      spaceId: input.spaceId,
      userId: input.userId,
      threadId: input.threadId,
      roleId: input.roleId,
      text: `${role} (${company}): the emails need ${missing.join("; ")}, and neither the company record nor a web search had it.`,
      subject: `Company info missing for ${role}`,
    });
    return { teamTold: notified.length > 0 };
  } catch (error) {
    return { teamTold: false, notTold: error instanceof Error ? error.message : String(error) };
  }
}

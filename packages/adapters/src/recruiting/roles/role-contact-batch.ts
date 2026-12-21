import type { PrismaClient } from "@rakazo/db";
import type { CandidateEmailLookupOutput, RecruitingCandidate } from "@rakazo/contracts";
import { readRecruitingCandidatePage, savedCandidateEmails } from "../candidates/candidate-page.js";
import { LOOKUP_BATCH } from "../candidates/contact-lookup.js";
import { linkedinPersonKey } from "../candidates/profiles.js";
import type { SavedContactLookups } from "../search/research.js";

export type RoleContactBatch = {
  people: { name: string; linkedin_url: string; company?: string }[];
  /** People among the first `target` still to look up after this batch. */
  remaining: number;
  /** People among the first `target` some source already looked up. */
  alreadyLookedUp: number;
  /** People among the first `target` with no LinkedIn link, who cannot be looked up. */
  withoutProfile: CandidateEmailLookupOutput["people"];
};

/**
 * The next people to look up among the first `target` people of the role's Results, in Results
 * order, skipping anyone a source already looked up. The server pages the list itself, so a long lookup
 * never depends on the agent carrying cursors or choosing the order.
 */
export async function nextRoleContactBatch(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  roleId: string,
  target: number,
  saved: SavedContactLookups,
): Promise<RoleContactBatch> {
  const rows: RecruitingCandidate[] = [];
  let cursor: string | undefined;
  do {
    const page = await readRecruitingCandidatePage(
      prisma,
      { ...actor, email: "", isDeploymentOwner: false },
      {
        roleId,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      },
      { lookups: async () => saved },
    );
    rows.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && rows.length < target);
  const first = rows.slice(0, target);
  const withoutProfile: RoleContactBatch["withoutProfile"] = [];
  const withProfile = first.filter((row) => {
    if (linkedinPersonKey(row.linkedinUrl)) return true;
    const emails = savedCandidateEmails(row);
    withoutProfile.push({
      candidateKey: row.candidateKey,
      emails,
      outcome: emails.length ? "found" : "no_profile",
    });
    return false;
  });
  const pending = withProfile.filter((row) => {
    const key = linkedinPersonKey(row.linkedinUrl ?? "")!;
    return !saved.emails.get(key)?.length && !saved.searched.get(key)?.size;
  });
  const batch = pending.slice(0, LOOKUP_BATCH);
  return {
    people: batch.map((row) => ({
      name: row.name?.trim() || "Unknown",
      linkedin_url: row.linkedinUrl!,
      ...(row.company ? { company: row.company } : {}),
    })),
    remaining: pending.length - batch.length,
    alreadyLookedUp: withProfile.length - pending.length,
    withoutProfile,
  };
}

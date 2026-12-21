import { boundDirectApprovalDetails } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { CandidateEmailLookupOutput, RecruitingCandidate } from "@rakazo/contracts";
import { readRecruitingCandidatePage, savedCandidateEmails } from "../candidates/candidate-page.js";
import {
  type FindEmailsInput,
  type FindEmailsResult,
  hasRequestedEmail,
  hasUntriedContactSource,
  LOOKUP_BATCH,
  lookupSummary,
} from "../candidates/contact-lookup.js";
import { linkedinPersonKey } from "../candidates/profiles.js";
import type { SavedContactLookups } from "../search/research.js";

export type RoleContactBatch = {
  people: NonNullable<FindEmailsInput["people"]>;
  /** People among the first `target` still to look up after this batch. */
  remaining: number;
  /** People among the first `target` some source already looked up. */
  alreadyLookedUp: number;
  /** People among the first `target` with no LinkedIn link, who cannot be looked up. */
  withoutProfile: CandidateEmailLookupOutput["people"];
};

type LookupOptions = Pick<FindEmailsInput, "want" | "recheck">;

/** Only people actually returned in this run advance a batch. Replaying a tool invocation
 * must still reach its original receipt even if all of its people now have addresses. */
export async function roleLookupProgress(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string; threadId: string; serverId: string; serverRevision: number },
  runId: string,
  idempotencyKey: string,
  options: LookupOptions,
) {
  const effects = await prisma.externalEffect.findMany({
    where: { spaceId: owner.spaceId, runId, status: "completed", contactLookupFacts: { some: owner } },
    select: {
      idempotencyKey: true,
      request: true,
      contactLookupFacts: { where: owner, select: { linkedinUrl: true } },
    },
  });
  const attempted = new Set<string>();
  const replay = new Set<string>();
  for (const effect of effects) {
    const args = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool")?.args;
    if (!args || args.want !== options.want || !!args.recheck !== !!options.recheck) continue;
    const seen = effect.idempotencyKey === idempotencyKey ? replay : attempted;
    for (const row of effect.contactLookupFacts) {
      const key = linkedinPersonKey(row.linkedinUrl);
      if (key) seen.add(key);
    }
  }
  return { attempted, replay };
}

export function roleLookupResult(batch: RoleContactBatch, receipt?: FindEmailsResult) {
  const summary: FindEmailsResult["summary"] = receipt?.summary ?? lookupSummary([], undefined, 0);
  return {
    source: "local_contact_lookup",
    people: receipt?.people ?? [],
    without_linkedin: batch.withoutProfile,
    summary: {
      ...summary,
      already_looked_up: batch.alreadyLookedUp + (summary.already_looked_up ?? 0),
      without_linkedin: batch.withoutProfile.length,
      ...(batch.remaining ? { not_looked_up: batch.remaining } : {}),
      ...(batch.remaining && !summary.over_monthly_limit?.length
        ? { next_step: "Repeat next_from_role with the same N and options in this run for the next batch." }
        : {}),
    },
  };
}

/**
 * The next people to look up among the first `target` people of the role's Results, in Results
 * order, reusing saved addresses and searches. The server pages the list itself, so a long lookup
 * never depends on the agent carrying cursors or choosing the order.
 */
export async function nextRoleContactBatch(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  roleId: string,
  target: number,
  saved: SavedContactLookups,
  options: LookupOptions & { attempted?: ReadonlySet<string>; replay?: ReadonlySet<string> } = {},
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
      outcome: hasRequestedEmail(emails, options.want) ? "found" : "no_profile",
    });
    return false;
  });
  const seen = new Set<string>();
  const pending = withProfile.filter((row) => {
    const key = linkedinPersonKey(row.linkedinUrl ?? "")!;
    if (seen.has(key)) return false;
    seen.add(key);
    if (options.replay?.has(key)) return true;
    if (options.attempted?.has(key)) return false;
    if (hasRequestedEmail(saved.emails.get(key), options.want)) return false;
    const searched = saved.searched.get(key);
    return options.recheck || saved.jobs.has(key) || !searched?.size ||
      (!!options.want && hasUntriedContactSource(searched, options.want));
  });
  const batch = pending.slice(0, LOOKUP_BATCH);
  return {
    people: batch.map((row) => ({
      name: row.name?.trim() || "Unknown",
      linkedin_url: row.linkedinUrl!,
      ...(row.company ? { company: row.company } : {}),
    })),
    remaining: pending.length - batch.length,
    alreadyLookedUp: seen.size - pending.length,
    withoutProfile,
  };
}

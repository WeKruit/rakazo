import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { ExaAssessmentEvidence } from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "@rakazo/core";
import { type Prisma, type PrismaClient } from "@rakazo/db"
import { assignQualifiedRequestPeople, roleHardRequirementsSnapshot } from "@rakazo/domain/search";
import { readActorArtifact } from "../../artifact-read.js";
import type { TextJudge } from "./judge.js";

export type LanguageService = { resolve(): Promise<Pick<TextJudge, "language"> | undefined> };
type Owner = { userId: string; spaceId: string; roleId: string };
type Update = {
  key: string;
  revision: number;
  before: Prisma.JsonValue;
  after: ExaAssessmentEvidence;
};
type Receipt = { updates: Update[]; retry: boolean; lease?: string; claimedElsewhere?: boolean };

/** Read the already-saved page. Only the role's own outstanding checks and matching profile originals go to its language service. */
export async function checkPageLanguages(
  deps: { prisma: PrismaClient; artifacts?: ArtifactStore; judge?: LanguageService },
  scope: Owner,
  page: {
    markerId: string;
    artifactId: string;
    artifactHash: string;
    runId: string;
    occurrences: { candidateKey: string; profileSourceEffectId: string | null }[];
  },
): Promise<Receipt> {
  const receipt: Receipt = { updates: [], retry: false };
  if (!deps.judge || !deps.artifacts) return receipt;
  const sources = new Map(
    page.occurrences.map((row) => [row.candidateKey, row.profileSourceEffectId]),
  );
  const where = {
    roleId: scope.roleId,
    candidateKey: { in: [...sources.keys()] },
    exaEvidence: {
      path: ["hardCriteria"],
      array_contains: [{ verificationMethod: "spoken_language" }],
    },
  };
  if (!(await deps.prisma.recruitingAssessment.findFirst({ where, select: { roleId: true } })))
    return receipt;
  // Claim before reading individual results: another worker can finish part of a page
  // between deliveries. A new claimant must see every answer the first worker committed.
  const lease = randomUUID();
  const claimed = await deps.prisma.$executeRaw`UPDATE external_effects
    SET result=jsonb_build_object('languageLease', ${lease}::text, 'leaseUntil', now() + interval '2 minutes')
    WHERE id=${page.markerId} AND status='executing'
      AND (result->>'leaseUntil' IS NULL OR (result->>'leaseUntil')::timestamptz <= now())`;
  if (!claimed) return { ...receipt, claimedElsewhere: true };
  receipt.lease = lease;
  const pending = await deps.prisma.recruitingAssessment.findMany({
    where,
    select: { candidateKey: true, requirementsRevision: true, exaEvidence: true },
  });
  if (!pending.length) return receipt;
  const { revision } = await roleHardRequirementsSnapshot(deps.prisma, scope);
  const checks = pending.flatMap((row) => {
    if (row.requirementsRevision !== revision) return [];
    const evidence = row.exaEvidence as ExaAssessmentEvidence | null;
    if (
      !evidence ||
      evidence.sourceEffectId !== sources.get(row.candidateKey) ||
      !evidence.hardCriteria.some(
        (f) => f.verificationMethod === "spoken_language" && !f.languageCheck,
      )
    )
      return [];
    return [
      {
        key: row.candidateKey,
        revision: row.requirementsRevision,
        before: row.exaEvidence,
        after: structuredClone(evidence),
      },
    ];
  });
  if (!checks.length) return receipt;
  const saved = await readActorArtifact({ prisma: deps.prisma, artifacts: deps.artifacts }, scope, {
    artifactId: page.artifactId,
    authorize: async (file) => file.runId === page.runId,
  });
  if (saved.row.hash !== page.artifactHash) throw new Error("Candidate page source changed.");
  const payload = JSON.parse(Buffer.from(saved.bytes).toString("utf8"));
  if (payload.kind !== "people_search" || !Array.isArray(payload.rows)) return receipt;
  const profiles = new Map<string, string>();
  for (const entry of payload.rows) {
    const key = recruitingLinkedinPersonKey(entry?.row?.linkedin_url);
    const profile = entry?.row?._profile_text;
    if (
      key &&
      sources.get(key) === entry.sourceEffectId &&
      typeof profile === "string" &&
      profile.trim()
    )
      profiles.set(key, profile);
  }
  const groups = new Map<
    string,
    { update: Update; finding: ExaAssessmentEvidence["hardCriteria"][number]; profile: string }[]
  >();
  for (const update of checks) {
    const profile = profiles.get(update.key);
    if (!profile) continue;
    for (const finding of update.after.hardCriteria) {
      if (finding.verificationMethod !== "spoken_language" || finding.languageCheck) continue;
      const group = groups.get(finding.statement) ?? [];
      group.push({ update, finding, profile });
      groups.set(finding.statement, group);
    }
  }
  if (!groups.size) return receipt;
  const service = await deps.judge.resolve();
  if (!service?.language) return { ...receipt, retry: true };
  const language = service.language.bind(service);
  const changed = new Set<Update>();
  // The configured Worker bounds each request independently. Requirements do not depend on each other.
  await Promise.all(
    Array.from(groups, async ([requirement, group]) => {
      const outcomes = await language(
        requirement,
        group.map(({ update, profile }) => ({ id: update.key, profile })),
      );
      for (const { update, finding, profile } of group) {
        const outcome = outcomes.get(update.key);
        if (!outcome) {
          receipt.retry = true;
          continue;
        }
        const excerpt = outcome.evidence;
        finding.languageCheck = {
          verdict: outcome.signal,
          ...(excerpt?.trim() && profile.includes(excerpt) ? { evidence: excerpt } : {}),
        };
        changed.add(update);
      }
    }),
  );
  receipt.updates = [...changed];
  return receipt;
}

/** A late result can amend only the exact Exa observation it checked, and only the original request can claim the person. */
export async function savePageLanguages(
  tx: Prisma.TransactionClient,
  scope: Owner,
  updates: Update[],
) {
  if (!updates.length) return;
  const { revision } = await roleHardRequirementsSnapshot(tx, scope);
  const byRequest = new Map<string, string[]>();
  for (const update of updates) {
    if (update.revision !== revision) continue;
    const applied = await tx.recruitingAssessment.updateMany({
      where: {
        roleId: scope.roleId,
        candidateKey: update.key,
        requirementsRevision: update.revision,
        exaEvidence: { equals: update.before as Prisma.InputJsonValue },
      },
      data: { exaEvidence: update.after as Prisma.InputJsonValue },
    });
    const request = update.after.requestId;
    if (applied.count && request) {
      const keys = byRequest.get(request) ?? [];
      keys.push(update.key);
      byRequest.set(request, keys);
    }
  }
  for (const [request, keys] of byRequest)
    await assignQualifiedRequestPeople(tx, scope, keys, request);
}

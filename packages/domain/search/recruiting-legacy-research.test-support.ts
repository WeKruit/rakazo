import type { Actor } from "@rakazo/contracts";
import { normalizeRecruitingCandidateRow } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { Prisma as PrismaSql } from "@rakazo/db";
import { recordFirstGrades } from "../candidates/recruiting-person-record.js";

// The provider cells a legacy research-action row kept as its match fields.
const MATCH_KEYS = [
  "updated_rank",
  "overall_rank",
  "rank",
  "batch_rank",
  "rank_this_batch_only",
  "match_tier",
  "match_score",
  "score",
];

export async function recordLegacyResearchPage(
  prisma: PrismaClient,
  { spaceId, userId }: Actor,
  input: {
    effectId: string;
    runId: string;
    roleId: string;
    roleRevisionId: string;
    schemaKnown: boolean;
    rows: Prisma.InputJsonValue[];
    outputId: string;
    outputArtifact: Pick<
      Prisma.ArtifactUncheckedCreateInput,
      "name" | "mimeType" | "size" | "hash" | "storageKey"
    >;
  },
) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.run.findUniqueOrThrow({ where: { id: input.runId } });
    const thread = await tx.thread.findUniqueOrThrow({ where: { id: run.threadId } });
    const effect = await tx.externalEffect.findUniqueOrThrow({ where: { id: input.effectId } });
    const outputArtifact = await tx.artifact.create({
      data: {
        ...input.outputArtifact,
        clientNonce: `recruiting-observation:${effect.id}`,
        spaceId,
        userId,
        botId: run.botId,
        groupId: thread.groupId,
        runId: run.id,
        rootArtifactId: null,
        version: 1,
      },
    });
    const request = (effect.request as [string, string, { args: { cursor?: string } }])[2].args;
    const rows = input.rows.map((row, rowIndex) => {
      const { candidateKey, ...profile } = normalizeRecruitingCandidateRow(row, {
        schemaKnown: input.schemaKnown,
      });
      return {
        pageId: effect.id,
        rowIndex,
        roleId: input.roleId,
        candidateKey: candidateKey ?? `source-row:${effect.id}:${rowIndex}`,
        ...profile,
        evidenceUrls: profile.evidenceUrls === null ? PrismaSql.DbNull : [...profile.evidenceUrls],
        issues: [...profile.issues],
        // As the 20261129180000 backfill leaves a legacy row: its match cells, else {}.
        matchFields: Object.fromEntries(
          Object.entries(typeof row === "object" && row !== null ? row : {}).filter(([key]) =>
            MATCH_KEYS.includes(key),
          ),
        ),
      };
    });
    await tx.recruitingCandidatePage.create({
      data: {
        effectId: effect.id,
        roleId: input.roleId,
        roleRevisionId: input.roleRevisionId,
        artifactId: outputArtifact.id,
        artifactHash: outputArtifact.hash,
        requestCursor: request.cursor ?? null,
        outputId: input.outputId,
        observedAt: effect.updatedAt,
        rowCount: rows.length,
      },
    });
    await tx.recruitingCandidate.createMany({
      data: [...new Set(rows.map((row) => row.candidateKey))].map((candidateKey) => ({
        roleId: input.roleId,
        candidateKey,
      })),
      skipDuplicates: true,
    });
    if (rows.length) await tx.recruitingCandidateOccurrence.createMany({ data: rows as never });
    // As the 20261129200000 backfill leaves a legacy page: each person's first grade recorded.
    await recordFirstGrades(tx, PrismaSql.sql`o."pageId" = ${effect.id}`);
    return {
      outputArtifact,
      candidateRows: rows.map(({ rowIndex, candidateKey }) => ({ rowIndex, candidateKey })),
    };
  });
}

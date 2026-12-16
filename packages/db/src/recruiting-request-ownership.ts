import {
  type Actor,
  ExaRunBinding,
  RECRUITING_CALIBRATION_ROUND_SIZE,
  RECRUITING_ROUND_MAX_PEOPLE,
  verifiedRequestCount,
} from "@rakazo/contracts";
import { exaAssessments } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { Prisma, type PrismaClient } from "./client.js";
import { RecruitingCalibrationRoundError } from "./recruiting-errors.js";
import { originalExaGradesSql } from "./recruiting-exa-grades.js";
import {
  currentCandidateQualification,
  type RoleRequestFacts,
} from "./recruiting-request-progress.js";
import { IsolationError } from "./scope.js";

export type RequestOwner = { roleId: string; candidateKey: string; requestId: string };

/** Replay only pre-migration requests, using their own authenticated original and saved person.
 * Page inventory without the creation/terminal/person chain has no historical request owner. */
export async function historicalRequestOwners(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<Actor, "spaceId" | "userId">,
  roleIds: readonly string[],
) {
  const originals = await db.$queryRaw<
    {
      roleId: string;
      requestId: string;
      creationKey: string;
      runId: string;
      receiptId: string;
      body: unknown;
      people: {
        key: string;
        savedMs: number;
        consideration: { source?: { createdAt?: string } } | null;
        verdict: { at?: string; fit?: string } | null;
      }[];
    }[]
  >(Prisma.sql`
    SELECT r.id AS "roleId",q."sourceMessageId" AS "requestId", e."idempotencyKey" AS "creationKey",
      e.result#>>'{recruitingSearchBinding,runId}' AS "runId", t.id AS "receiptId",
      COALESCE(t.result->'providerResult',t.result) AS body, people.rows AS people
    FROM recruiting_search_requests q JOIN recruiting_roles r ON r.id=q."roleId"
    JOIN runs n ON n."threadId"=r."sourceThreadId" AND n."userId"=r."userId" AND n."spaceId"=r."spaceId"
    JOIN external_effects e ON e."runId"=n.id AND e."spaceId"=r."spaceId" AND e."recruitingExaSource" AND e.status='completed'
      AND e.result#>>'{recruitingSearchBinding,requestId}'=q."sourceMessageId"
      AND e.result#>>'{recruitingSearchBinding,roleId}'=q."roleId"
      AND e.result#>>'{recruitingSearchBinding,creationKey}'=e."idempotencyKey"
    JOIN external_effects t ON t.id=e.result->>'recruitingTerminalEffectId' AND t."spaceId"=e."spaceId"
      AND t."runId"=e."runId" AND t."recruitingExaSource" AND t.status='completed'
    CROSS JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('key',o."candidateKey",'savedMs',extract(epoch FROM page."observedAt")*1000,
      'consideration',c.consideration,'verdict',c.verdict)) AS rows FROM recruiting_candidate_occurrences o
      JOIN recruiting_candidates c ON c."candidateKey"=o."candidateKey" AND c."roleId"=o."roleId"
      JOIN recruiting_candidate_pages page ON page."effectId"=o."pageId" AND page."roleId"=r.id
      WHERE o."roleId"=r.id AND o."profileSourceEffectId"=t.id
      AND (q."stoppedAt" IS NULL OR page."observedAt"<=q."stoppedAt")
      AND NOT EXISTS(SELECT 1 FROM recruiting_search_requests next WHERE next."roleId"=r.id
        AND next."sourceSeq">q."sourceSeq" AND next."createdAt"<=page."observedAt")
      AND NOT EXISTS (SELECT 1 FROM recruiting_calibration_rounds shown WHERE shown."roleId"=r.id
        AND shown.round<=q."afterRound" AND o."candidateKey"=ANY(shown."candidateKeys"))) people
    WHERE q."needsCreditReplay" AND r.id IN (${Prisma.join([...roleIds])}) AND r."spaceId"=${actor.spaceId}
      AND r."userId"=${actor.userId} AND people.rows IS NOT NULL
    ORDER BY r.id,q."sourceSeq",e."createdAt",t.id
  `);
  const bound = originals.flatMap((raw) => {
    const binding = ExaRunBinding.safeParse(
      (raw.body as { recruitingSearchBinding?: unknown })?.recruitingSearchBinding,
    ).data;
    return binding &&
      binding.requestId === raw.requestId &&
      binding.roleId === raw.roleId &&
      binding.creationKey === raw.creationKey &&
      binding.runId === raw.runId
      ? [{ raw, binding }]
      : [];
  });
  const discovered = new Set(
    bound.flatMap(({ raw, binding }) =>
      binding.candidateKeys.length
        ? []
        : raw.people.map(({ key }) => JSON.stringify([raw.roleId, raw.requestId, key])),
    ),
  );
  const gradeRows = bound.length
    ? await db.$queryRaw<{ roleId: string; candidateKey: string; grade: string | null }[]>(
        originalExaGradesSql(roleIds),
      )
    : [];
  const grades = new Map(gradeRows.map((g) => [`${g.roleId}\u0000${g.candidateKey}`, g.grade]));
  const owners = new Map<string, RequestOwner>();
  for (const { raw, binding } of bound) {
    const evidence = exaAssessments(mcpObject(raw.body), binding, raw.receiptId);
    for (const person of raw.people) {
      const candidateKey = person.key;
      if (!discovered.has(JSON.stringify([raw.roleId, raw.requestId, candidateKey]))) continue;
      const identity = JSON.stringify([raw.roleId, candidateKey]);
      if (
        !owners.has(identity) &&
        currentCandidateQualification(
          person.consideration?.source?.createdAt &&
            Date.parse(person.consideration.source.createdAt) > person.savedMs
            ? null
            : person.consideration,
          actor,
          person.verdict?.at && Date.parse(person.verdict.at) > person.savedMs
            ? undefined
            : person.verdict?.fit,
          evidence.get(candidateKey),
          binding.hardCriteria,
          grades.get(`${raw.roleId}\u0000${candidateKey}`),
        ).state === "verified"
      )
        owners.set(identity, { roleId: raw.roleId, requestId: raw.requestId, candidateKey });
    }
  }
  return [...owners.values()];
}

export async function persistRequestOwners(tx: Prisma.TransactionClient, owners: RequestOwner[]) {
  if (!owners.length) return;
  await tx.$executeRaw(Prisma.sql`UPDATE recruiting_candidates c SET "creditedRequestId"=o."requestId"
    FROM jsonb_to_recordset(${JSON.stringify(owners)}::jsonb) AS o("roleId" text,"candidateKey" text,"requestId" text)
    WHERE c."roleId"=o."roleId" AND c."candidateKey"=o."candidateKey" AND c."creditedRequestId" IS NULL`);
}

/** All ownership changes on a role share its native row lock, including concurrent human retries. */
export async function lockRequestOwners(
  tx: Prisma.TransactionClient,
  scope: Pick<Actor, "spaceId" | "userId"> & { roleId: string },
) {
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM recruiting_roles WHERE id=${scope.roleId}
    AND "userId"=${scope.userId} AND "spaceId"=${scope.spaceId} FOR NO KEY UPDATE`;
  if (!locked.length) throw new IsolationError();
  const outstanding = await tx.$queryRaw<
    { found: boolean }[]
  >`SELECT EXISTS (SELECT 1 FROM recruiting_search_requests WHERE "roleId"=${scope.roleId} AND "needsCreditReplay") AS found`;
  if (outstanding[0]?.found) {
    await persistRequestOwners(tx, await historicalRequestOwners(tx, scope, [scope.roleId]));
    await tx.$executeRaw`UPDATE recruiting_search_requests SET "needsCreditReplay"=false WHERE "roleId"=${scope.roleId} AND "needsCreditReplay"`;
  }
}

/**
 * The people a list may show for the role's current request. Every saved person the search
 * returned can be posted, also after the requested number is reached: a verified person left
 * out of the chat is the worst failure, and a total above the ask is fine (user decision
 * 2026-12-09, P22). The first ten shown are the calibration sample.
 */
export function requestPresentationPeople(
  facts: RoleRequestFacts,
  candidateKeys: readonly string[],
) {
  const calibrating = !facts.calibrated || facts.replacementCalibration;
  if (candidateKeys.some((key) => facts.usedByAnotherRequest.has(key)))
    throw new RecruitingCalibrationRoundError(
      "A candidate already credited to an earlier request cannot fill this request.",
    );
  const room = listRoom(facts);
  if (candidateKeys.length > room && room > 0)
    throw new RecruitingCalibrationRoundError(
      `Until the recruiter reviews the first ${RECRUITING_CALIBRATION_ROUND_SIZE} people, a list can show ${room} more (${facts.sampleShown} shown so far); the others stay in Results until that review.`,
    );
  return { keys: [...candidateKeys], calibrating };
}

/**
 * How many people a list may show now. Before the recruiter reviews the first ten (or skips the
 * review), only what fills that sample; afterwards a round's maximum. The role's own lists and the
 * system's post beyond the target follow this one rule (12-16: the same 17 people reached the chat
 * as 17, 10 or 8 + 2 depending on timing).
 */
export function listRoom(
  facts: Pick<RoleRequestFacts, "calibrated" | "replacementCalibration" | "sampleShown">,
): number {
  if (facts.calibrated) return RECRUITING_ROUND_MAX_PEOPLE;
  if (facts.replacementCalibration) return RECRUITING_CALIBRATION_ROUND_SIZE;
  return Math.max(0, RECRUITING_CALIBRATION_ROUND_SIZE - facts.sampleShown);
}

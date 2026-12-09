import {
  type Actor,
  ExaRunBinding,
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

/** Keep the original people behind a completed Results count available to its list. */
export function requestPresentationPeople(
  facts: RoleRequestFacts,
  candidateKeys: readonly string[],
) {
  const { progress } = facts;
  const presentationSlots =
    progress.target === null ? null : Math.max(0, progress.target - progress.counted);
  if (progress.stopped || (presentationSlots === 0 && facts.calibrated))
    throw new RecruitingCalibrationRoundError(
      `The request ${progress.stopped ? "was stopped" : "is complete"} (${verifiedRequestCount(progress)} / ${progress.target} verified). Its saved results are available.`,
    );
  // The first ten shown are the calibration sample; people are shown as each search returns
  // them, so the sample can fill across rounds. Lists after it end when the requested number of
  // verified people is reached; any surplus stays available in Results.
  const calibrating = !facts.calibrated || facts.replacementCalibration;
  const keys: string[] = [];
  let slots = presentationSlots;
  let unfilled = progress.remaining;
  for (const key of candidateKeys) {
    if (!calibrating && slots === 0) break;
    if (facts.candidates.get(key)?.state === "verified") {
      if (!calibrating && !facts.qualifiedAwaiting.has(key) && unfilled === 0)
        throw new RecruitingCalibrationRoundError(
          "Use the verified people already credited to this request for its remaining presentation.",
        );
      if (!facts.qualifiedAwaiting.has(key) && unfilled !== null) unfilled--;
      if (slots !== null) slots--;
    }
    keys.push(key);
  }
  if (keys.some((key) => facts.usedByAnotherRequest.has(key)))
    throw new RecruitingCalibrationRoundError(
      "A candidate already credited to an earlier request cannot fill this request.",
    );
  return { keys, calibrating };
}

import { pendingRoundDirections } from "./recruiting-round-direction.js";
import { preferredCriteriaForRevision, rolePreferredCriteria } from "./recruiting-account-pool.js";
import { recruitingCriterionText } from "@rakazo/contracts";
import type {
  ExaAssessmentEvidence,
  JsonValue,
  RecruitingCandidateReport,
  RecruitingCriterion,
} from "@rakazo/contracts";
import {
  ExaRunBinding,
  RecruitingCandidateReportSchema,
  RecruitingLanguageEvidence,
} from "@rakazo/contracts";
import { exaAssessments } from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, Prisma } from "@rakazo/db";
import {
  continueRoleDiscovery,
  RecruitingDiscoveryDeferred,
  RecruitingSearchProviderRefusal,
  roleDiscoveryGate,
  hardRevision,
  roleHardRequirementsSnapshot,
  roleSearchRequirementsSnapshot,
  roleSearchRevision,
  roleRequestProgress,
} from "./recruiting-request-progress.js";
import {
  type RecruitingSearchBudget,
  reserveRecruitingSearchBudget,
} from "./recruiting-search-budget.js";
import {
  RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX,
  terminalDeliveryAttemptSql,
} from "../roles/recruiting-terminal-delivery.js";

/**
 * The judge's verdicts on a person live once, in `recruiting_assessments`: one row per person per
 * revision of the role's requirements (P3). A row without criteria marks the person as not checked,
 * with why (P11). Saved search rows stay what the search returned. Callers pass a role they have
 * already authorized.
 */

type Db = Pick<PrismaClient, "$queryRaw">;

export type PersonAssessment = {
  requirementsRevision: number;
  /** One verdict per requirement; null while the person is not checked. */
  criteria: unknown[] | null;
  /** The person's "Requirements assessment" line: the verdicts, or "Not checked - why". */
  summary: string;
  locationTag: string | null;
  sourceUrls?: string[];
  historicalSummary?: string;
  /** The judge's reading of the role's nice-to-haves, one line each; never part of the grade. */
  niceToHaves?: string;
};

export function savedHardCriteria(raw: unknown): ExaRunBinding["hardCriteria"] {
  if (!Array.isArray(raw)) throw new Error("The saved requirements could not be read.");
  return (raw as RecruitingCriterion[])
    .filter((item) => item.priority === "hard")
    .map((item) => ({
      id: item.id,
      statement: recruitingCriterionText(item.expression),
      ...(item.verificationMethod ? { verificationMethod: item.verificationMethod } : {}),
      ...(item.confirmationRequired ? { confirmationRequired: true as const } : {}),
    }));
}

/** Admit one discovery for this request until its terminal result has been collected. */
export async function reserveRecruitingDiscovery(
  prisma: PrismaClient,
  scope: { roleId: string; userId: string; spaceId: string },
  runId: string,
  creationKey: string,
  dispatch?: {
    token: string;
    createdAt: string;
    budget: RecruitingSearchBudget;
    sourceExclusionEffectId?: string;
  },
  requestedPeople?: number,
) {
  return prisma.$transaction(async (tx) => {
    const threads = await tx.$queryRaw<
      { id: string }[]
    >`SELECT t.id FROM threads t JOIN runs n ON n."threadId"=t.id
      WHERE n.id=${runId} AND t."activeRecruitingRoleId"=${scope.roleId} AND t."spaceId"=${scope.spaceId} AND t."userId"=${scope.userId} FOR NO KEY UPDATE OF t`;
    const roles = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM recruiting_roles
      WHERE id=${scope.roleId} AND "spaceId"=${scope.spaceId} AND "userId"=${scope.userId} FOR NO KEY UPDATE`;
    if (threads.length !== 1 || roles.length !== 1)
      throw new RecruitingDiscoveryDeferred("This search's role is no longer available.");
    const gate = await roleDiscoveryGate(tx, scope);
    const { requestId } = gate;
    if (requestedPeople !== undefined && (!Number.isSafeInteger(requestedPeople) || requestedPeople < 1))
      throw new RecruitingDiscoveryDeferred("Discovery requires a positive whole number of people.");
    const maxPeople = Math.min(requestedPeople ?? gate.maxPeople, gate.maxPeople);
    const stale = await tx.sessionInput.findFirst({
      where: {
        operationId: runId,
        payload: { path: ["recruitingRequestId"], not: Prisma.AnyNull },
      },
      select: { payload: true },
    });
    if (
      stale &&
      (stale.payload as { recruitingRequestId?: string }).recruitingRequestId !== requestId
    )
      throw new RecruitingDiscoveryDeferred("This continuation belongs to an earlier search request.");
    const changed =
      await tx.$executeRaw`UPDATE recruiting_search_requests SET "activeSearchKey"=${creationKey}
      WHERE "roleId"=${scope.roleId} AND "sourceMessageId"=${requestId} AND "stoppedAt" IS NULL
        AND ("activeSearchKey" IS NULL ${gate.supersedes ? Prisma.sql`OR "activeSearchKey"=${gate.supersedes}` : Prisma.empty})`;
    // With the slot held by another search of this request, this one runs beside it (the slot
    // names the lead search only; its results are saved the same way, canSaveTerminalResult).
    // Only a stopped request takes no new search, as before.
    if (changed !== 1 && gate.stopped)
      throw new RecruitingDiscoveryDeferred("The search changed or is already in flight.");
    const snapshot = await roleSearchRequirementsSnapshot(tx, scope);
    const roundDirections = await pendingRoundDirections(tx, scope);
    const reservedUsd = dispatch
      ? await reserveRecruitingSearchBudget(
          tx,
          { ...scope, requestId },
          runId,
          creationKey,
          dispatch.budget,
        )
      : undefined;
    if (dispatch) {
      await recordPendingRecruitingSearch(tx, runId, scope.spaceId, dispatch.token, {
        roleId: scope.roleId,
        requestId,
        maxPeople,
        requirementsRevision: snapshot.revision,
        hardCriteria: snapshot.hardCriteria,
        candidateKeys: [],
        ...(roundDirections.length ? { roundDirections } : {}),
        ...(dispatch.sourceExclusionEffectId
          ? { sourceExclusionEffectId: dispatch.sourceExclusionEffectId }
          : {}),
        creationKey,
        createdAt: dispatch.createdAt,
      });
      // A target or budget edit queues discovery in case its own turn stops before dispatch. Once
      // the durable dispatch owns this work, its queued instruction would repeat it.
      await tx.sessionInput.deleteMany({
        where: {
          session: { threadId: threads[0]!.id, spaceId: scope.spaceId, userId: scope.userId },
          trigger: "recruiting_research",
          operationId: null,
          deliveredAt: null,
          OR: ["target", "budget"].map(reason => ({
            payload: { path: ["wakeKey"], string_starts_with: `recruiting-request:${scope.roleId}:${requestId}:${reason}:` },
          })),
        },
      });
    }
    return { requestId, maxPeople, ...snapshot, reservedUsd, roundDirections };
  });
}

/** Persist scope and an opaque dispatch token on the native effect before Exa receives a POST. */
export async function recordPendingRecruitingSearch(
  db: Pick<PrismaClient, "externalEffect">,
  runId: string,
  spaceId: string,
  token: string,
  binding: {
    roleId: string;
    requestId: string | null;
    maxPeople?: number;
    requirementsRevision: number;
    hardCriteria: { id: string; statement: string }[];
    candidateKeys: string[];
    sourceExclusionEffectId?: string;
    roundDirections?: ExaRunBinding["roundDirections"];
    creationKey: string;
    createdAt: string;
  },
) {
  const changed = await db.externalEffect.updateMany({
    where: { runId, spaceId, idempotencyKey: binding.creationKey, status: "executing" },
    data: { result: { pendingRecruitingSearch: { token, binding } } },
  });
  if (!changed.count) throw new Error("The native search claim is unavailable.");
}

/** A second invocation cannot spend again on the same still-uncollected named profile. */
export async function reserveRecruitingRecheck(
  db: PrismaClient,
  scope: { roleId: string; userId: string; spaceId: string },
  runId: string,
  token: string,
  binding: Parameters<typeof recordPendingRecruitingSearch>[4],
  budget: RecruitingSearchBudget,
) {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM recruiting_roles
      WHERE id=${scope.roleId} AND "userId"=${scope.userId} AND "spaceId"=${scope.spaceId} FOR NO KEY UPDATE`;
    if (
      !locked.length ||
      (await roleHardRequirementsSnapshot(tx, scope)).revision !== binding.requirementsRevision
    )
      throw new Error("The role requirements changed before the recheck.");
    if (binding.requestId) {
      const request = await tx.recruitingSearchRequest.findUnique({
        where: {
          roleId_sourceMessageId: { roleId: scope.roleId, sourceMessageId: binding.requestId },
        },
        select: { providerRefusal: true },
      });
      if (request?.providerRefusal)
        throw new RecruitingSearchProviderRefusal(
          request.providerRefusal,
          await roleRequestProgress(tx, scope),
        );
    }
    const underway = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT e.id FROM external_effects e JOIN runs r ON r.id=e."runId" AND r."userId"=${scope.userId}
      CROSS JOIN LATERAL (SELECT COALESCE(e.result->'recruitingSearchBinding',e.result #> '{pendingRecruitingSearch,binding}') AS b) bound
      WHERE e."spaceId"=${scope.spaceId} AND (
        (e.status IN ('executing','uncertain') AND e.result ? 'pendingRecruitingSearch') OR
        (e.status='completed' AND e.result ? 'recruitingSearchBinding' AND NOT e.result ? 'recruitingCollectionEffectId'))
      AND b->>'creationKey'=e."idempotencyKey" AND b->>'roleId'=${scope.roleId}
      AND b->>'requirementsRevision'=${String(binding.requirementsRevision)}
      AND (b->'candidateKeys') ?| ARRAY[${Prisma.join(binding.candidateKeys)}]::text[] LIMIT 1`);
    if (underway.length)
      throw new Error("A named person is already being rechecked for these requirements.");
    const reservedUsd = await reserveRecruitingSearchBudget(
      tx,
      { ...scope, requestId: binding.requestId },
      runId,
      binding.creationKey,
      budget,
    );
    await recordPendingRecruitingSearch(tx, runId, scope.spaceId, token, binding);
    return reservedUsd;
  });
}

/** A late terminal receipt cannot unlock another request or a later search. */
export async function releaseRecruitingDiscovery(
  db: Pick<PrismaClient, "$executeRaw">,
  binding: { roleId: string; requestId: string | null; creationKey: string },
) {
  if (!binding.requestId) return;
  await db.$executeRaw`UPDATE recruiting_search_requests SET "activeSearchKey"=NULL
    WHERE "roleId"=${binding.roleId} AND "sourceMessageId"=${binding.requestId} AND "activeSearchKey"=${binding.creationKey}`;
}

/** A stale reconciliation scan can mark even a released retry uncertain. Decide from the locked row. */
export async function failRecruitingSearch(
  db: Pick<PrismaClient, "$queryRaw">,
  effectId: string,
  failure: JsonValue,
) {
  const [row] = await db.$queryRaw<{ status: "failed" | "uncertain" }[]>`UPDATE external_effects SET
    status=CASE WHEN result ? 'pendingRecruitingSearch' THEN 'uncertain' ELSE 'failed' END,
    result=CASE WHEN result ?| ARRAY['pendingRecruitingSearch','retryableRecruitingDiscovery']
      THEN result ELSE ${JSON.stringify(failure)}::jsonb END,
    "updatedAt"=CURRENT_TIMESTAMP WHERE id=${effectId} AND status IN ('executing','uncertain')
    RETURNING status`;
  return row?.status;
}

/** A definite refusal frees only the original POST's budget and discovery slot. */
export async function releaseRefusedRecruitingSearch(
  prisma: PrismaClient,
  binding: { roleId: string; requestId: string | null; creationKey: string },
  token: string,
  refusal?: { reason: string; userId: string; spaceId: string; retryable?: boolean },
) {
  return prisma.$transaction(async (tx) => {
    // Source sequence is shared with native recruiter input. Lock thread then role, as admission does.
    if (refusal && binding.requestId) {
      await tx.$queryRaw`SELECT t.id FROM threads t JOIN recruiting_roles r ON r."sourceThreadId"=t.id
        WHERE r.id=${binding.roleId} AND r."spaceId"=${refusal.spaceId} AND r."userId"=${refusal.userId} FOR NO KEY UPDATE OF t`;
      await tx.$queryRaw`SELECT id FROM recruiting_roles WHERE id=${binding.roleId} FOR NO KEY UPDATE`;
    }
    const changed = await tx.$executeRaw`UPDATE external_effects SET result=CASE
      WHEN ${Boolean(refusal?.retryable && binding.requestId)} AND result#>'{pendingRecruitingSearch,binding,candidateKeys}'='[]'::jsonb
      THEN jsonb_build_object('retryableRecruitingDiscovery',result#>'{pendingRecruitingSearch,binding}', 'error',${refusal?.reason ?? ""}::text)
      ELSE '{}'::jsonb END,
      "recruitingReservedUsd"=NULL, status='executing', "updatedAt"=CURRENT_TIMESTAMP
      WHERE "idempotencyKey"=${binding.creationKey} AND status IN ('executing','uncertain')
        AND result #>> '{pendingRecruitingSearch,token}'=${token}
        AND result #>> '{pendingRecruitingSearch,binding,roleId}'=${binding.roleId}`;
    if (!changed) return;
    await releaseRecruitingDiscovery(tx, binding);
    if (!refusal || refusal.retryable) return;
    let progress: Awaited<ReturnType<typeof roleRequestProgress>> | undefined;
    if (binding.requestId) {
      await tx.$executeRaw`UPDATE recruiting_search_requests q SET
        "providerRefusal"=${refusal.reason}, "providerRefusedThroughSeq"=t."nextMessageSeq"-1
        FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId"
        WHERE q."roleId"=r.id AND r.id=${binding.roleId} AND r."spaceId"=${refusal.spaceId}
          AND r."userId"=${refusal.userId} AND q."sourceMessageId"=${binding.requestId}`;
      const current = await roleRequestProgress(tx, { ...refusal, roleId: binding.roleId });
      if (current.requestId === binding.requestId) progress = current;
    }
    const message = new RecruitingSearchProviderRefusal(refusal.reason, progress).message;
    // A worker crash after this transaction still replays this exact refusal for the original invocation.
    await tx.externalEffect.updateMany({
      where: { idempotencyKey: binding.creationKey, spaceId: refusal.spaceId, status: "executing" },
      data: { status: "failed", result: { error: message } },
    });
    return message;
  });
}

/** A definite refusal outlives its tool call. The same session can resume a still-open request
 * after the backoff, including a first calibration search. No external call occurs in the sweep. */
export async function wakeUnsubmittedRecruitingSearches(
  prisma: PrismaClient,
  now: Date,
  limit: number,
) {
  const before = new Date(now.getTime() - 120_000);
  const retries = await prisma.$queryRaw<
    Array<{
      id: string;
      roleId: string;
      threadId: string;
      spaceId: string;
      userId: string;
      botId: string;
      requestId: string;
    }>
  >(Prisma.sql`SELECT e.id,r.id AS "roleId",n."threadId",n."spaceId",n."userId",n."botId",
      e.result#>>'{retryableRecruitingDiscovery,requestId}' AS "requestId"
    FROM external_effects e JOIN runs n ON n.id=e."runId" AND n."spaceId"=e."spaceId"
    JOIN recruiting_roles r ON r.id=e.result#>>'{retryableRecruitingDiscovery,roleId}'
      AND r."userId"=n."userId" AND r."spaceId"=n."spaceId" AND r."sourceThreadId"=n."threadId"
    WHERE e.status IN ('executing','failed') AND e.result ? 'retryableRecruitingDiscovery'
      AND e.result#>>'{retryableRecruitingDiscovery,creationKey}'=e."idempotencyKey"
      AND e."updatedAt" < ${before} ORDER BY e."updatedAt",e.id LIMIT ${limit}`);
  for (const retry of retries) {
    await prisma.$transaction(async (tx) => {
      const eligible = await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM threads t
        JOIN recruiting_roles r ON r.id=t."activeRecruitingRoleId" AND r."sourceThreadId"=t.id
        WHERE t.id=${retry.threadId} AND r.id=${retry.roleId} AND r."archivedAt" IS NULL
          AND (t."botId"=${retry.botId} OR EXISTS (SELECT 1 FROM chat_group_members m JOIN bots b ON b.id=m."botId"
            WHERE m."groupId"=t."groupId" AND m."botId"=${retry.botId} AND b."archivedAt" IS NULL))
        FOR NO KEY UPDATE OF t`;
      const claimed = await tx.$executeRaw`UPDATE external_effects SET status='failed',
        result=result-'retryableRecruitingDiscovery',"updatedAt"=CURRENT_TIMESTAMP WHERE id=${retry.id}
        AND status IN ('executing','failed') AND result ? 'retryableRecruitingDiscovery' AND "updatedAt" < ${before}`;
      if (claimed && eligible.length)
        await continueRoleDiscovery(tx, retry, `unsubmitted:${retry.id}`, retry.requestId, true);
    });
  }
}

/** Tie completion of autosave to the exact native create, including empty and failed results. */
export async function markRecruitingSearchCollected(
  db: Pick<PrismaClient, "$executeRaw">,
  binding: { roleId: string; creationKey: string; runId: string },
  terminalEffectId: string,
  directionsApplied = false,
) {
  await db.$executeRaw`UPDATE external_effects SET result =
    result || jsonb_build_object('recruitingCollectionEffectId', ${terminalEffectId}::text) ||
      CASE WHEN ${directionsApplied}::boolean THEN '{"roundDirectionsApplied":true}'::jsonb ELSE '{}'::jsonb END
    WHERE "idempotencyKey"=${binding.creationKey} AND status='completed'
    AND result #>> '{recruitingSearchBinding,roleId}'=${binding.roleId}
    AND result #>> '{recruitingSearchBinding,runId}'=${binding.runId}
    AND NOT result ? 'recruitingCollectionEffectId'`;
}

/** A settled provider receipt can release its slot and resume an unfinished human request.
 * A terminal input already delivered to this role also owns recovery if its model turn fails. */
export async function settleRecruitingSearchReceipt(
  db: PrismaClient | Prisma.TransactionClient,
  scope: { userId: string; spaceId: string; threadId: string; botId: string },
  binding: ExaRunBinding,
  sourceId: string,
  completed: boolean,
) {
  const settle = async (tx: Prisma.TransactionClient) => {
    const [thread] = await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM threads t
      JOIN recruiting_roles r ON r."sourceThreadId"=t.id AND r."spaceId"=t."spaceId" AND r."userId"=t."userId"
      WHERE t.id=${scope.threadId} AND t."spaceId"=${scope.spaceId} AND t."userId"=${scope.userId}
        AND r.id=${binding.roleId} FOR NO KEY UPDATE OF t`;
    if (!thread) throw new IsolationError();
    await markRecruitingSearchCollected(tx, binding, sourceId, completed && !!binding.roundDirections?.length);
    await releaseRecruitingDiscovery(tx, binding);
    if (!completed || !binding.requestId || binding.candidateKeys.length) return;
    const terminal = await tx.sessionInput.findFirst({
      where: {
        session: {
          threadId: scope.threadId,
          botId: scope.botId,
          spaceId: scope.spaceId,
          userId: scope.userId,
        },
        payload: {
          path: ["wakeKey"],
          equals: `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${binding.runId}:ended`,
        },
      },
      select: { id: true },
    });
    if (!terminal)
      await continueRoleDiscovery(
        tx,
        { ...scope, roleId: binding.roleId },
        `collected:${binding.creationKey}`,
        binding.requestId,
        true,
      );
  };
  return "$transaction" in db ? db.$transaction(settle) : settle(db);
}

/** Create receipts survive a restart between provider response, countdown and collection. */
export async function uncollectedRecruitingSearches(
  db: Db,
  batchSize: number,
  creationKey?: string,
  dueAt?: Date,
) {
  return db.$queryRaw<{ threadId: string; botId: string; agentRunId: string }[]>(Prisma.sql`
    SELECT r."threadId", r."botId", e.result #>> '{recruitingSearchBinding,runId}' AS "agentRunId"
      FROM external_effects e JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
      JOIN threads t ON t.id=r."threadId" AND t."activeRecruitingRoleId"=e.result #>> '{recruitingSearchBinding,roleId}'
     WHERE e.status='completed' AND e.result ? 'recruitingSearchBinding'
       AND e.result #>> '{recruitingSearchBinding,creationKey}'=e."idempotencyKey"
       AND (NOT e.result ? 'recruitingCollectionEffectId' OR e.result ? 'recruitingTerminalEffectId')
       AND NOT e.result ? 'recruitingDeliverySettled'
       AND (NOT e.result ? 'recruitingCollectionEffectId' OR (
         EXISTS (SELECT 1 FROM (${terminalDeliveryAttemptSql(
           Prisma.sql`r."threadId"`,
           Prisma.sql`r."botId"`,
           Prisma.sql`concat(${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}::text,e.result#>>'{recruitingSearchBinding,runId}',':ended')`,
         )}) w
           WHERE w.status='failed' OR (w.status='completed' AND NOT e.result ? 'recruitingTargetMetInResults'
             AND NOT e.result ? 'recruitingDeliverySettled'))
         AND NOT EXISTS (SELECT 1 FROM recruiting_calibration_rounds listed
           JOIN external_effects publication ON publication.id=listed."effectId" AND publication.status='completed'
             AND publication.request->>'requestId'=e.result#>>'{recruitingSearchBinding,requestId}'
           JOIN messages shown ON shown.id=publication.result#>>'{shownToRecruiter,messageId}'
             AND shown."threadId"=r."threadId" AND shown."clientNonce"=concat('recruiting-round-list:',publication.id)
           WHERE listed."roleId"=t."activeRecruitingRoleId" AND EXISTS(SELECT 1 FROM recruiting_candidate_occurrences o
             WHERE o."profileSourceEffectId"=e.result->>'recruitingTerminalEffectId' AND o."roleId"=listed."roleId" AND o."candidateKey"=ANY(listed."candidateKeys")))
         AND EXISTS (SELECT 1 FROM recruiting_candidate_occurrences o
           WHERE o."roleId"=t."activeRecruitingRoleId" AND o."profileSourceEffectId"=e.result->>'recruitingTerminalEffectId'
             AND NOT EXISTS (SELECT 1 FROM recruiting_calibration_rounds p WHERE p."roleId"=o."roleId" AND o."candidateKey"=ANY(p."candidateKeys")))))
       AND NOT EXISTS (SELECT 1 FROM recruiting_search_requests current JOIN recruiting_search_requests newer
         ON newer."roleId"=current."roleId" AND newer."sourceSeq">current."sourceSeq"
         WHERE current."roleId"=t."activeRecruitingRoleId" AND current."sourceMessageId"=e.result#>>'{recruitingSearchBinding,requestId}'
           AND e.result#>'{recruitingSearchBinding,candidateKeys}'='[]'::jsonb)
       AND NOT EXISTS (SELECT 1 FROM recruiting_search_requests q
         WHERE q."roleId"=e.result #>> '{recruitingSearchBinding,roleId}'
           AND q."sourceMessageId"=e.result #>> '{recruitingSearchBinding,requestId}'
           AND q."stoppedAt" IS NOT NULL
           AND coalesce(e.result #> '{recruitingSearchBinding,candidateKeys}', '[]'::jsonb)='[]'::jsonb)
       AND NOT EXISTS (SELECT 1 FROM external_effects estimate WHERE estimate."idempotencyKey" =
         concat('work_estimate:', e.result #>> '{recruitingSearchBinding,runId}') AND estimate.status='cancelled')
       ${
         dueAt
           ? Prisma.sql`AND (e.result ? 'recruitingTerminalEffectId'
         OR COALESCE(e.result#>>'{recruitingSearchRead,issue,retryAt}','') <= ${dueAt.toISOString()})`
           : Prisma.empty
}
       ${creationKey ? Prisma.sql`AND e."idempotencyKey"=${creationKey}` : Prisma.empty}
     ORDER BY e."createdAt", e.id LIMIT ${batchSize}
  `);
}

/** The configured language check meets a spoken-language requirement with a confirmed passage,
 * or with a strong verdict from indirect evidence (recruiter's decision 2026-12-08). It decides
 * the requirement even where the search left it unconfirmed. */
export function languageCheckMeets(finding?: { languageCheck?: unknown }) {
  const language = RecruitingLanguageEvidence.safeParse(finding?.languageCheck).data;
  return Boolean(
    (language?.verdict === "confirmed" && language.evidence?.trim()) ||
      language?.verdict === "strong",
  );
}

/** The role or its bound Exa finding identifies the required evidence. An untyped
 * historic assertion cannot establish that an ordinary profile check was sufficient. */
export function pendingVerificationReason(
  criterion: { statement: string; verificationMethod?: string },
  finding?: { verificationMethod?: unknown; languageCheck?: unknown; status?: unknown },
) {
  if (
    !criterion.verificationMethod &&
    !finding?.verificationMethod &&
    (finding?.status === "confirmed" || finding?.status === "contradicted")
  )
    return `The verification method for “${criterion.statement}” has not been recorded.`;
  if (
    criterion.verificationMethod !== "spoken_language" &&
    finding?.verificationMethod !== "spoken_language"
  )
    return undefined;
  if (languageCheckMeets(finding)) {
    if (finding?.status !== "contradicted") return undefined;
    return `The profile and the search disagree about “${criterion.statement}”.`;
  }
  return `The language requirement “${criterion.statement}” still needs confirmation from this person's profile.`;
}

/** Historical receipts did not retain the original status of an unsupported assertion. */
export function pendingExaFindingReason(
  statement: string,
  finding?: {
    providerStatus?: unknown;
    verificationIssue?: unknown;
    sourceUrls?: unknown;
    evidence?: unknown;
  },
) {
  const requirement = `“${statement}”`;
  if (!finding || finding.verificationIssue === "unmatched_requirement")
    return `No matching search finding is available for ${requirement}.`;
  if (finding.verificationIssue === "read_failed") return `The check was unavailable for ${requirement}.`;
  const judgment =
    finding.providerStatus === "confirmed"
      ? `The search reported a match for ${requirement}.`
      : finding.providerStatus === "contradicted"
        ? `The search reported a contradiction for ${requirement}.`
        : finding.providerStatus === "insufficient"
          ? `The search reported insufficient evidence for ${requirement}.`
          : undefined;
  if (finding.verificationIssue === "missing_evidence" || !finding.evidence)
    return judgment
      ? `${judgment} The finding lacks supporting detail.`
      : `Supporting detail is missing for ${requirement}.`;
  if (
    finding.verificationIssue === "unattributed_source" ||
    !Array.isArray(finding.sourceUrls) ||
    !finding.sourceUrls.length
  )
    return judgment
      ? `${judgment} No source is linked to that finding.`
      : `No source is linked to the requirement ${requirement}.`;
  return judgment ?? `The available evidence has not established ${requirement}.`;
}

/** Keep Jev's historical columns. At a given revision only a newer search may supersede the first receipt. */
export async function saveExaAssessment(
  db: Pick<PrismaClient, "$queryRaw" | "recruitingRole">,
  roleId: string,
  candidateKey: string,
  revision: number,
  evidence: ExaAssessmentEvidence,
) {
  await saveExaAssessments(db, roleId, [{ candidateKey, revision, evidence }]);
}

const preferenceList = (e: Prisma.Sql) => Prisma.sql`CASE WHEN jsonb_typeof(${e}->'preferredCriteria')='array'
    THEN ${e}->'preferredCriteria' ELSE '[]'::jsonb END`;
// Prefer an actual read to an unavailable result. Within each group, the new receipt comes first.
const mergePreferences = (current: string, e: Prisma.Sql, found: Prisma.Sql) => Prisma.sql`(${e} - 'preferredCriteria') || coalesce((
    SELECT jsonb_build_object('preferredCriteria', jsonb_agg(m.f ORDER BY k.n))
    FROM jsonb_array_elements(${current}::jsonb) WITH ORDINALITY k(c, n)
    CROSS JOIN LATERAL (SELECT x.f FROM jsonb_array_elements(${found}) WITH ORDINALITY x(f, i)
      WHERE x.f->>'id'=k.c->>'id' AND x.f->>'statement'=k.c->>'statement' ORDER BY CASE WHEN x.f->>'verificationIssue' IN ('missing_evidence', 'read_failed') THEN 1 ELSE 0 END, x.i LIMIT 1) m
    HAVING count(*) > 0), '{}'::jsonb)`;

/**
 * One database write preserves a native list, including its individual citations. A nice-to-have
 * edit keeps the hard revision, so a receipt may carry nice-to-have findings read under older words:
 * only findings for the role's current nice-to-haves, word for word, are kept, and a newer receipt
 * keeps a saved current one it did not read. The caller holds the role row lock
 * (`requireRole(..., true)`), which orders this read against role edits and preference saves.
 */
export async function saveExaAssessments(
  db: Pick<PrismaClient, "$queryRaw" | "recruitingRole">,
  roleId: string,
  findings: { candidateKey: string; revision: number; evidence: ExaAssessmentEvidence }[],
) {
  if (!findings.length) return;
  const current = JSON.stringify(await rolePreferredCriteria(db, roleId));
  const incoming = Prisma.sql`(f.evidence || '{"assessor":"exa"}'::jsonb)`;
  const excluded = Prisma.sql`EXCLUDED."exaEvidence"`;
  const saved = Prisma.sql`a."exaEvidence"`;
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "recruiting_assessments" AS a ("roleId", "candidateKey", "requirementsRevision", "summary", "exaEvidence")
    SELECT ${roleId}, f."candidateKey", f.revision, '', ${mergePreferences(current, incoming, preferenceList(incoming))}
    FROM jsonb_to_recordset(${JSON.stringify(findings)}::jsonb)
      AS f("candidateKey" text, revision int, evidence jsonb)
    ON CONFLICT ("roleId","candidateKey","requirementsRevision") DO UPDATE
    SET "exaEvidence" = ${mergePreferences(current, excluded, Prisma.sql`${preferenceList(excluded)} || ${preferenceList(saved)}`)},
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE a."exaEvidence" IS NULL OR
      (a."exaEvidence"->>'createdAt', a."exaEvidence"->>'creationKey')
      < (EXCLUDED."exaEvidence"->>'createdAt', EXCLUDED."exaEvidence"->>'creationKey')
  `);
}

/**
 * A changed set of hard requirements starts a new evidence revision. Sourced findings for the
 * requirements that stayed word for word carry into it (the skill's "reuse the original sourced
 * findings for unchanged profile requirements"); a new or reworded requirement has no finding and
 * waits for its own check.
 */
export async function carryUnchangedExaEvidence(db: Db, roleId: string) {
  const to = await roleHardRequirementsSnapshot(db, { roleId });
  const [previous] = await db.$queryRaw<{ revision: number | null }[]>(Prisma.sql`
    SELECT ${hardRevision(Prisma.sql`r.id`, Prisma.sql`r.revision - 1`)} AS revision
    FROM recruiting_roles r WHERE r.id=${roleId}`);
  const from = previous?.revision;
  if (from == null || from === to.revision || !to.hardCriteria.length) return;
  const kept = JSON.stringify(to.hardCriteria.map(({ id, statement }) => ({ id, statement })));
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "recruiting_assessments" ("roleId", "candidateKey", "requirementsRevision", "summary", "exaEvidence")
    SELECT a."roleId", a."candidateKey", ${to.revision}, '',
      jsonb_set(a."exaEvidence", '{hardCriteria}', carried.findings)
    FROM "recruiting_assessments" a
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(f) AS findings FROM jsonb_array_elements(a."exaEvidence"->'hardCriteria') f
      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(${kept}::jsonb) k
        WHERE k->>'id'=f->>'id' AND k->>'statement'=f->>'statement')
    ) carried
    WHERE a."roleId"=${roleId} AND a."requirementsRevision"=${from}
      AND jsonb_typeof(a."exaEvidence"->'hardCriteria')='array' AND carried.findings IS NOT NULL
    ON CONFLICT ("roleId","candidateKey","requirementsRevision") DO NOTHING
  `);
}

/**
 * People in the role's Results whose sourced findings were made under earlier hard requirements
 * and do not cover every current one: a changed requirement has no finding for them until a
 * recheck of those people (user decision 2026-12-07: re-check shown people automatically when a
 * hard requirement changes). Results show every saved person, not only those posted in a chat
 * round (PM review 12-14: a later search's person kept a reworded requirement unchecked). People
 * posted in rounds come first, as shown, then the rest as they were found.
 */
export async function shownPeopleNeedingRecheck(db: Db, roleId: string): Promise<string[]> {
  const current = await roleHardRequirementsSnapshot(db, { roleId });
  if (!current.hardCriteria.length) return [];
  const ids = JSON.stringify(current.hardCriteria.map(({ id }) => id));
  const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
    SELECT shown.key AS "candidateKey"
    FROM (
      SELECT p."candidateKey" AS key, p."sourcingFirstSeenAt" AS seen,
        (SELECT min(c.round * 1000 + k.position) FROM recruiting_calibration_rounds c
          CROSS JOIN LATERAL unnest(c."candidateKeys") WITH ORDINALITY AS k(key, position)
          WHERE c."roleId"=${roleId} AND k.key=p."candidateKey") AS ord
      FROM recruiting_candidates p WHERE p."roleId"=${roleId}
    ) shown
    WHERE EXISTS (SELECT 1 FROM recruiting_assessments a
        WHERE a."roleId"=${roleId} AND a."candidateKey"=shown.key
          AND a."requirementsRevision"<${current.revision}
          AND jsonb_typeof(a."exaEvidence"->'hardCriteria')='array')
      AND NOT EXISTS (SELECT 1 FROM recruiting_assessments a
        WHERE a."roleId"=${roleId} AND a."candidateKey"=shown.key
          AND a."requirementsRevision"=${current.revision}
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${ids}::jsonb) id
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(a."exaEvidence"->'hardCriteria')='array'
                THEN a."exaEvidence"->'hardCriteria' ELSE '[]'::jsonb END) f
              WHERE f->>'id'=id)))
    ORDER BY shown.ord NULLS LAST, shown.seen NULLS LAST, shown.key`);
  return rows.map((row) => row.candidateKey);
}

/**
 * People in the role's Results graded under the current hard requirements whose saved findings do
 * not yet cover every current nice-to-have, word for word (a criterion keeps its id when its words
 * are edited): a preference the recruiter adds mid-search is read for
 * the people already found too, so the result comes back as one list for the whole ask (user
 * 12-19 00:00, card closed 00:28: "Re-check for preferences too"). Posted people come first.
 */
export async function shownPreferenceChecks(
  db: Db,
  roleId: string,
  preferred: readonly { id: string; statement: string }[],
) {
  if (!preferred.length) return { missing: [] as string[], unavailable: 0 };
  const current = await roleHardRequirementsSnapshot(db, { roleId });
  const rows = await db.$queryRaw<{ candidateKey: string; missing: boolean; unavailable: boolean }[]>(Prisma.sql`
    SELECT p."candidateKey", bool_or(f IS NULL) AS missing,
      bool_or(f->>'verificationIssue' IN ('read_failed','missing_evidence')) AS unavailable
    FROM recruiting_candidates p
    JOIN recruiting_assessments a ON a."roleId"=p."roleId" AND a."candidateKey"=p."candidateKey"
      AND a."requirementsRevision"=${current.revision}
      AND jsonb_typeof(a."exaEvidence"->'hardCriteria')='array'
    CROSS JOIN jsonb_array_elements(${JSON.stringify(preferred)}::jsonb) k
    LEFT JOIN LATERAL jsonb_array_elements(${preferenceList(Prisma.sql`a."exaEvidence"`)}) f
      ON f->>'id'=k->>'id' AND f->>'statement'=k->>'statement'
    WHERE p."roleId"=${roleId} AND (f IS NULL OR f->>'verificationIssue' IN ('read_failed','missing_evidence'))
    GROUP BY p."candidateKey", p."roleId", p."sourcingFirstSeenAt"
    ORDER BY (SELECT min(c.round * 1000 + k.position) FROM recruiting_calibration_rounds c
        CROSS JOIN LATERAL unnest(c."candidateKeys") WITH ORDINALITY AS k(key, position)
        WHERE c."roleId"=${roleId} AND k.key=p."candidateKey") NULLS LAST,
      p."sourcingFirstSeenAt" NULLS LAST, p."candidateKey"`);
  return {
    missing: rows.filter(row => row.missing).map(row => row.candidateKey),
    unavailable: rows.filter(row => row.unavailable).length,
  };
}

/**
 * Adds the judge's nice-to-have findings to each person's assessment under these requirements.
 * Their hard findings and grade stay as they were (P2: one grade until a hard requirement changes).
 * A nice-to-have edit keeps the hard revision, so findings are saved only while the role still
 * holds the nice-to-haves that were read (`preferred`); a read of older words saves nothing.
 */
export async function savePreferenceFindings(
  prisma: Pick<PrismaClient, "$transaction">,
  roleId: string,
  revision: number,
  preferred: readonly { id: string; statement: string }[],
  people: readonly { candidateKey: string; findings: ExaAssessmentEvidence["hardCriteria"] }[],
): Promise<number> {
  if (!people.length) return 0;
  return prisma.$transaction(async (db) => {
    // A role edit moves currentRevisionId on this row; the lock orders this save after it.
    await db.$queryRaw`SELECT id FROM recruiting_roles WHERE id=${roleId} FOR UPDATE`;
    if (JSON.stringify(await rolePreferredCriteria(db, roleId)) !== JSON.stringify(preferred)) return 0;
    const saved = Prisma.sql`a."exaEvidence"`;
    const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
      UPDATE recruiting_assessments a
      SET "exaEvidence" = ${mergePreferences(JSON.stringify(preferred), saved, Prisma.sql`f.findings || ${preferenceList(saved)}`)},
        "updatedAt" = CURRENT_TIMESTAMP
      FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb) AS f("candidateKey" text, findings jsonb)
      WHERE a."roleId"=${roleId} AND a."candidateKey"=f."candidateKey"
        AND a."requirementsRevision"=${revision} AND a."exaEvidence" IS NOT NULL
      RETURNING a."candidateKey"`);
    return rows.length;
  });
}

/**
 * The shown people needing a recheck whom no recheck under the current hard requirements has named
 * yet, whatever its outcome: the system starts each person's recheck once per requirements
 * revision (user card 12-11 12:52: after a hard requirement is added the system re-checks
 * already-shown people itself), so a person the provider could not verify is not paid for again.
 */
export async function shownPeopleToRecheck(
  db: Db,
  scope: { roleId: string; spaceId: string; userId: string },
): Promise<string[]> {
  return (await shownPeopleRecheck(db, scope)).notStarted;
}

/**
 * The shown people needing a recheck, by where their recheck under the current hard requirements
 * stands: not started, running, or finished without current evidence for them (the provider could
 * not verify them; round CP 12-12: Kruit told the recruiter four finished rechecks were "not done").
 */
export async function shownPeopleRecheck(
  db: Db,
  scope: { roleId: string; spaceId: string; userId: string },
): Promise<{ notStarted: string[]; running: string[]; finishedWithoutResult: string[] }> {
  const keys = await shownPeopleNeedingRecheck(db, scope.roleId);
  if (!keys.length) return { notStarted: [], running: [], finishedWithoutResult: [] };
  const { revision } = await roleHardRequirementsSnapshot(db, scope);
  const named = await db.$queryRaw<{ key: string; running: boolean }[]>(Prisma.sql`
    -- A re-check runs until its provider run ends, not only while it is being dispatched (stage
    -- PM14 12-14: five people read as "re-checked without a result" 20 s before it answered).
    -- A saved-profile re-check names its people in each grade save and runs until its end save
    -- (saveJudgedPeople). A stop or the same check's completion notice also proves it ended.
    SELECT k.key, bool_or(e.status='executing' OR EXISTS (SELECT 1 FROM external_effects w
      WHERE w."runId"=e."runId" AND w.kind='work_estimate' AND w.status='running'
        AND w."idempotencyKey"=concat('work_estimate:', bound.b->>'runId'))
      OR (e.result->'recruitingQuickSearch' IS NOT NULL AND r.status<>'cancelled'
        AND NOT EXISTS (SELECT 1 FROM external_effects t
          WHERE t."idempotencyKey"=concat(bound.b->>'creationKey', ':grades:end'))
        AND NOT EXISTS (SELECT 1 FROM conversation_sessions s JOIN session_inputs i ON i."sessionId"=s.id
          WHERE s."threadId"=r."threadId" AND s."botId"=r."botId"
            AND i.payload->>'wakeKey'=concat('recruiting-rejudge:', bound.b->>'creationKey')))) AS running
    FROM external_effects e
    JOIN runs r ON r.id=e."runId" AND r."userId"=${scope.userId}
    CROSS JOIN LATERAL (SELECT COALESCE(e.result->'recruitingSearchBinding',
      e.result #> '{pendingRecruitingSearch,binding}', e.result #> '{recruitingQuickSearch,binding}') AS b) bound
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(bound.b->'candidateKeys')='array' THEN bound.b->'candidateKeys'
        ELSE '[]'::jsonb END) AS k(key)
    WHERE e."spaceId"=${scope.spaceId} AND bound.b->>'roleId'=${scope.roleId}
      AND bound.b->>'requirementsRevision'=${String(revision)}
      AND k.key = ANY(${keys}::text[])
    GROUP BY k.key`);
  const running = new Set(named.filter((row) => row.running).map((row) => row.key));
  const started = new Set(named.map((row) => row.key));
  return {
    notStarted: keys.filter((key) => !started.has(key)),
    running: keys.filter((key) => running.has(key)),
    finishedWithoutResult: keys.filter((key) => started.has(key) && !running.has(key)),
  };
}

export type RecruitingAssessmentWrite = PersonAssessment & { candidateKey: string };

/** A pass that took a person and never answered frees them after this long (a deadlock timeout). */
const CLAIM_TIMEOUT_SECONDS = 300;

/**
 * Saves verdicts and "not checked" marks. Verdicts replace a mark; a mark never replaces verdicts;
 * verdicts replace earlier verdicts for the same revision only on the recruiter's re-check
 * (`replace`). Returns the people whose row was written.
 */
export async function saveRecruitingAssessments(
  db: Db,
  roleId: string,
  items: readonly RecruitingAssessmentWrite[],
  options: { replace?: boolean } = {},
): Promise<string[]> {
  if (!items.length) return [];
  const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
    INSERT INTO "recruiting_assessments" AS a
      ("roleId", "candidateKey", "requirementsRevision", "criteria", "summary", "locationTag")
    VALUES ${Prisma.join(
      items.map(
        (item) =>
          Prisma.sql`(${roleId}, ${item.candidateKey}, ${item.requirementsRevision},
            ${item.criteria ? JSON.stringify(item.criteria) : null}::jsonb, ${item.summary},
            ${item.locationTag})`,
      ),
    )}
    ON CONFLICT ("roleId", "candidateKey", "requirementsRevision") DO UPDATE
    SET "criteria" = EXCLUDED."criteria", "summary" = EXCLUDED."summary",
      "locationTag" = EXCLUDED."locationTag", "updatedAt" = CURRENT_TIMESTAMP
    WHERE a."criteria" IS NULL OR (EXCLUDED."criteria" IS NOT NULL AND ${options.replace === true})
    RETURNING a."candidateKey"`);
  return rows.map((row) => row.candidateKey);
}

/**
 * Takes the people this pass will judge: those with no row for this revision, or whose "not
 * checked" row a pass took longer ago than the timeout. Each is marked with `summary` until judged,
 * so a pass that never answers leaves them honestly not checked. Concurrent passes take each person
 * once (the row's key), so nobody is judged twice.
 */
export async function claimRecruitingAssessments(
  db: Db,
  roleId: string,
  requirementsRevision: number,
  candidateKeys: readonly string[],
  summary: string,
): Promise<string[]> {
  if (!candidateKeys.length) return [];
  const rows = await db.$queryRaw<{ candidateKey: string }[]>(Prisma.sql`
    INSERT INTO "recruiting_assessments" AS a
      ("roleId", "candidateKey", "requirementsRevision", "summary")
    VALUES ${Prisma.join(
      candidateKeys.map(
        (key) => Prisma.sql`(${roleId}, ${key}, ${requirementsRevision}, ${summary})`,
      ),
    )}
    ON CONFLICT ("roleId", "candidateKey", "requirementsRevision") DO UPDATE
    SET "claimedAt" = CURRENT_TIMESTAMP, "summary" = EXCLUDED."summary"
    WHERE a."criteria" IS NULL
      AND a."claimedAt" < CURRENT_TIMESTAMP - make_interval(secs => ${CLAIM_TIMEOUT_SECONDS})
    RETURNING a."candidateKey"`);
  return rows.map((row) => row.candidateKey);
}

/** Earlier materialized findings did not retain whether their native source covered the
 * person or one finding. Re-read those receipts once per distinct effect in this result set. */
export async function historicalExaEvidence(
  db: Db,
  rows: readonly {
    roleId: string;
    candidateKey: string | null;
    requirementsRevision: number;
    exaEvidence: unknown;
  }[],
) {
  const replayed = new Map<unknown, ExaAssessmentEvidence | null>();
  const missing = rows.flatMap((row) => {
    const evidence = row.exaEvidence as ExaAssessmentEvidence | null;
    return row.candidateKey &&
      evidence?.sourceEffectId &&
      Array.isArray(evidence.hardCriteria) &&
      evidence.hardCriteria.some((finding) =>
        !Array.isArray(finding.sources) || finding.verificationIssue === "unattributed_source",
      )
      ? [{ ...row, candidateKey: row.candidateKey, evidence }]
      : [];
  });
  if (!missing.length) return replayed;
  const receipts = await db.$queryRaw<{ id: string; receipt: unknown }[]>(Prisma.sql`
    SELECT e.id, envelope.receipt FROM external_effects e
      JOIN runs n ON n.id=e."runId" AND n."spaceId"=e."spaceId"
      CROSS JOIN LATERAL (SELECT coalesce(e.result->'providerResult', e.result) AS receipt) envelope
      JOIN recruiting_roles r ON r.id=envelope.receipt #>> '{recruitingSearchBinding,roleId}'
        AND r."spaceId"=e."spaceId" AND r."userId"=n."userId"
      WHERE e.status='completed' AND e."recruitingExaSource"
        AND e.id IN (${Prisma.join([...new Set(missing.map((x) => x.evidence.sourceEffectId))])})
  `);
  const byEffect = new Map<
    string,
    { binding: ExaRunBinding; people: Map<string, ExaAssessmentEvidence> }
  >();
  for (const { id, receipt } of receipts) {
    const binding = ExaRunBinding.safeParse(
      (receipt as { recruitingSearchBinding?: unknown } | null)?.recruitingSearchBinding,
    );
    if (binding.success)
      byEffect.set(id, {
        binding: binding.data,
        people: exaAssessments(mcpObject(receipt), binding.data, id),
      });
  }
  for (const row of missing) {
    // A historical assertion without its bound native receipt has no verified source.
    replayed.set(row.exaEvidence, null);
    const receipt = byEffect.get(row.evidence.sourceEffectId);
    if (!receipt) continue;
    const { binding } = receipt;
    if (
      binding.roleId !== row.roleId ||
      binding.requirementsRevision !== row.requirementsRevision ||
      binding.runId !== row.evidence.runId ||
      binding.creationKey !== row.evidence.creationKey ||
      binding.requestId !== row.evidence.requestId
    )
      continue;
    const evidence = receipt.people.get(row.candidateKey);
    if (evidence) replayed.set(row.exaEvidence, evidence);
  }
  return replayed;
}

/**
 * Each person's assessment on the role: their verdicts on the latest revision they were judged on,
 * else their latest "not checked" mark. Optionally only the people named.
 */
export async function readRecruitingAssessments(
  db: Pick<PrismaClient, "recruitingAssessment" | "$queryRaw">,
  roleId: string,
  candidateKeys?: readonly string[],
): Promise<Map<string, PersonAssessment>> {
  return (await readRecruitingAssessmentPage(db, roleId, candidateKeys)).assessments;
}

/** Both report fields and current evidence come from the same batched read for these people. */
export async function readRecruitingAssessmentPage(
  db: Pick<PrismaClient, "recruitingAssessment" | "$queryRaw">,
  roleId: string,
  candidateKeys?: readonly string[],
) {
  const assessments = new Map<string, PersonAssessment>();
  const evidenceByKey = new Map<string, unknown>();
  if (candidateKeys && !candidateKeys.length)
    return { assessments, evidenceByKey, hardCriteria: [] };
  const rows = await db.recruitingAssessment.findMany({
    where: { roleId, ...(candidateKeys ? { candidateKey: { in: [...candidateKeys] } } : {}) },
    orderBy: { requirementsRevision: "desc" },
    select: {
      candidateKey: true,
      exaEvidence: true,
      requirementsRevision: true,
      criteria: true,
      summary: true,
      locationTag: true,
    },
  });
  const current = rows.some(row => row.exaEvidence) ? await roleSearchRevision(db, { roleId }) : null;
  const preferred = preferredCriteriaForRevision(current?.criteria, current?.preferences);
  const replayed = await historicalExaEvidence(
    db,
    rows
      .filter((row) => row.requirementsRevision === current?.revision)
      .map((row) => ({ ...row, roleId })),
  );
  for (const { candidateKey, criteria, exaEvidence: stored, ...row } of rows) {
    let exaEvidence = replayed.has(stored) ? replayed.get(stored) : stored;
    // A replay reconstructs hard evidence only. Later preference reads belong to the saved row.
    const saved = (stored as ExaAssessmentEvidence | null)?.preferredCriteria;
    if (exaEvidence && Array.isArray(saved)) {
      const { preferredCriteria: _, ...hard } = exaEvidence as ExaAssessmentEvidence;
      const valid = saved.filter(f => preferred.some(p => p.id === f.id && p.statement === f.statement));
      exaEvidence = valid.length ? { ...hard, preferredCriteria: valid } : hard;
    }
    if (exaEvidence) {
      const active = row.requirementsRevision === current?.revision;
      if (active) evidenceByKey.set(candidateKey, exaEvidence);
      const previous = assessments.get(candidateKey);
      if (!active && previous?.sourceUrls !== undefined) continue;
      const evidence = exaEvidence as ExaAssessmentEvidence;
      const labels = { confirmed: "Met", insufficient: "Unknown", contradicted: "Gap" };
      const levels = { confirmed: "strong", insufficient: "silent", contradicted: "opposite" };
      const methods = new Map(current?.hardCriteria.map((criterion) => [criterion.id, criterion]));
      const findings = evidence.hardCriteria.map((f) => {
        const criterion = methods.get(f.id) ?? f;
        const verificationReason = pendingVerificationReason(criterion, f);
        // A spoken-language requirement the language check met is met here as it is in the
        // count; the search's own word stays in providerStatus.
        const languageMet =
          !verificationReason &&
          f.status !== "contradicted" &&
          (criterion.verificationMethod === "spoken_language" ||
            f.verificationMethod === "spoken_language") &&
          languageCheckMeets(f);
        const status = verificationReason ? "insufficient" : languageMet ? "confirmed" : f.status;
        return {
          ...f,
          ...(languageMet && f.status !== "confirmed"
            ? { providerStatus: f.providerStatus ?? f.status }
            : {}),
          status,
          level: levels[status],
          ...(verificationReason
            ? { pendingReason: verificationReason }
            : status === "insufficient"
              ? { pendingReason: pendingExaFindingReason(f.statement, f) }
              : {}),
        };
      });
      const summary = !active
        ? "Not checked - requirements have changed"
        : findings.length
          ? findings
              .map((f) => f.pendingReason ?? `${labels[f.status]} - ${f.statement}`)
              .join("\n")
          : evidence.sourceUrls.length
            ? "No explicit hard requirements"
            : "Not checked - no cited source";
      const niceToHaves =
        active && Array.isArray(evidence.preferredCriteria) && evidence.preferredCriteria.length
          ? evidence.preferredCriteria
              .map((f) =>
                f.verificationIssue === "read_failed"
                  ? `Check unavailable - ${f.statement}`
                  : f.verificationIssue === "missing_evidence"
                    ? `Not checked - ${f.statement}`
                    : `${labels[f.status]} - ${f.statement}${f.evidence ? `: “${f.evidence}”` : ""}`,
              )
              .join("\n")
          : undefined;
      assessments.set(candidateKey, {
        ...row,
        summary,
        ...(niceToHaves ? { niceToHaves } : {}),
        criteria: active ? findings : null,
        sourceUrls: active ? evidence.sourceUrls : [],
        ...(row.summary || previous?.summary
          ? { historicalSummary: row.summary || previous?.summary }
          : {}),
      });
      continue;
    }
    const assessment = { ...row, criteria: Array.isArray(criteria) ? criteria : null };
    const kept = assessments.get(candidateKey);
    if (!kept || (kept.sourceUrls === undefined && !kept.criteria && assessment.criteria))
      assessments.set(candidateKey, assessment);
  }
  return { assessments, evidenceByKey, hardCriteria: current?.hardCriteria ?? [] };
}

/** An assessment as the person's report lines in Results. */
export function recruitingAssessmentFields(assessment: PersonAssessment | undefined) {
  if (!assessment) return [];
  // These levels come from the saved judge result. The display summary is also
  // returned verbatim so clients can quote or export the original assessment.
  const checks = assessment.criteria?.flatMap((raw) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("statement" in raw) ||
      typeof raw.statement !== "string" ||
      !("level" in raw) ||
      typeof raw.level !== "string"
    )
      return [];
    if ("avoid" in raw && raw.avoid && raw.level !== "opposite") return [];
    const place =
      "place" in raw && typeof raw.place === "string" ? ` (${raw.place.replaceAll("_", " ")})` : "";
    const languageCheck =
      "languageCheck" in raw
        ? RecruitingLanguageEvidence.safeParse(raw.languageCheck).data
        : undefined;
    return [
      {
        label: raw.statement.replace(/\s*\n\s*/g, " ") + place,
        level: raw.level,
        ...("status" in raw && typeof raw.status === "string"
          ? { evidenceStatus: raw.status }
          : {}),
        ...("pendingReason" in raw && typeof raw.pendingReason === "string"
          ? { pendingReason: raw.pendingReason }
          : {}),
        ...("providerStatus" in raw && typeof raw.providerStatus === "string"
          ? { providerStatus: raw.providerStatus }
          : {}),
        ...("verificationIssue" in raw && typeof raw.verificationIssue === "string"
          ? { verificationIssue: raw.verificationIssue }
          : {}),
        ...(languageCheck ? { languageCheck } : {}),
        evidence: "evidence" in raw && typeof raw.evidence === "string" ? raw.evidence : "",
        ...("sources" in raw && Array.isArray(raw.sources) ? { sources: raw.sources } : {}),
        ...("sourceUrls" in raw && Array.isArray(raw.sourceUrls)
          ? { sourceUrls: raw.sourceUrls.filter((url): url is string => typeof url === "string") }
          : {}),
      },
    ];
  });
  // Null criteria is the database's explicit unfinished/unchecked state.
  const retained: Pick<RecruitingCandidateReport["fields"][number], "structuredValue"> =
    !assessment.criteria
      ? { structuredValue: { assessmentChecked: false } }
      : checks?.length
        ? { structuredValue: { requirementChecks: checks } }
        : {};
  return [
    ...(assessment.summary
      ? [
          {
            label: "Requirements assessment",
            value: assessment.summary,
            sourceUrls: assessment.sourceUrls ?? [],
            ...retained,
            structuredValue: {
              ...(retained.structuredValue as Record<string, unknown> | undefined),
              assessor: assessment.sourceUrls !== undefined ? "exa" : "jev",
              requirementsRevision: assessment.requirementsRevision,
            },
          },
        ]
      : []),
    ...(assessment.niceToHaves
      ? [{ label: "Nice-to-haves", value: assessment.niceToHaves, sourceUrls: assessment.sourceUrls ?? [] }]
      : []),
    ...(assessment.historicalSummary
      ? [
          {
            label: "Earlier profile assessment",
            value: assessment.historicalSummary,
            sourceUrls: [],
            structuredValue: { assessor: "jev" },
          },
        ]
      : []),
    ...(assessment.locationTag
      ? [{ label: "Location tag", value: assessment.locationTag, sourceUrls: [] }]
      : []),
  ];
}

/** Read reports and current requirement evidence for one authorized candidate directory page. */
export async function readRecruitingCandidateReports(
  tx: Pick<
    Prisma.TransactionClient,
    "$queryRaw" | "recruitingAssessment" | "recruitingCandidateOccurrence"
  >,
  roleId: string,
  candidates: readonly {
    candidateKey: string;
    sourcePageId: string | null;
    sourceRowIndex: number | null;
  }[],
) {
  const sourceOccurrences = candidates.flatMap((row) =>
    row.sourcePageId && row.sourceRowIndex !== null
      ? [{ pageId: row.sourcePageId, rowIndex: row.sourceRowIndex }]
      : [],
  );
  const reports = new Map(
    (sourceOccurrences.length
      ? await tx.recruitingCandidateOccurrence.findMany({
          where: { roleId, OR: sourceOccurrences },
          select: { pageId: true, rowIndex: true, report: true },
        })
      : []
    ).flatMap((row) => {
      const report = RecruitingCandidateReportSchema.safeParse(row.report);
      return report.success ? [[`${row.pageId}:${row.rowIndex}`, report.data] as const] : [];
    }),
  );
  const { assessments, evidenceByKey, hardCriteria } = await readRecruitingAssessmentPage(
    tx,
    roleId,
    candidates.map((row) => row.candidateKey),
  );
  for (const row of candidates) {
    if (!row.sourcePageId || row.sourceRowIndex === null) continue;
    const at = `${row.sourcePageId}:${row.sourceRowIndex}` as const;
    const report = reports.get(at);
    const lines = recruitingAssessmentFields(assessments.get(row.candidateKey));
    if (report && lines.length)
      reports.set(at, { ...report, fields: [...report.fields, ...lines] });
  }
  return { reports, evidenceByKey, hardCriteria };
}

export type {
  ExaAssessmentEvidence,
  ExaFindingStatus,
  ExaVerificationIssue,
} from "@rakazo/contracts";

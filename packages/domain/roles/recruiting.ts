import { registerStageRoleContacts } from "./recruiting-stage-contacts.js";
import { roleSearchClause, roleSearches, selectRoleSearch } from "../search/recruiting-role-searches.js";
import { readRoleReport } from "./role-report.js";
import {
  type DecisionPerson,
  candidateConsideration,
  candidateDecisionTarget,
  persistRoleDecisionPeople,
  readRoleDecisionPeople,
  setCandidateDecisionInTransaction,
} from "./recruiting-role-decisions.js";
export { readRoleDecisionPeople } from "./recruiting-role-decisions.js";
import {
  roleDirectoryMembershipSql,
  readRoleMailContacts,
  type RoleMailContact,
  readRoleMailContactAliases,
} from "../mail/recruiting-role-mail-contacts.js";
import {
  candidateCrmIdentities,
  candidateMatchesText,
} from "../candidates/recruiting-candidate-identities.js";
export {
  listRecruitingRoleCandidateIdentities,
  readRecruitingSubsetPopulation,
} from "../candidates/recruiting-candidate-identities.js";

export {
  attachedCrmTarget,
  calibrationRoundView,
  candidateProfilePages,
  crmBindingReceipt,
  crmSourceSync,
  requireRole as requireRecruitingRoleForRead,
  requireRole as requireRecruitingRoleForEdit,
  requireThread as requireRecruitingThreadForEdit,
  reviseRoleInTransaction as reviseRecruitingRoleInTransaction,
  roleSnapshot as recruitingRoleSnapshot,
};

import { createHash, randomUUID } from "node:crypto";
import type { AdapterContext, MemoryCommitRequest } from "../ports/index.js";
import type {
  Actor,
  ListRecruitingCandidateSourcesInput as CandidateSourcesInput,
  ListRecruitingCandidateSourcesOutput as CandidateSourcesOutput,
  ListRecruitingCandidatesInput as CandidatesInput,
  ListRecruitingCandidatesOutput as CandidatesOutput,
  CreateRecruitingRoleInput as CreateRoleInput,
  RecruitingProfileActivityInput as ProfileActivityInput,
  RecordRecruitingProfileViewInput as ProfileViewInput,
  RecruitingArtifactRef,
  RecruitingCalibrationRound,
  RecruitingCandidateFeedbackSelection,
  RecruitingCriterionExpression,
  RecruitingCrmCandidateSync,
  RecruitingCrmImportInput,
  RecruitingCrmRoleReference,
  RecruitingCrmTarget,
  RecruitingFeedbackInput,
  RecruitingFeedbackRecord,
  RecruitingHumanIntent,
  RecruitingReadPayload,
  RecruitingReplyTarget,
  RecruitingResearchToolInput,
  RecruitingRole,
  RecruitingRoleRevision,
  RecruitingRoleToolInput,
  RecruitingSourceRef,
  ReviseRecruitingRoleInput as ReviseRoleInput,
  SetRecruitingCandidateShortlistInput as ShortlistInput,
  SetRecruitingCandidateShortlistOutput as ShortlistOutput,
} from "@rakazo/contracts";
import {
  CreateRecruitingRoleInput,
  EditRecruitingCriteriaInput,
  EMPTY_RECRUITING_ROLE_IDEALS,
  RecruitingRoleIdealsSchema,
  EffectApprovalAnsweredPayloadSchema,
  GROUP_MEMBER_MIN,
  ListRecruitingCandidateSourcesInput,
  ListRecruitingCandidateSourcesOutput,
  ListRecruitingCandidatesInput,
  ListRecruitingCandidatesOutput,
  ListRecruitingFeedbackInput,
  ListRecruitingFeedbackOutput,
  MessageBlock as MessageBlockSchema,
  ProductEventSchema,
  RecordRecruitingProfileViewInput,
  RecruitingCandidateFeedbackSelectionSchema,
  RecruitingCandidateSelectionSchema,
  RecruitingCrmBindingInputSchema,
  RecruitingCrmImportArgsSchema,
  RecruitingCrmImportInputSchema,
  RecruitingCrmRoleReferenceSchema,
  RecruitingCrmTargetSchema,
  RecruitingFeedbackChoiceSchema,
  RecruitingFeedbackInputSchema,
  RecruitingFeedbackRecordSchema,
  RecruitingHumanIntentSchema,
  RecruitingMaterialReadPayloadSchema,
  RecruitingProfileActivityInput,
  RecruitingProfileViewedPayloadSchema,
  RecruitingReplyTargetSchema,
  RecruitingResearchSavedObservationSchema,
  RecruitingResearchToolInputSchema,
  RecruitingRoleRevisionSchema,
  RecruitingRoleSchema,
  RecruitingRoleToolInputSchema,
  RecruitingSavedProfileSchema,
  RecruitingShortlistToolInputSchema,
  RecruitingShortlistToolResultSchema,
  RecruitingSourceRefSchema,
  RecruitingStoredGradesRequestSchema,
  RestorePreviousRecruitingCriteriaInput,
  ReviseRecruitingRoleInput,
  recruitingCandidateRanking,
  SetRecruitingCandidateShortlistInput,
} from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  boundDirectApprovalRequest,
  catalogApprovalDetails,
  catalogApprovalRequest,
  deriveRecruitingCrmImportStatus,
  extractRecruitingCrmTarget,
  isAutomationRunTrigger,
  normalizeRecruitingCandidateRow,
  parseRecruitingCrmImportReceipt,
  projectRecruitingCandidateReport,
  RecruitingPlaybookValidationError,
  recruitingCalibrationIdentity,
  recruitingLinkedinPersonKey,
  validateRecruitingBrief,
} from "@rakazo/core";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { getLogger } from "@rakazo/logging";
import { accountPlan, requirePlanRoom } from "../accounts/account-plans.js";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { starredCandidateClause } from "../candidates/recruiting-candidate-focus.js";
import { appendEventInTransaction } from "../conversations/events.js";
import { createGroupInTransaction } from "../conversations/groups.js";
import type { SourceMessage } from "@rakazo/db";
import {
  createThreadMessageInTransaction,
  humanMessageInclude,
  isNativeHumanMessage,
  nativeRecruiterDeliveryKey,
  roleSourceNonce,
  absorbedRecruiterMessages,
  loadRunHumanSources,
} from "@rakazo/db";
import {
  carryUnchangedExaEvidence,
  type ExaAssessmentEvidence,
  readRecruitingAssessments,
  readRecruitingCandidateReports,
  recruitingAssessmentFields,
  releaseRecruitingDiscovery,
  saveExaAssessments,
} from "../search/recruiting-assessments.js";
import {
  applyRecruitingSearchInstruction,
  budgetProposalRole,
  proposeRecruitingSearchBudget,
} from "../search/recruiting-budget-grant.js";
import {
  approveLatestCalibrationRound,
  recordCalibrationRejection,
  replayCalibrationRejection,
} from "../search/recruiting-calibration-feedback.js";
import { carryCriteriaEdit } from "./recruiting-criteria-merge.js";
import {
  RecruitingCalibrationRoundError,
  RecruitingConflictError,
  RecruitingSourceCheckError,
  staleRoleRevision,
} from "./recruiting-errors.js";
import { listRoom, requestPresentationPeople } from "../search/recruiting-request-ownership.js";
import { recordFirstGrades, recordRecruitingVerdict } from "../candidates/recruiting-person-record.js";
import type { RoleRequestFacts } from "../search/recruiting-request-progress.js";
import { requestPeople } from "../search/recruiting-request-count.js";
import {
  assignQualifiedRequestPeople,
  continueChangedRoleDiscovery,
  continueRoleDiscovery,
  currentCandidateQualification,
  readCalibrationRejection,
  roleRequestFacts,
} from "../search/recruiting-request-progress.js";
import {
  listRecruitingSavedProfiles,
  mergeRecruitingProfileFacts,
  withCompanyFacts,
} from "../candidates/recruiting-saved-profiles.js";
import { readRecruiterVerdicts } from "../search/recruiting-search-quality.js";
import {
  canSaveTerminalResult,
  type ObservedTerminalRequest,
  settlePublishedTerminal,
} from "./recruiting-terminal-delivery.js";
import { findRoleCampaign, roleCampaignKey } from "@rakazo/db";
import { IsolationError, ownAccountDisplayName, scoped } from "@rakazo/db";

export {
  RecruitingCalibrationRoundError,
  RecruitingConflictError,
  RecruitingSourceCheckError,
} from "./recruiting-errors.js";

import {
  gradeShown,
  originalExaGradesSql,
  readOriginalExaGrades,
  SEARCH_MATCH_TIERS,
} from "../search/recruiting-exa-grades.js";
import { withTransactionRetry } from "@rakazo/db";

type Tx = Prisma.TransactionClient;
type RoleSnapshot = {
  role: RecruitingRole;
  revision: RecruitingRoleRevision;
};

const TRANSACTION_SCOPE = Symbol.for("prisma.client.transaction.scope_context");
const transactionReads = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * A read that cannot change inside one transaction (ownership, immutable rows), loaded once per
 * interactive transaction instead of once per helper. Outside a transaction it always loads, so
 * nothing is remembered across requests.
 */
function onceInTransaction<T>(tx: Tx, key: string, load: () => Promise<T>): Promise<T> {
  if (typeof (tx as unknown as Record<symbol, unknown>)[TRANSACTION_SCOPE] !== "object")
    return load();
  let reads = transactionReads.get(tx);
  if (!reads) {
    reads = new Map();
    transactionReads.set(tx, reads);
  }
  const known = reads.get(key);
  if (known) return known as Promise<T>;
  const loading = load();
  reads.set(key, loading);
  loading.catch(() => reads.delete(key));
  return loading;
}

/** Drop a remembered row after this transaction writes it. */
function forgetInTransaction(tx: Tx, key: string) {
  transactionReads.get(tx)?.delete(key);
}

async function requireThread(tx: Tx, actor: Actor, threadId: string) {
  const thread = scoped(
    actor,
    await onceInTransaction(tx, `thread:${actor.spaceId}:${actor.userId}:${threadId}`, () =>
      tx.thread.findFirst({
        where: { id: threadId, spaceId: actor.spaceId, userId: actor.userId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          groupId: true,
          externalConversationId: true,
          activeRecruitingRoleId: true,
        },
      }),
    ),
  );
  await onceInTransaction(tx, `thread-owner:${actor.spaceId}:${actor.userId}:${threadId}`, () =>
    requireThreadOwner(tx, actor, thread),
  );
  return { ...thread };
}

async function requireThreadOwner(
  tx: Tx,
  actor: Actor,
  thread: { botId: string | null; groupId: string | null; externalConversationId: string | null },
) {
  if (thread.botId)
    scoped(
      actor,
      await tx.bot.findFirst({
        where: { id: thread.botId, spaceId: actor.spaceId, userId: actor.userId },
        select: { spaceId: true, userId: true },
      }),
    );
  else if (thread.groupId)
    scoped(
      actor,
      await tx.chatGroup.findFirst({
        where: { id: thread.groupId, spaceId: actor.spaceId, userId: actor.userId },
        select: { spaceId: true, userId: true },
      }),
    );
  else if (thread.externalConversationId) {
    const conversation = scoped(
      actor,
      await tx.externalConversation.findFirst({
        where: { id: thread.externalConversationId, spaceId: actor.spaceId, userId: actor.userId },
        select: { spaceId: true, userId: true, bot: { select: { spaceId: true, userId: true } } },
      }),
    );
    scoped(actor, conversation.bot);
  } else throw new IsolationError();
}

/** The role pointer changed on this thread: later reads in the transaction see the new value. */
function forgetThread(tx: Tx, actor: Actor, threadId: string, roleId?: string | null) {
  const key = `thread:${actor.spaceId}:${actor.userId}:${threadId}`;
  const known = transactionReads.get(tx)?.get(key) as
    | Promise<{ activeRecruitingRoleId: string | null } | null>
    | undefined;
  if (!known || roleId === undefined) return forgetInTransaction(tx, key);
  transactionReads.get(tx)?.set(
    key,
    known.then((thread) => (thread ? { ...thread, activeRecruitingRoleId: roleId } : thread)),
  );
}

async function recordRecruitingChange(
  tx: Tx,
  actor: Actor,
  thread: Awaited<ReturnType<typeof requireThread>>,
  roleId: string | null,
) {
  await appendEventInTransaction(tx, {
    spaceId: actor.spaceId,
    threadId: thread.id,
    botId: thread.botId ?? thread.id,
    type: "recruiting.changed",
    payload: { roleId },
  });
}

async function requireRole(
  tx: Tx,
  actor: Actor,
  roleId: string,
  lock = false,
  thread?: Awaited<ReturnType<typeof requireThread>>,
) {
  if (lock) {
    // One existing row lock orders role revisions and candidate assessment CAS writes. The role's
    // conversation is locked first, the order every event append takes (it updates the
    // conversation row): locking the role first deadlocked against live runs (staging 11-26).
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = (SELECT "sourceThreadId" FROM "recruiting_roles" WHERE "id" = ${roleId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}) AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "recruiting_roles" WHERE "id" = ${roleId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
  }
  const role = scoped(
    actor,
    await tx.recruitingRole.findFirst({
      where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    }),
  );
  if (role.sourceThreadId === thread?.id) scoped(actor, thread);
  else await requireThread(tx, actor, role.sourceThreadId);
  return role;
}

async function requireRun(
  tx: Tx,
  actor: Actor,
  runId: string,
  authorizedThread?: Awaited<ReturnType<typeof requireThread>>,
) {
  // A run's owner, thread and bot never change.
  const run = scoped(
    actor,
    await onceInTransaction(tx, `run:${actor.spaceId}:${actor.userId}:${runId}`, () =>
      tx.run.findFirst({
        where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          threadId: true,
          botId: true,
          bot: { select: { spaceId: true, userId: true } },
        },
      }),
    ),
  );
  scoped(actor, run.bot);
  if (run.threadId === authorizedThread?.id) scoped(actor, authorizedThread);
  else await requireThread(tx, actor, run.threadId);
  return run;
}

async function validateArtifact(
  tx: Tx,
  actor: Actor,
  ref: RecruitingArtifactRef,
  context?: {
    run?: Awaited<ReturnType<typeof requireRun>>;
    thread: Awaited<ReturnType<typeof requireThread>>;
  },
) {
  // A saved file's owner, chat and hash never change.
  const artifact = scoped(
    actor,
    await onceInTransaction(tx, `artifact:${actor.spaceId}:${actor.userId}:${ref.artifactId}`, () =>
      tx.artifact.findFirst({
        where: { id: ref.artifactId, spaceId: actor.spaceId, userId: actor.userId },
      }),
    ),
  );
  if (!artifact.groupId && !artifact.botId) throw new IsolationError();
  if (artifact.hash !== ref.sha256)
    throw new RecruitingSourceCheckError(
      ref.artifactId,
      "sha256 is not this file's fingerprint; cite the file as the reader returned it.",
    );
  const run = artifact.runId
    ? artifact.runId === context?.run?.id
      ? scoped(actor, context.run)
      : await requireRun(tx, actor, artifact.runId, context?.thread)
    : null;
  const thread = await onceInTransaction(
    tx,
    `artifact-thread:${actor.spaceId}:${actor.userId}:${ref.artifactId}:${run?.threadId ?? ""}`,
    () =>
      tx.thread.findFirst({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(run ? { id: run.threadId } : {}),
          ...(artifact.groupId
            ? { groupId: artifact.groupId }
            : {
                groupId: null,
                OR: [
                  { botId: artifact.botId },
                  { externalConversation: { botId: artifact.botId! } },
                ],
              }),
        },
        select: { id: true },
      }),
  );
  if (!thread) throw new IsolationError();
  if (context && thread.id === context.thread.id) scoped(actor, context.thread);
  else await requireThread(tx, actor, thread.id);
  return artifact;
}

async function validateSources(
  tx: Tx,
  actor: Actor,
  sources: readonly RecruitingSourceRef[],
  authorizedThread?: Awaited<ReturnType<typeof requireThread>>,
  authorizedRun?: Awaited<ReturnType<typeof requireRun>>,
) {
  const artifacts = new Set<string>();
  const messageIds = new Map<string, string>();
  for (const source of sources) {
    if (source.anchor.kind === "artifact") {
      const key = `${source.anchor.artifact.artifactId}:${source.anchor.artifact.sha256}`;
      if (artifacts.has(key)) continue;
      await validateArtifact(
        tx,
        actor,
        source.anchor.artifact,
        authorizedThread ? { run: authorizedRun, thread: authorizedThread } : undefined,
      );
      artifacts.add(key);
    } else if (!messageIds.has(source.anchor.messageId)) {
      messageIds.set(source.anchor.messageId, source.id);
    }
  }
  if (!messageIds.size) return;
  const ids = [...messageIds.keys()].sort();
  // A message's thread never changes.
  const messages = await onceInTransaction(tx, `message-threads:${ids.join(",")}`, () =>
    tx.message.findMany({ where: { id: { in: ids } }, select: { id: true, threadId: true } }),
  );
  const found = new Set(messages.map((message) => message.id));
  for (const [messageId, sourceId] of messageIds)
    if (!found.has(messageId))
      throw new RecruitingSourceCheckError(
        sourceId,
        `messageId ${JSON.stringify(messageId)} names no message.`,
      );
  for (const threadId of new Set(messages.map((message) => message.threadId)))
    if (threadId === authorizedThread?.id) scoped(actor, authorizedThread);
    else await requireThread(tx, actor, threadId);
}

function definitionSources(definition: Pick<RecruitingRoleRevision, "sourceRefs" | "criteria">) {
  return [
    ...definition.sourceRefs,
    ...definition.criteria.flatMap((criterion) => criterion.sourceRefs),
  ];
}

async function validateDefinition(
  tx: Tx,
  actor: Actor,
  definition: Pick<RecruitingRoleRevision, "sourceRefs" | "criteria">,
  authorizedThread?: Awaited<ReturnType<typeof requireThread>>,
  authorizedRun?: Awaited<ReturnType<typeof requireRun>>,
) {
  return validateSources(tx, actor, definitionSources(definition), authorizedThread, authorizedRun);
}

function definitionData(input: CreateRoleInput | ReviseRoleInput) {
  return {
    brief: input.brief ? (input.brief as Prisma.InputJsonValue) : Prisma.DbNull,
    sourceRefs: input.sourceRefs as Prisma.InputJsonValue,
    criteria: input.criteria as Prisma.InputJsonValue,
    preferences: input.preferences as Prisma.InputJsonValue,
    ideals: (input.ideals ?? EMPTY_RECRUITING_ROLE_IDEALS) as Prisma.InputJsonValue,
    definitionQuestions: input.definitionQuestions as Prisma.InputJsonValue,
  };
}

/** The role and its current revision as saved; its sources were checked when they were written. */
async function roleSnapshot(tx: Tx, role: RecruitingRole): Promise<RoleSnapshot> {
  const row = await tx.recruitingRoleRevision.findFirst({
    where: { id: role.currentRevisionId, roleId: role.id, revision: role.revision },
  });
  return roleSnapshotOf(role, row);
}

/** A role's snapshot from its current revision row, read by the caller. */
export function roleSnapshotOf(
  role: RecruitingRole,
  row: Awaited<ReturnType<Tx["recruitingRoleRevision"]["findFirst"]>>,
): RoleSnapshot {
  if (!row) throw new IsolationError();
  const revision = RecruitingRoleRevisionSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
  });
  const {
    crmBindingEffectId: _crm,
    archivedAt: _archived,
    ...publicRole
  } = role as RecruitingRole & {
    crmBindingEffectId?: string | null;
    archivedAt?: Date | null;
  };
  return { role: RecruitingRoleSchema.parse(publicRole), revision };
}

/**
 * The sidebar names a role by its chat group, which the web client creates with a placeholder
 * ("New role"). Keep the group named after the role: always on creation, and on a title change
 * only while the group still carries the previous title (a hand-renamed group is left alone).
 */
async function syncRoleGroupName(
  tx: Tx,
  actor: Actor,
  thread: { groupId: string | null },
  title: string,
  previousTitle?: string,
) {
  if (!thread.groupId || !title.trim() || title === previousTitle) return;
  await tx.chatGroup.updateMany({
    where: {
      id: thread.groupId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(previousTitle === undefined ? {} : { name: previousTitle }),
    },
    data: { name: title },
  });
}

export async function createRecruitingRole(
  prisma: PrismaClient,
  actor: Actor,
  untrusted: CreateRoleInput,
): Promise<RoleSnapshot> {
  const input = CreateRecruitingRoleInput.parse(untrusted);
  return prisma.$transaction((tx) => createRoleInTransaction(tx, actor, input));
}

async function createRoleInTransaction(tx: Tx, actor: Actor, input: CreateRoleInput) {
  const thread = await requireThread(tx, actor, input.sourceThreadId);
  if (thread.groupId?.startsWith("recruiting-global-"))
    throw new IsolationError(
      "The global conversation stays across all roles; open a new role with delegate_work",
    );
  if (input.brief) validateRecruitingBrief(input.brief, input);
  await validateSources(tx, actor, definitionSources(input), thread);
  const role = await tx.recruitingRole.create({
    data: {
      id: randomUUID(),
      spaceId: actor.spaceId,
      userId: actor.userId,
      sourceThreadId: input.sourceThreadId,
      title: input.title,
      revision: 1,
      currentRevisionId: randomUUID(),
    },
  });
  await registerStageRoleContacts(tx, role.id);
  await tx.recruitingRoleRevision.create({
    data: { id: role.currentRevisionId, roleId: role.id, revision: 1, ...definitionData(input) },
  });
  await tx.thread.update({
    where: { id: input.sourceThreadId },
    data: { activeRecruitingRoleId: role.id },
  });
  forgetThread(tx, actor, input.sourceThreadId, role.id);
  await syncRoleGroupName(tx, actor, thread, input.title);
  await recordRecruitingChange(tx, actor, thread, role.id);
  return roleSnapshot(tx, role);
}

/**
 * A role conversation and its role are one object: every place that opens a role's conversation
 * saves its role (title only, citing the message it was opened from when there is one) and links
 * it, in the transaction that creates the conversation. The role's definition is then saved as
 * its revisions.
 */
export async function openRecruitingRoleInTransaction(
  tx: Tx,
  actor: Actor,
  input: { threadId: string; title: string; messageId?: string },
): Promise<RoleSnapshot> {
  const message = input.messageId
    ? await tx.message.findFirst({ where: { id: input.messageId }, include: humanMessageInclude })
    : null;
  if (input.messageId && !message) throw new IsolationError();
  return createRoleInTransaction(tx, actor, {
    sourceThreadId: input.threadId,
    expectedRevision: 0,
    title: input.title,
    sourceRefs: message ? [humanMessageSource(message)] : [],
    criteria: [],
    preferences: [],
    definitionQuestions: [],
  });
}

export async function bindRecruitingRole(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; roleId: string | null },
): Promise<RoleSnapshot | null> {
  return prisma.$transaction((tx) => bindRoleInTransaction(tx, actor, input));
}

async function bindRoleInTransaction(
  tx: Tx,
  actor: Actor,
  input: { threadId: string; roleId: string | null },
) {
  const thread = await requireThread(tx, actor, input.threadId);
  if (input.roleId && thread.groupId?.startsWith("recruiting-global-"))
    throw new IsolationError(
      "The global conversation stays across all roles; hand one role's work to its team with delegate_work",
    );
  const role = input.roleId ? await requireRole(tx, actor, input.roleId) : null;
  if ((thread.activeRecruitingRoleId ?? null) === (role?.id ?? null))
    return role ? roleSnapshot(tx, role) : null;
  await tx.thread.update({
    where: { id: input.threadId },
    data: { activeRecruitingRoleId: role?.id ?? null },
  });
  forgetThread(tx, actor, input.threadId, role?.id ?? null);
  await recordRecruitingChange(tx, actor, thread, role?.id ?? null);
  return role ? roleSnapshot(tx, role) : null;
}

/**
 * The authorized thread's current role id, without building the role snapshot.
 * Callers that read role data still authorize the role in their own transaction.
 */
export async function getRecruitingWorkspaceRoleId(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string },
): Promise<string | null> {
  return (await requireThread(prisma, actor, input.threadId)).activeRecruitingRoleId;
}

/** Stable native conversation identity; never a provider permission or CRM binding receipt. */
export function recruitingCrmConversationId(
  actor: Pick<Actor, "userId" | "spaceId">,
  reference: RecruitingCrmRoleReference,
): string {
  return `recruiting-crm-${createHash("sha256")
    .update(
      JSON.stringify([
        actor.userId,
        actor.spaceId,
        reference.sourceId,
        reference.organizationId,
        reference.crmRoleId,
      ]),
    )
    .digest("hex")}`;
}

/** Directory identities for owned role conversations, including saved CRM locators from before native binding. */
export async function getRecruitingGroupLinks(
  prisma: Pick<PrismaClient, "$queryRaw">,
  actor: Actor,
  selection: string[] | { archived: boolean },
) {
  type Link = { threadId: string; roleId?: string; crmRoleReference?: RecruitingCrmRoleReference };
  const result = new Map<string, Link>();
  if (Array.isArray(selection) && !selection.length) return result;
  const rows = await prisma.$queryRaw<
    Array<{
      groupId: string;
      threadId: string;
      directoryRoleId: string | null;
      roleId: string | null;
      bindingEffectId: string | null;
      bindingResult: unknown;
      ownerMatches: boolean;
      reference: unknown;
      sourceRevision: number | null;
    }>
  >(Prisma.sql`
    SELECT g.id AS "groupId", t.id AS "threadId",
      CASE WHEN r."sourceThreadId"=t.id AND (r."archivedAt" IS NULL OR g."archivedAt" IS NOT NULL)
        THEN r.id END AS "directoryRoleId", r.id AS "roleId", r."crmBindingEffectId" AS "bindingEffectId",
      e.result AS "bindingResult",
      COALESCE(e.kind='recruiting_crm_target' AND e.status='completed'
        AND er."userId"=${actor.userId} AND er."spaceId"=${actor.spaceId}, false) AS "ownerMatches",
      selected.reference, s.revision AS "sourceRevision"
    FROM chat_groups g JOIN threads t ON t."groupId"=g.id
    LEFT JOIN recruiting_roles r ON r.id=t."activeRecruitingRoleId"
      AND r."userId"=${actor.userId} AND r."spaceId"=${actor.spaceId}
    LEFT JOIN external_effects e ON e.id=r."crmBindingEffectId" AND e."spaceId"=${actor.spaceId}
    LEFT JOIN runs er ON er.id=e."runId"
    LEFT JOIN LATERAL (
      SELECT ev.payload->'crmRoleReference' AS reference FROM events ev
      WHERE ev."threadId"=t.id AND ev."spaceId"=${actor.spaceId}
        AND ev.type='group.created' AND ev.payload->>'groupId'=g.id
      ORDER BY ev.seq, ev.id LIMIT 1
    ) selected ON true
    LEFT JOIN mcp_servers s ON s.id=selected.reference->>'sourceId'
      AND s."userId"=${actor.userId} AND s."spaceId"=${actor.spaceId}
    WHERE g."userId"=${actor.userId} AND g."spaceId"=${actor.spaceId}
      AND t."userId"=${actor.userId} AND t."spaceId"=${actor.spaceId}
      AND ${
        Array.isArray(selection)
          ? Prisma.sql`g.id IN (${Prisma.join(selection)})`
          : Prisma.sql`g."archivedAt" IS ${selection.archived ? Prisma.sql`NOT NULL` : Prisma.sql`NULL`}
            AND (SELECT count(*) FROM chat_group_members m JOIN bots b ON b.id=m."botId"
                 WHERE m."groupId"=g.id AND b."archivedAt" IS NULL) >= ${GROUP_MEMBER_MIN}`
      }
      ORDER BY g.pinned DESC, g."updatedAt" DESC, g.id
  `);
  for (const row of rows) {
    const link: Link = { threadId: row.threadId };
    if (row.directoryRoleId) link.roleId = row.directoryRoleId;
    if (row.bindingEffectId) {
      const saved = row.bindingResult as { roleId?: unknown; target?: unknown } | null;
      const parsed = RecruitingCrmTargetSchema.safeParse(saved?.target);
      if (row.ownerMatches && saved?.roleId === row.roleId && parsed.success) {
        const target = parsed.data;
        link.crmRoleReference = {
          sourceId: target.mcpServerId,
          serverRevision: target.serverRevision,
          organizationId: target.organizationId,
          crmRoleId: target.crmRoleId,
        };
      }
    } else {
      const reference = RecruitingCrmRoleReferenceSchema.safeParse(row.reference);
      if (reference.success && recruitingCrmConversationId(actor, reference.data) === row.groupId)
        // This UI locator follows its source epoch; actual binding proofs above remain unchanged.
        link.crmRoleReference = {
          ...reference.data,
          serverRevision: row.sourceRevision ?? reference.data.serverRevision,
        };
    }
    if (link.roleId || link.crmRoleReference) result.set(row.groupId, link);
  }
  return result;
}

export async function authorizeRecruitingCrmRoleReference(
  tx: Tx,
  actor: Actor,
  threadId: string,
  reference: RecruitingCrmRoleReference,
) {
  const thread = await requireThread(tx, actor, threadId);
  if (!thread.groupId) throw new IsolationError();
  if (recruitingCrmConversationId(actor, reference) === thread.groupId) return;
  const current = (await getRecruitingGroupLinks(tx, actor, [thread.groupId])).get(
    thread.groupId,
  )?.crmRoleReference;
  if (
    !current ||
    current.sourceId !== reference.sourceId ||
    current.organizationId !== reference.organizationId ||
    current.crmRoleId !== reference.crmRoleId
  )
    throw new IsolationError();
}

/** Resolve only a workspace's explicit, authenticated attachment; never a sidebar locator. */
async function attachedCrmTarget(
  tx: Tx,
  actor: Actor,
  roleId: string,
  threadId: string,
): Promise<RecruitingCrmTarget | null> {
  const attachment = await tx.recruitingCrmWorkspaceAttachment.findUnique({ where: { roleId } });
  if (!attachment) return null;
  if (attachment.userId !== actor.userId || attachment.spaceId !== actor.spaceId)
    throw new IsolationError();
  const target = RecruitingCrmTargetSchema.parse(attachment.target);
  if (
    target.mcpServerId !== attachment.mcpServerId ||
    target.serverRevision !== attachment.serverRevision ||
    target.organizationId !== attachment.organizationId ||
    target.crmRoleId !== attachment.crmRoleId
  )
    throw new IsolationError();
  const role = await requireRole(tx, actor, roleId);
  if (role.archivedAt) throw new RecruitingConflictError();
  if (role.crmBindingEffectId) {
    const bound = await crmBindingReceipt(tx, actor, roleId, role.crmBindingEffectId);
    if (
      bound.target.mcpServerId !== target.mcpServerId ||
      bound.target.organizationId !== target.organizationId ||
      bound.target.crmRoleId !== target.crmRoleId
    )
      throw new RecruitingConflictError();
  }
  const thread = await requireThread(tx, actor, threadId);
  const coordinator =
    thread.botId ??
    (thread.groupId
      ? (
          await tx.chatGroupMember.findFirst({
            where: { groupId: thread.groupId },
            orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
            select: { botId: true },
          })
        )?.botId
      : null);
  const server = await tx.mcpServer.findFirst({
    where: {
      id: target.mcpServerId,
      userId: actor.userId,
      spaceId: actor.spaceId,
      enabled: true,
      revision: target.serverRevision,
    },
  });
  const assignment = coordinator
    ? await tx.botMcpServer.findFirst({
        where: {
          botId: coordinator,
          serverId: target.mcpServerId,
          userId: actor.userId,
          spaceId: actor.spaceId,
        },
      })
    : null;
  if (
    !server ||
    !assignment ||
    (!assignment.allowAllTools &&
      (!Array.isArray(assignment.allowedTools) ||
        !assignment.allowedTools.includes("get_crm_role")))
  )
    throw new IsolationError();
  return target;
}

/** Local provenance only: provider operations must still verify current remote membership/permissions. */
export async function getRecruitingWorkspaceCrmTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string },
): Promise<RecruitingCrmTarget | null> {
  return prisma.$transaction(async (tx) => {
    const thread = await requireThread(tx, actor, input.threadId);
    if (!thread.activeRecruitingRoleId) return null;
    const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, false, thread);
    const attached = await attachedCrmTarget(tx, actor, role.id, thread.id);
    if (attached) return attached;
    return role.crmBindingEffectId
      ? (await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId)).target
      : null;
  });
}

type RecruitingCrmSourceMaterial = {
  target: RecruitingCrmTarget;
  observedAt: string;
  text: string;
};

async function workspaceCrmSourceMaterial(
  tx: Tx,
  actor: Actor,
  input: { threadId: string; roleId: string },
): Promise<RecruitingCrmSourceMaterial | null> {
  const thread = await requireThread(tx, actor, input.threadId);
  if (thread.activeRecruitingRoleId !== input.roleId) throw new RecruitingConflictError();
  const target = await attachedCrmTarget(tx, actor, input.roleId, input.threadId);
  if (!target) return null;
  const attachment = await tx.recruitingCrmWorkspaceAttachment.findUniqueOrThrow({
    where: { roleId: input.roleId },
  });
  return {
    target,
    observedAt: attachment.observedAt.toISOString(),
    text: attachment.sourceMaterial,
  };
}

/** Saved provider material is reference data, never a human message or approval. */
export async function getRecruitingWorkspaceCrmSourceMaterial(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; roleId: string },
) {
  return prisma.$transaction((tx) => workspaceCrmSourceMaterial(tx, actor, input), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Called only after the API's authenticated exact-role read, never with a client-supplied title/target. */
export async function openVerifiedRecruitingCrmWorkspace(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    target: RecruitingCrmTarget;
    verifiedBotId: string;
    botIds: string[];
    roleText: string;
  },
): Promise<{ groupId: string; threadId: string; roleId: string }> {
  const target = RecruitingCrmTargetSchema.parse(input.target);
  const reference: RecruitingCrmRoleReference = {
    sourceId: target.mcpServerId,
    serverRevision: target.serverRevision,
    organizationId: target.organizationId,
    crmRoleId: target.crmRoleId,
  };
  const exact = {
    userId: actor.userId,
    spaceId: actor.spaceId,
    mcpServerId: target.mcpServerId,
    organizationId: target.organizationId,
    crmRoleId: target.crmRoleId,
  };
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.userId, actor.spaceId, target.mcpServerId, target.organizationId, target.crmRoleId])}, 3))`;
      const server = await tx.mcpServer.findFirst({
        where: {
          id: target.mcpServerId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          enabled: true,
          revision: target.serverRevision,
        },
      });
      const assignment = await tx.botMcpServer.findFirst({
        where: {
          serverId: target.mcpServerId,
          botId: input.verifiedBotId,
          userId: actor.userId,
          spaceId: actor.spaceId,
        },
      });
      if (
        !server ||
        !assignment ||
        (!assignment.allowAllTools &&
          (!Array.isArray(assignment.allowedTools) ||
            !assignment.allowedTools.includes("get_crm_role")))
      )
        throw new IsolationError();
      const attachment = await tx.recruitingCrmWorkspaceAttachment.findUnique({
        where: { userId_spaceId_mcpServerId_organizationId_crmRoleId: exact },
      });
      const candidates = await tx.recruitingRole.findMany({
        where: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          crmBindingEffect: {
            status: "completed",
            kind: "recruiting_crm_target",
            AND: [
              { result: { path: ["target", "mcpServerId"], equals: target.mcpServerId } },
              { result: { path: ["target", "organizationId"], equals: target.organizationId } },
              { result: { path: ["target", "crmRoleId"], equals: target.crmRoleId } },
            ],
          },
        },
      });
      for (const role of candidates) {
        const proof = await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId!);
        if (
          proof.target.mcpServerId !== target.mcpServerId ||
          proof.target.organizationId !== target.organizationId ||
          proof.target.crmRoleId !== target.crmRoleId
        )
          throw new IsolationError();
      }
      const ids = new Set([
        ...candidates.map((role) => role.id),
        ...(attachment ? [attachment.roleId] : []),
      ]);
      if (ids.size > 1) throw new RecruitingConflictError();
      let roleId = [...ids][0];
      let groupId: string;
      let threadId: string;
      if (roleId) {
        const role = await requireRole(tx, actor, roleId);
        if (role.archivedAt) throw new RecruitingConflictError();
        const thread = await requireThread(tx, actor, role.sourceThreadId);
        if (
          !thread.groupId ||
          (thread.activeRecruitingRoleId && thread.activeRecruitingRoleId !== role.id)
        )
          throw new RecruitingConflictError();
        const group = await tx.chatGroup.findFirst({
          where: {
            id: thread.groupId,
            userId: actor.userId,
            spaceId: actor.spaceId,
            archivedAt: null,
          },
        });
        if (!group) throw new IsolationError();
        groupId = group.id;
        threadId = thread.id;
      } else {
        const group = await createGroupInTransaction(tx, actor, {
          id: recruitingCrmConversationId(actor, reference),
          name: `${target.roleLabel} · ${target.clientLabel}`.slice(0, 80),
          botIds: input.botIds,
          crmRoleReference: reference,
        });
        if (!group.thread) throw new IsolationError();
        groupId = group.id;
        threadId = group.thread.id;
        const thread = await requireThread(tx, actor, threadId);
        // A locator is not a binding. Never overwrite an unrelated or manually created native role.
        if (thread.activeRecruitingRoleId) throw new RecruitingConflictError();
        const snapshot = await openRecruitingRoleInTransaction(tx, actor, {
          threadId,
          title: target.roleLabel,
        });
        roleId = snapshot.role.id;
      }
      const coordinator = await tx.chatGroupMember.findFirst({
        where: { groupId },
        orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
        select: { botId: true },
      });
      if (coordinator?.botId !== input.verifiedBotId) throw new IsolationError();
      const priorAttachment = await tx.recruitingCrmWorkspaceAttachment.findUnique({
        where: { roleId },
      });
      if (
        priorAttachment &&
        (priorAttachment.userId !== exact.userId ||
          priorAttachment.spaceId !== exact.spaceId ||
          priorAttachment.mcpServerId !== exact.mcpServerId ||
          priorAttachment.organizationId !== exact.organizationId ||
          priorAttachment.crmRoleId !== exact.crmRoleId)
      )
        throw new RecruitingConflictError();
      await tx.recruitingCrmWorkspaceAttachment.upsert({
        where: { roleId },
        create: {
          ...exact,
          roleId,
          serverRevision: target.serverRevision,
          target,
          sourceMaterial: input.roleText,
          observedAt: new Date(),
        },
        update: {
          serverRevision: target.serverRevision,
          target,
          sourceMaterial: input.roleText,
          observedAt: new Date(),
        },
      });
      await tx.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: roleId } });
      forgetThread(tx, actor, threadId, roleId);
      return { groupId, threadId, roleId };
    },
    { timeout: 30_000 },
  );
}

/**
 * The role snapshot alone, without the CRM binding receipt reads. Run-start context
 * needs only the role and revision; CRM tools verify their binding at the point of use.
 */
export async function getRecruitingRoleSnapshot(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string },
): Promise<RoleSnapshot | null> {
  return prisma.$transaction(
    async (tx) => {
      const thread = await requireThread(tx, actor, input.threadId);
      if (!thread.activeRecruitingRoleId) return null;
      const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, false, thread);
      return roleSnapshot(tx, role);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/**
 * A role's current saved requirements and preferences, as its role conversation saved them, and
 * the files it cites with the earliest time the role read each one.
 */
export async function readRecruitingRoleCriteria(prisma: PrismaClient, actor: Actor, roleId: string) {
  return prisma.$transaction(
    async (tx) => {
      const { revision } = await roleSnapshot(tx, await requireRole(tx, actor, roleId));
      const read = new Map<string, { artifactId: string; readAt: string }>();
      for (const source of [
        ...revision.sourceRefs,
        ...revision.criteria.flatMap((criterion) => criterion.sourceRefs),
      ]) {
        if (source.anchor.kind !== "artifact" || source.readState !== "read" || !source.readAt)
          continue;
        const { artifactId, sha256 } = source.anchor.artifact;
        const known = read.get(sha256);
        if (!known || source.readAt < known.readAt) read.set(sha256, { artifactId, readAt: source.readAt });
      }
      const files = read.size
        ? await tx.artifact.findMany({
            where: {
              id: { in: [...read.values()].map((file) => file.artifactId) },
              spaceId: actor.spaceId,
              userId: actor.userId,
            },
            select: { id: true, name: true },
          })
        : [];
      const names = new Map(files.map((file) => [file.id, file.name]));
      const materials = [...read.values()].flatMap((file) => {
        const name = names.get(file.artifactId);
        return name ? [{ name, readAt: file.readAt }] : [];
      });
      return {
        revision: revision.revision,
        criteria: revision.criteria.map((criterion) => {
          // The recruiter's own words the role cited for this requirement.
          const said = [
            ...new Set(
              criterion.sourceRefs.flatMap((source) =>
                source.anchor.kind === "message" && source.quote ? [source.quote] : [],
              ),
            ),
          ];
          return {
            priority: criterion.priority,
            statement: criterionStatement(criterion.expression),
            ...(said.length ? { recruiterSaid: said } : {}),
          };
        }),
        preferences: [...revision.preferences],
        ...(materials.length ? { materials } : {}),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

export async function getRecruitingWorkspace(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string },
): Promise<(RoleSnapshot & Pick<CandidatesOutput, "crmTarget">) | null> {
  return prisma.$transaction((tx) => recruitingWorkspaceInTransaction(tx, actor, input.threadId), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

export async function recruitingWorkspaceInTransaction(
  tx: Tx,
  actor: Actor,
  threadId: string,
): Promise<(RoleSnapshot & Pick<CandidatesOutput, "crmTarget">) | null> {
  const thread = await requireThread(tx, actor, threadId);
  if (!thread.activeRecruitingRoleId) return null;
  const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, false, thread);
  const snapshot = await roleSnapshot(tx, role);
  const attached = await attachedCrmTarget(tx, actor, role.id, thread.id);
  const bound = attached
    ? { bindingEffectId: null, target: attached }
    : role.crmBindingEffectId
      ? await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId)
      : null;
  return {
    ...snapshot,
    crmTarget: bound ? { bindingEffectId: bound.bindingEffectId, target: bound.target } : null,
  };
}

export async function reviseRecruitingRole(
  prisma: PrismaClient,
  actor: Actor,
  untrusted: ReviseRoleInput,
): Promise<RoleSnapshot> {
  const input = ReviseRecruitingRoleInput.parse(untrusted);
  return prisma.$transaction(async (tx) => {
    const role = await requireRole(tx, actor, input.roleId, true);
    const thread = await requireThread(tx, actor, role.sourceThreadId);
    return reviseRoleInTransaction(tx, actor, input, role, thread);
  });
}

async function reviseRoleInTransaction(
  tx: Tx,
  actor: Actor,
  input: ReviseRoleInput,
  role: Awaited<ReturnType<typeof requireRole>>,
  authorizedThread?: Awaited<ReturnType<typeof requireThread>>,
) {
  if (role.id !== input.roleId) throw new IsolationError();
  if (role.revision !== input.expectedRevision)
    throw staleRoleRevision(role.revision, input.expectedRevision);
  if (input.brief) validateRecruitingBrief(input.brief, input);
  await validateSources(tx, actor, definitionSources(input), authorizedThread);
  // A version that does not restate the ideals keeps the ones in force.
  const ideals =
    input.ideals ??
    (
      await tx.recruitingRoleRevision.findFirst({
        where: { id: role.currentRevisionId, roleId: role.id },
        select: { ideals: true },
      })
    )?.ideals;
  const revision = await tx.recruitingRoleRevision.create({
    data: {
      roleId: role.id,
      revision: role.revision + 1,
      ...definitionData({ ...input, ideals: RecruitingRoleIdealsSchema.parse(ideals ?? {}) }),
    },
  });
  const { title } = input;
  const changed = await tx.recruitingRole.updateMany({
    where: {
      id: role.id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      revision: input.expectedRevision,
      currentRevisionId: role.currentRevisionId,
    },
    data: {
      title,
      revision: revision.revision,
      currentRevisionId: revision.id,
    },
  });
  if (changed.count !== 1) throw new RecruitingConflictError();
  await carryUnchangedExaEvidence(tx, role.id);
  const sourceThread = authorizedThread ?? (await requireThread(tx, actor, role.sourceThreadId));
  await syncRoleGroupName(tx, actor, sourceThread, title, role.title);
  await recordRecruitingChange(tx, actor, sourceThread, role.id);
  await continueChangedRoleDiscovery(tx, { ...actor, roleId: role.id }, `revision:${revision.id}`);
  return roleSnapshot(tx, {
    ...role,
    title,
    revision: revision.revision,
    currentRevisionId: revision.id,
  });
}

function criterionStatement(
  expression: RecruitingCriterionExpression,
  includeEmployment = false,
): string {
  if (expression.kind === "atom") {
    const rule = includeEmployment ? expression.employmentRule : undefined;
    if (!rule) return expression.statement;
    const cutoff =
      rule.cutoff.kind === "fixed"
        ? `${rule.cutoff.date.year}-${String(rule.cutoff.date.month).padStart(2, "0")}-${String(rule.cutoff.date.day).padStart(2, "0")}`
        : "assessment date";
    return `${expression.statement} (minimum ${rule.minimumMonths} complete calendar months; ${rule.qualificationDefinition}; cutoff: ${cutoff})`;
  }
  if (expression.kind === "not")
    return `NOT (${criterionStatement(expression.item, includeEmployment)})`;
  return `(${expression.items.map((item) => criterionStatement(item, includeEmployment)).join(expression.kind === "all" ? " AND " : " OR ")})`;
}

/**
 * A page edit saved on an older requirements version: carried onto the current version when the
 * requirements it changes did not change since (carryCriteriaEdit), so both saves stay.
 */
async function carryOntoCurrent(
  tx: Tx,
  input: EditRecruitingCriteriaInput,
  current: RecruitingRoleRevision,
  currentRevision: number,
): Promise<EditRecruitingCriteriaInput> {
  const row =
    input.expectedRevision < currentRevision
      ? await tx.recruitingRoleRevision.findFirst({
          where: { roleId: input.roleId, revision: input.expectedRevision },
        })
      : null;
  if (!row) throw staleRoleRevision(currentRevision, input.expectedRevision);
  const base = RecruitingRoleRevisionSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
  });
  const carried = carryCriteriaEdit(input, base, current);
  if ("edit" in carried) return carried.edit;
  throw new RecruitingConflictError(
    `The role is at revision ${currentRevision}; this edit was made on revision ${input.expectedRevision}, and ${carried.bothChanged.join(", ")} changed since then.`,
    currentRevision,
  );
}

/**
 * What a requirement change does to the people a role already has (P3: a change does not stale a
 * grade by itself; a re-check of those people replaces it, and a new or reworded requirement waits
 * for that re-check). Facts only.
 */
export const REQUIREMENT_CHANGE_PEOPLE_FACT =
  "People already found for this role keep their grades and their findings for requirements that did not change until a recheck of them under the new requirements saves new ones; a new or reworded requirement has no finding for them until that recheck.";

/** Human-only edit of existing criteria; native authorship and the role CAS commit together. */
export async function editRecruitingCriteria(
  prisma: PrismaClient,
  actor: Actor,
  raw: unknown,
): Promise<RoleSnapshot> {
  const input = EditRecruitingCriteriaInput.parse(raw);
  const loaded = await getRecruitingWorkspace(prisma, actor, { threadId: input.threadId });
  if (loaded?.role.id !== input.roleId) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${input.threadId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    const thread = await requireThread(tx, actor, input.threadId);
    if (thread.activeRecruitingRoleId !== input.roleId) throw new IsolationError();
    const role = await requireRole(tx, actor, input.roleId, true, thread);
    const { revision } = await roleSnapshot(tx, role);
    const applied =
      role.revision === input.expectedRevision
        ? input
        : await carryOntoCurrent(tx, input, revision, role.revision);
    const changes = applied.criteria.flatMap((edit) => {
      const criterion = revision.criteria.find((item) => item.id === edit.criterionId);
      if (!criterion) throw new RecruitingPlaybookValidationError("Unknown criterion.");
      const atoms = new Map(edit.atoms.map((atom) => [atom.atomId, atom]));
      const originalAtoms = new Map<
        string,
        Extract<RecruitingCriterionExpression, { kind: "atom" }>
      >();
      const updatedAtoms = new Map<
        string,
        Extract<RecruitingCriterionExpression, { kind: "atom" }>
      >();
      const update = (expression: RecruitingCriterionExpression): RecruitingCriterionExpression => {
        if (expression.kind === "atom") {
          originalAtoms.set(expression.id, expression);
          const atom = atoms.get(expression.id);
          if (!atom)
            throw new RecruitingPlaybookValidationError("Include every existing criterion atom.");
          let updated = expression;
          if (expression.employmentRule) {
            if (!("employmentRule" in atom))
              throw new RecruitingPlaybookValidationError(
                "Edit the structured employment rule for this atom.",
              );
            if (
              stableJsonValue(expression.employmentRule) !== stableJsonValue(atom.employmentRule)
            ) {
              const rule = atom.employmentRule;
              const cutoff =
                rule.cutoff.kind === "assessment_date"
                  ? "assessment date"
                  : [
                      String(rule.cutoff.date.year).padStart(4, "0"),
                      String(rule.cutoff.date.month).padStart(2, "0"),
                      String(rule.cutoff.date.day).padStart(2, "0"),
                    ].join("-");
              updated = {
                ...expression,
                employmentRule: rule,
                statement: `At least ${rule.minimumMonths} complete calendar months of ${rule.qualificationDefinition}; cutoff: ${cutoff} (UTC).`,
              };
            }
          } else {
            if ("employmentRule" in atom)
              throw new RecruitingPlaybookValidationError("Cannot change an existing atom kind.");
            if (expression.statement !== atom.statement)
              updated = { ...expression, statement: atom.statement };
          }
          updatedAtoms.set(expression.id, updated);
          return updated;
        }
        return expression.kind === "not"
          ? { ...expression, item: update(expression.item) }
          : { ...expression, items: expression.items.map(update) };
      };
      const expression = update(criterion.expression);
      if (originalAtoms.size !== atoms.size)
        throw new RecruitingPlaybookValidationError("Unknown criterion atom.");
      const changedAtoms = edit.atoms.flatMap((atom) => {
        const original = originalAtoms.get(atom.atomId)!;
        const updated = updatedAtoms.get(atom.atomId)!;
        return stableJsonValue(original) === stableJsonValue(updated)
          ? []
          : [`Requirement: ${original.statement} → ${updated.statement}`];
      });
      const verificationMethod =
        edit.verificationMethod ?? (changedAtoms.length ? undefined : criterion.verificationMethod);
      const methodChanged = verificationMethod !== criterion.verificationMethod;
      return criterion.priority === edit.priority && !changedAtoms.length && !methodChanged
        ? []
        : [
            {
              criterion: { ...criterion, priority: edit.priority, expression, verificationMethod },
              description: [
                ...(edit.verificationMethod && methodChanged
                  ? [`Verification method: ${edit.verificationMethod}`]
                  : []),
                ...(criterion.priority !== edit.priority
                  ? [
                      `Priority: ${criterion.priority === "hard" ? "Required" : "Preferred"} → ${edit.priority === "hard" ? "Required" : "Preferred"}`,
                    ]
                  : []),
                ...(changedAtoms.length
                  ? changedAtoms
                  : [`Criterion: ${criterionStatement(expression)}`]),
              ].join("\n"),
            },
          ];
    });
    if (applied.searchFilters && !revision.brief)
      throw new RecruitingPlaybookValidationError(
        "Prepare a sourced brief before editing search filters.",
      );
    const originalFilters = revision.brief?.searchFilters;
    const filtersById = new Map(originalFilters?.map((filter) => [filter.id, filter]));
    const changedFilter = (filter: NonNullable<typeof applied.searchFilters>[number]) => {
      const original = filtersById.get(filter.id);
      return !original || original.statement !== filter.statement || original.mode !== filter.mode;
    };
    const filtersChanged =
      applied.searchFilters !== undefined &&
      (applied.searchFilters.length !== originalFilters?.length ||
        applied.searchFilters.some(changedFilter));
    if (!changes.length && !filtersChanged) return roleSnapshot(tx, role);
    const changed = new Map(changes.map((change) => [change.criterion.id, change.criterion]));
    const criteria = revision.criteria.map((criterion) => changed.get(criterion.id) ?? criterion);
    // A shared atom ID must still have one definition across all criteria.
    RecruitingRoleRevisionSchema.parse({ ...revision, criteria });
    const text = [
      `Update recruiting requirements for ${role.title} (requirements version ${role.revision} → ${role.revision + 1}):`,
      ...changes.map((change) => change.description),
      ...(filtersChanged
        ? [
            ...applied.searchFilters!.filter(changedFilter).map((filter) => {
              const original = filtersById.get(filter.id);
              return original
                ? `Change search filter (${original.mode}): ${original.statement} → (${filter.mode}): ${filter.statement}`
                : `Add search filter (${filter.mode}): ${filter.statement}`;
            }),
            ...originalFilters!
              .filter((filter) => !applied.searchFilters!.some((next) => next.id === filter.id))
              .map((filter) => `Remove search filter (${filter.mode}): ${filter.statement}`),
          ]
        : []),
      REQUIREMENT_CHANGE_PEOPLE_FACT,
    ].join("\n");
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const source: RecruitingSourceRef = {
      id: randomUUID(),
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: message.id, locator: "blocks[0].text" },
      readState: "read",
      readAt: new Date().toISOString(),
      quote: text,
    };
    return reviseRoleInTransaction(
      tx,
      actor,
      {
        ...revision,
        roleId: role.id,
        expectedRevision: role.revision,
        title: role.title,
        sourceRefs: [...revision.sourceRefs, source],
        criteria: criteria.map((criterion) =>
          changed.has(criterion.id)
            ? { ...criterion, sourceRefs: [...criterion.sourceRefs, source] }
            : criterion,
        ),
        brief: revision.brief
          ? {
              ...revision.brief,
              searchFilters: filtersChanged
                ? applied.searchFilters!.map((filter) =>
                    changedFilter(filter)
                      ? {
                          ...filter,
                          origin: "user_instruction" as const,
                          sourceRefIds: [source.id],
                        }
                      : filtersById.get(filter.id)!,
                  )
                : revision.brief.searchFilters,
              rules: revision.brief.rules.map((rule) =>
                changed.has(rule.criterionId)
                  ? {
                      ...rule,
                      origin: "user_instruction",
                      effect:
                        changed.get(rule.criterionId)!.priority === "hard" ? "reject" : "flag",
                      sourceRefIds: [source.id],
                    }
                  : rule,
              ),
            }
          : revision.brief,
      },
      role,
      thread,
    );
  });
}

/**
 * Human-only return to the previous requirements version: a new revision with that version's
 * requirements, brief and questions (the title stays), recorded as the recruiter's message, as an
 * edit is. Reverting is a new commit, never a rewrite of history (git revert).
 */
export async function restorePreviousRecruitingCriteria(
  prisma: PrismaClient,
  actor: Actor,
  raw: unknown,
): Promise<RoleSnapshot> {
  const input = RestorePreviousRecruitingCriteriaInput.parse(raw);
  const loaded = await getRecruitingWorkspace(prisma, actor, { threadId: input.threadId });
  if (loaded?.role.id !== input.roleId) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${input.threadId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    const thread = await requireThread(tx, actor, input.threadId);
    if (thread.activeRecruitingRoleId !== input.roleId) throw new IsolationError();
    const role = await requireRole(tx, actor, input.roleId, true, thread);
    if (role.revision !== input.expectedRevision)
      throw staleRoleRevision(role.revision, input.expectedRevision);
    const row =
      role.revision > 1
        ? await tx.recruitingRoleRevision.findFirst({
            where: { roleId: role.id, revision: role.revision - 1 },
          })
        : null;
    if (!row)
      throw new RecruitingPlaybookValidationError("This role has no earlier requirements version.");
    const previous = RecruitingRoleRevisionSchema.parse({
      ...row,
      createdAt: row.createdAt.toISOString(),
    });
    const text = [
      `Restore the recruiting requirements of ${role.title} to requirements version ${previous.revision} (requirements version ${role.revision} → ${role.revision + 1}).`,
      REQUIREMENT_CHANGE_PEOPLE_FACT,
    ].join("\n");
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const source: RecruitingSourceRef = {
      id: randomUUID(),
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: message.id, locator: "blocks[0].text" },
      readState: "read",
      readAt: new Date().toISOString(),
      quote: text,
    };
    return reviseRoleInTransaction(
      tx,
      actor,
      {
        roleId: role.id,
        expectedRevision: role.revision,
        title: role.title,
        brief: previous.brief,
        sourceRefs: [...previous.sourceRefs, source],
        criteria: previous.criteria,
        preferences: previous.preferences,
        definitionQuestions: previous.definitionQuestions,
      },
      role,
      thread,
    );
  });
}

export type RecruitingRoleMutationInput = Exclude<RecruitingRoleToolInput, { operation: "read" }>;
type RoleArchiveInput = Extract<
  RecruitingRoleMutationInput,
  { operation: "archive" | "unarchive" }
>;
type RecruitingRoleDefinitionInput = Exclude<
  RecruitingRoleMutationInput,
  { operation: "update" | "archive" | "unarchive" }
>;

/** Reversible hide: CAS on revision, no new revision; the role's people and research stay. */
async function archiveRoleInTransaction(
  tx: Tx,
  actor: Actor,
  input: RoleArchiveInput,
): Promise<{ workspace: RoleSnapshot; changed: boolean }> {
  const role = await requireRole(tx, actor, input.roleId, true);
  if (role.revision !== input.expectedRevision)
    throw staleRoleRevision(role.revision, input.expectedRevision);
  const archiving = input.operation === "archive";
  if (archiving === Boolean(role.archivedAt))
    return { workspace: await roleSnapshot(tx, role), changed: false };
  const changed = await tx.recruitingRole.updateMany({
    where: {
      id: role.id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      revision: input.expectedRevision,
    },
    data: { archivedAt: archiving ? new Date() : null },
  });
  if (changed.count !== 1) throw new RecruitingConflictError();
  // The role's conversation follows, as the page's Archive and Restore do (groups.ts
  // archiveGroup / restoreGroup), so role lists, chat lists and agents read one state. Runs keep
  // going: the asking turn is one of them and ends on its own reply.
  await tx.chatGroup.updateMany({
    where: { thread: { id: role.sourceThreadId }, spaceId: actor.spaceId, userId: actor.userId },
    data: archiving ? { archivedAt: new Date(), pinned: false } : { archivedAt: null },
  });
  return {
    workspace: await roleSnapshot(tx, await requireRole(tx, actor, role.id)),
    changed: true,
  };
}

export async function setRecruitingRoleArchived(
  prisma: PrismaClient,
  actor: Actor,
  untrusted: (RoleArchiveInput extends infer T
    ? T extends unknown
      ? Omit<T, "intent">
      : never
    : never) & {
    intent?: RoleArchiveInput["intent"];
  },
  context?: LiveRunRef & { threadId: string; botId: string },
): Promise<RoleSnapshot> {
  const input = RecruitingRoleToolInputSchema.parse({
    intent: { basis: "direct", quote: "archive" },
    ...untrusted,
  }) as RoleArchiveInput;
  const { workspace } = await prisma.$transaction(async (tx) => {
    if (context) {
      const { run } = await lockLiveRecruitingRun(tx, actor, context.runId);
      if (run.threadId !== context.threadId || run.botId !== context.botId) throw new IsolationError();
    }
    return archiveRoleInTransaction(tx, actor, input);
  });
  return workspace;
}

/** Roles the UI/agent may list; archived roles stay readable by id (requireRole). */
export function listRecruitingRoles(prisma: PrismaClient, actor: Actor) {
  return prisma.recruitingRole.findMany({
    where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    orderBy: { id: "asc" },
  });
}

/** Full revise input: the expected revision with only the supplied fields changed. */
export function mergeRecruitingRoleUpdate(
  current: RoleSnapshot,
  update: Extract<RecruitingRoleMutationInput, { operation: "update" }>,
): Extract<RecruitingRoleDefinitionInput, { operation: "revise" }> {
  const saved = current.revision;
  const removed = new Set(update.criteria?.remove ?? []);
  const upserts = new Map((update.criteria?.upsert ?? []).map((item) => [item.id, item]));
  const criteria = saved.criteria
    .filter((item) => !removed.has(item.id))
    .map((item) => upserts.get(item.id) ?? item);
  for (const item of upserts.values())
    if (!saved.criteria.some((existing) => existing.id === item.id)) criteria.push(item);
  const replaced = new Set((update.sourceRefs ?? []).map((ref) => ref.id));
  // A kept brief follows the criteria this update leaves: a removed requirement loses its rule
  // and an added one gets the rule its own citation implies. Staging 11-27: an update that only
  // added the recruiter's new requirement was refused three times for the missing rule.
  const kept = update.brief === undefined ? saved.brief : undefined;
  const roleSources = [
    ...saved.sourceRefs.filter((ref) => !replaced.has(ref.id)),
    ...(update.sourceRefs ?? []),
  ];
  const held = new Set([
    ...roleSources.map((ref) => ref.id),
    ...criteria.flatMap((item) => item.sourceRefs.map((ref) => ref.id)),
  ]);
  // What a requirement's own citation implies for its rule.
  const cited = (item: (typeof criteria)[number]) => {
    const source = item.sourceRefs.find((ref) => ref.readState === "read");
    return source
      ? {
          origin:
            source.anchor.kind === "message" ? ("user_instruction" as const) : ("jd" as const),
          sourceRefIds: [source.id],
        }
      : null;
  };
  const brief = kept
    ? {
        ...kept,
        rules: [
          ...kept.rules.flatMap((rule) => {
            const item = criteria.find((candidate) => candidate.id === rule.criterionId);
            if (!item) return [];
            // A sibling may still cite the old evidence. Only this requirement's own
            // replaced sources move with it. Independent brief evidence stays in place.
            const previous = upserts.has(item.id)
              ? saved.criteria.find((candidate) => candidate.id === item.id)
              : undefined;
            const retained = rule.sourceRefIds.filter((id) =>
              held.has(id) && (!previous?.sourceRefs.some((ref) => ref.id === id) ||
                item.sourceRefs.some((ref) => ref.id === id)),
            );
            const moved = retained.length < rule.sourceRefIds.length ? cited(item) : null;
            const next = moved
              ? { ...rule, origin: moved.origin, sourceRefIds: [...new Set([...moved.sourceRefIds, ...retained])] }
              : rule;
            // A requirement this update made a must-have rejects from now on.
            return upserts.has(item.id) && item.priority === "hard" && next.origin !== "inferred"
              ? [{ ...next, effect: "reject" as const }]
              : [next];
          }),
          ...criteria.flatMap((item) => {
            const from = cited(item);
            if (!from || kept.rules.some((rule) => rule.criterionId === item.id)) return [];
            return [
              {
                criterionId: item.id,
                ...from,
                effect: item.priority === "hard" ? ("reject" as const) : ("flag" as const),
              },
            ];
          }),
        ],
      }
    : update.brief === undefined
      ? saved.brief
      : update.brief;
  // A kept fact, filter or answer keeps its saved source when the requirement that carried it
  // was removed or changed.
  const stillCited = new Set(
    kept
      ? [
          ...kept.fields.flatMap((field) => field.sourceRefIds),
          ...kept.searchFilters.flatMap((filter) => filter.sourceRefIds),
          ...kept.questions.flatMap((question) => question.answeredBySourceRefId ?? []),
        ]
      : [],
  );
  const carried = saved.criteria
    .flatMap((item) => item.sourceRefs)
    .filter((ref, index, all) => all.findIndex((other) => other.id === ref.id) === index)
    .filter((ref) => stillCited.has(ref.id) && !held.has(ref.id));
  const merged = RecruitingRoleToolInputSchema.parse({
    operation: "revise",
    roleId: update.roleId,
    expectedRevision: update.expectedRevision,
    title: update.title ?? current.role.title,
    brief,
    sourceRefs: [...roleSources, ...carried],
    criteria,
    preferences: update.preferences ?? saved.preferences,
    ideals: update.ideals ?? saved.ideals,
    definitionQuestions: update.definitionQuestions ?? saved.definitionQuestions,
    intent: update.intent,
  });
  if (merged.operation !== "revise") throw new IsolationError();
  return merged;
}
export type RecruitingRoleToolResult = {
  status: "current" | "saved" | "needs_clarification";
  workspace: RoleSnapshot | null;
  source: RecruitingSourceRef | null;
  changed: boolean;
  /** Set when an existing role's requirements were revised: what that does to its people. */
  alreadyFound?: typeof REQUIREMENT_CHANGE_PEOPLE_FACT;
};

async function lockLiveRecruitingRun(tx: Tx, actor: Actor, runId: string, requireRunning = true) {
  // Match native send/steering/stop: lock the thread before its run.
  const lockedThreads = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = (SELECT "threadId" FROM "runs" WHERE "id" = ${runId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}) AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
  );
  if (lockedThreads.length !== 1) throw new IsolationError();
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "runs" WHERE "id" = ${runId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
  );
  const run = scoped(
    actor,
    await tx.run.findFirst({
      where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
      omit: { checkpoint: true },
      include: { bot: { select: { spaceId: true, userId: true } } },
    }),
  );
  scoped(actor, run.bot);
  if ((requireRunning && run.status !== "running") || run.threadId !== lockedThreads[0]!.id)
    throw new IsolationError();
  const thread = await requireThread(tx, actor, run.threadId);
  if (!(await runTargetsRecruitingThread(tx, actor, run, thread))) throw new IsolationError();
  return { run, thread };
}

async function runTargetsRecruitingThread(
  tx: Tx,
  actor: Actor,
  run: { botId: string },
  thread: Awaited<ReturnType<typeof requireThread>>,
): Promise<boolean> {
  if (thread.botId && thread.botId !== run.botId) return false;
  if (
    thread.groupId &&
    !(await tx.chatGroupMember.findFirst({ where: { groupId: thread.groupId, botId: run.botId } }))
  )
    return false;
  if (
    thread.externalConversationId &&
    !(await tx.externalConversation.findFirst({
      where: {
        id: thread.externalConversationId,
        botId: run.botId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    }))
  )
    return false;
  return true;
}

/** A message in a thread with its human-author fields; messages are not edited in these transactions. */
function threadMessage(tx: Tx, id: string, threadId: string) {
  return onceInTransaction(tx, `message:${threadId}:${id}`, () =>
    tx.message.findFirst({ where: { id, threadId }, include: humanMessageInclude }),
  );
}

async function requireRunSource(
  tx: Tx,
  actor: Actor,
  run: { id: string; botId: string; threadId: string; sourceMessageId: string | null },
  sourceMessageId: string | null,
) {
  if (sourceMessageId === null && run.sourceMessageId !== null) throw new IsolationError();
  const source =
    sourceMessageId === null ? null : await threadMessage(tx, sourceMessageId, run.threadId);
  if (sourceMessageId !== null && !source) throw new IsolationError();
  const answers = [
    ...(await loadRunHumanSources(tx, actor, run)).answers,
    ...(await absorbedRecruiterMessages(tx, run)),
  ];
  const hint =
    source ??
    answers.reduce<SourceMessage | null>(
      (latest, answer) => (!latest || answer.seq > latest.seq ? answer : latest),
      null,
    );
  // Admit the supplied runtime hint before resolving a resumed run's newer answer.
  if (
    !hint ||
    (hint.id !== run.sourceMessageId && !answers.some((answer) => answer.id === hint.id))
  )
    throw new IsolationError();
  return { source: hint, answers };
}

/**
 * The message a decision on people or a round cites: the newest recruiter answer the run holds
 * (a card's answer is the paused call's result), else the run's own message. The runtime's hint
 * must be one of those; who wrote the cited message is recorded, never re-proved.
 */
async function citedRunSource(
  tx: Tx,
  actor: Actor,
  run: { id: string; botId: string; threadId: string; sourceMessageId: string | null },
  sourceMessageId: string | null,
): Promise<{ source: RecruitingSourceRef; message: SourceMessage }> {
  const { source: hint, answers } = await requireRunSource(tx, actor, run, sourceMessageId);
  const latest = answers.reduce(
    (current, answer) => (answer.seq > current.seq ? answer : current),
    hint,
  );
  return { source: humanMessageSource(latest), message: latest };
}

/** A message as a source: where it is, never what it says. */
function humanMessageSource(message: SourceMessage): RecruitingSourceRef {
  const text = (message.blocks as { kind: string }[]).findIndex((block) => block.kind === "text");
  return {
    id: `human-message:${message.id}`,
    kind: "original_material",
    anchor: {
      kind: "message",
      messageId: message.id,
      locator: text < 0 ? "blocks[0]" : `blocks[${text}].text`,
    },
    readState: "read",
    readAt: new Date().toISOString(),
  };
}

/**
 * The provenance of a save (a role, a round's direction, reviews of people, a preference): the
 * message the runtime names for this call, else the run's own, in the run's conversation. A
 * structured fact recorded with the save; it never refuses a save over who wrote it.
 */
async function runProvenance(
  tx: Tx,
  run: { threadId: string; sourceMessageId: string | null },
  sourceMessageId: string | null,
): Promise<{ source: RecruitingSourceRef; message: SourceMessage } | null> {
  const id = sourceMessageId ?? run.sourceMessageId;
  if (!id) return null;
  const message = await threadMessage(tx, id, run.threadId);
  if (!message) throw new IsolationError();
  return { source: humanMessageSource(message), message };
}

function verifiedFeedbackChoice(
  message: SourceMessage,
  roleId: string | undefined,
  revision: number | undefined,
  candidateKeys: readonly string[] | undefined,
) {
  const block = MessageBlockSchema.array()
    .parse(message.blocks)
    .find((item) => item.kind === "text" && item.recruitingFeedback);
  if (block?.kind !== "text" || !block.recruitingFeedback) return undefined;
  const selected = block.recruitingFeedback;
  if (
    selected.roleId !== roleId ||
    selected.expectedRoleRevision !== revision ||
    candidateKeys?.length !== selected.candidateKeys.length ||
    !candidateKeys.every((key) => selected.candidateKeys.includes(key))
  )
    throw new IsolationError();
  return selected.choice;
}

async function requireCandidateConsideration(
  tx: Tx,
  actor: Actor,
  roleId: string,
  candidateKey: string,
) {
  const [candidate] = await readRoleDecisionPeople(tx, actor, roleId, [candidateKey]);
  if (!candidate) throw new IsolationError();
  const state = candidateConsideration(actor, candidate.consideration);
  if (state?.operation === "hold" || state?.operation === "pass")
    throw new RecruitingConflictError(
      state.operation === "hold"
        ? "Candidate is on hold for this role"
        : "Candidate is not being pursued for this role",
    );
}

export async function authorizeRecruitingCandidateSelection(
  tx: Tx,
  actor: Actor,
  threadId: string,
  untrusted: unknown,
) {
  const { roleId, candidateKeys } = RecruitingCandidateSelectionSchema.parse(untrusted);
  const thread = await requireThread(tx, actor, threadId);
  if (thread.activeRecruitingRoleId !== roleId) throw new IsolationError();
  await requireRole(tx, actor, roleId, false, thread);
  const people = await readRoleDecisionPeople(tx, actor, roleId, candidateKeys);
  if (new Set(people.map(person => person.stateKey)).size !== candidateKeys.length)
    throw new IsolationError();
}

export async function authorizeRecruitingFeedbackMessage(
  tx: Tx,
  actor: Actor,
  threadId: string,
  untrusted: unknown,
  messageId?: string,
) {
  const selected = RecruitingCandidateFeedbackSelectionSchema.parse(untrusted);
  const thread = await requireThread(tx, actor, threadId);
  if (thread.activeRecruitingRoleId !== selected.roleId) throw new IsolationError();
  const role = await requireRole(tx, actor, selected.roleId, true);
  if (
    role.revision !== selected.expectedRoleRevision ||
    role.currentRevisionId !== selected.roleRevisionId
  )
    throw new RecruitingConflictError();
  if (selected.choice === "hold" || selected.choice === "pass" || selected.choice === "resume") {
    const message = messageId
      ? await tx.message.findFirst({
          where: { id: messageId, threadId },
          include: humanMessageInclude,
        })
      : null;
    if (
      !message ||
      !isNativeHumanMessage(message) ||
      verifiedFeedbackChoice(message, role.id, role.revision, selected.candidateKeys) !==
        selected.choice
    )
      throw new IsolationError();
    const block = MessageBlockSchema.array()
      .parse(message.blocks)
      .find((item) => item.kind === "text" && item.recruitingFeedback);
    if (block?.kind !== "text") throw new IsolationError();
    await setCandidateDecisionInTransaction(
      tx,
      actor,
      role.id,
      selected.candidateKeys,
      selected.candidateRevisions!,
      selected.choice,
      message,
      block.text,
    );
    return;
  }
  const candidates = await tx.recruitingCandidate.findMany({
    where: { roleId: role.id, candidateKey: { in: selected.candidateKeys } },
    select: { candidateKey: true },
  });
  if (candidates.length !== selected.candidateKeys.length) throw new IsolationError();
  if (selected.choice === "good_example" || selected.choice === "not_fit") {
    await recordRecruitingVerdict(tx, actor, {
      roleId: role.id,
      candidateKeys: selected.candidateKeys,
      fit: selected.choice,
      messageId: messageId ?? null,
    });
    if (selected.choice === "not_fit")
      await continueChangedRoleDiscovery(
        tx,
        { ...actor, roleId: role.id },
        `decision:${messageId}`,
      );
  }
}

export async function readRecruitingFeedbackContext(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    runId: string;
    sourceMessageId: string | null;
    intent: RecruitingHumanIntent;
    roleId?: string;
    expectedRoleRevision?: number;
    sourceRefs: readonly RecruitingSourceRef[];
    candidateKeys?: readonly string[];
  },
): Promise<{
  source: RecruitingSourceRef;
  workspace: RoleSnapshot | null;
  threadId: string;
  botId: string;
  choice?: RecruitingCandidateFeedbackSelection["choice"];
}> {
  return prisma.$transaction(async (tx) => {
    // The agent's reading of the recruiter's next-round instruction is taken as given: a quote that
    // is not verbatim no longer refuses the round (no-blocks audit 12-20).
    const { message: _message, ...result } = await feedbackContextInTransaction(tx, actor, input);
    return result;
  });
}

async function feedbackContextInTransaction(
  tx: Tx,
  actor: Actor,
  input: Parameters<typeof readRecruitingFeedbackContext>[2],
  authorized?: Awaited<ReturnType<typeof lockLiveRecruitingRun>>,
) {
  const intent = RecruitingHumanIntentSchema.parse(input.intent);
  const sourceRefs = RecruitingSourceRefSchema.array().parse(input.sourceRefs);
  const { run, thread } = authorized ?? (await lockLiveRecruitingRun(tx, actor, input.runId));
  const cited = await citedRunSource(tx, actor, run, input.sourceMessageId);
  if (!cited) throw new IsolationError();
  const { source, message } = cited;
  const workspace = thread.activeRecruitingRoleId
    ? await roleSnapshot(tx, await requireRole(tx, actor, thread.activeRecruitingRoleId, true))
    : null;
  if (input.roleId !== undefined || input.expectedRoleRevision !== undefined) {
    if (
      !input.roleId ||
      input.expectedRoleRevision === undefined ||
      workspace?.role.id !== input.roleId
    )
      throw new IsolationError();
    if (workspace.role.revision !== input.expectedRoleRevision)
      throw staleRoleRevision(workspace.role.revision, input.expectedRoleRevision);
  }
  await validateSources(tx, actor, sourceRefs);
  if (input.candidateKeys) {
    if (
      !workspace ||
      !input.candidateKeys.length ||
      new Set(input.candidateKeys).size !== input.candidateKeys.length
    )
      throw new IsolationError();
    const candidates = await readRoleDecisionPeople(
      tx,
      actor,
      workspace.role.id,
      input.candidateKeys,
    );
    if (candidates.length !== input.candidateKeys.length) throw new IsolationError();
  }
  let choice: RecruitingCandidateFeedbackSelection["choice"] | undefined;
  if (intent.basis === "direct") {
    choice = verifiedFeedbackChoice(
      message,
      input.roleId,
      input.expectedRoleRevision,
      input.candidateKeys,
    );
  }
  return {
    source,
    message,
    workspace,
    threadId: run.threadId,
    botId: run.botId,
    ...(choice ? { choice } : {}),
  };
}

type NativeCandidateDecisionContext = LiveRunRef & {
  threadId: string;
  botId: string;
  sourceMessageId: string | null;
};

async function nativeCandidateDecisionContext(
  tx: Tx,
  actor: Actor,
  trusted: NativeCandidateDecisionContext,
  input: Extract<RecruitingFeedbackInput, { target: "candidate" }>,
  authorized?: Awaited<ReturnType<typeof lockLiveRecruitingRun>>,
) {
  const current = authorized ?? (await lockLiveRecruitingRun(tx, actor, trusted.runId));
  if (current.run.threadId !== trusted.threadId || current.run.botId !== trusted.botId)
    throw new IsolationError();
  requireLiveRun(current.run);
  const context = await feedbackContextInTransaction(
    tx,
    actor,
    { ...input, runId: trusted.runId, sourceMessageId: trusted.sourceMessageId },
    current,
  );
  if (!context.workspace || (context.choice && context.choice !== input.operation))
    throw new IsolationError();
  return { ...context, workspace: context.workspace };
}

export async function prepareNativeRecruitingCandidateDecision(
  prisma: PrismaClient,
  actor: Actor,
  trusted: NativeCandidateDecisionContext,
  raw: unknown,
) {
  const input = RecruitingFeedbackInputSchema.parse(raw);
  if (
    input.target !== "candidate" ||
    input.operation === "review" ||
    input.intent.basis !== "direct"
  )
    throw new IsolationError();
  const operation = input.operation;
  return prisma.$transaction(async (tx) => {
    const context = await nativeCandidateDecisionContext(tx, actor, trusted, input);
    const { candidates } = await candidateDecisionTarget(
      tx,
      actor,
      input.roleId,
      input.candidateKeys,
      input.candidateRevisions!,
      operation,
      context.message,
      true,
    );
    const profiles = await candidateProfiles(tx, actor, input.roleId, candidates);
    if (profiles.some((profile) => !profile.name?.trim()) || !context.workspace.role.title.trim())
      throw new IsolationError();
    return {
      candidateNames: profiles.map((profile) => profile.name!),
      roleTitle: context.workspace.role.title,
      operation,
    };
  });
}

async function lockNativeFeedbackEffect(
  tx: Tx,
  actor: Actor,
  trusted: NativeCandidateDecisionContext & { effectId: string },
  input: RecruitingFeedbackInput,
) {
  const authorized = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
  const { run } = authorized;
  if (run.threadId !== trusted.threadId || run.botId !== trusted.botId) throw new IsolationError();
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR UPDATE`,
  );
  const effect = await tx.externalEffect.findFirst({
    where: {
      id: trusted.effectId,
      spaceId: actor.spaceId,
      runId: run.id,
      kind: "recruiting_feedback",
    },
  });
  if (!effect || stableJsonValue(effect.request) !== stableJsonValue(input))
    throw new IsolationError();
  return { authorized, run, effect };
}

export async function executeNativeRecruitingCandidateDecision(
  prisma: PrismaClient,
  actor: Actor,
  trusted: NativeCandidateDecisionContext & { effectId: string; effectRequest: unknown },
  raw: unknown,
) {
  const input = RecruitingFeedbackInputSchema.parse(raw);
  if (
    input.target !== "candidate" ||
    input.operation === "review" ||
    input.intent.basis !== "direct" ||
    stableJsonValue(input) !== stableJsonValue(trusted.effectRequest)
  )
    throw new IsolationError();
  const decision = input.operation;
  return prisma.$transaction(async (tx) => {
    const { authorized, run, effect } = await lockNativeFeedbackEffect(tx, actor, trusted, input);
    if (effect.status === "completed") {
      const result = effect.result as {
        status?: unknown;
        feedback?: unknown;
        source?: unknown;
        workspace?: { role?: unknown; revision?: unknown };
        choice?: unknown;
      } | null;
      if (
        !result ||
        !["recorded", "already_recorded"].includes(String(result.status)) ||
        stableJsonValue(RecruitingFeedbackInputSchema.parse(result.feedback)) !==
          stableJsonValue(input)
      )
        throw new IsolationError();
      const workspace = {
        role: RecruitingRoleSchema.parse(result.workspace?.role),
        revision: RecruitingRoleRevisionSchema.parse(result.workspace?.revision),
      };
      if (workspace.role.id !== input.roleId) throw new IsolationError();
      return {
        feedback: input,
        source: RecruitingSourceRefSchema.parse(result.source),
        workspace,
        status: result.status as "recorded" | "already_recorded",
        ...(result.choice ? { choice: RecruitingFeedbackChoiceSchema.parse(result.choice) } : {}),
      };
    }
    if (effect.status !== "executing") throw new IsolationError();
    const context = await nativeCandidateDecisionContext(tx, actor, trusted, input, authorized);
    const status = await setCandidateDecisionInTransaction(
      tx,
      actor,
      input.roleId,
      input.candidateKeys,
      input.candidateRevisions!,
      decision,
      context.message,
      input.intent.quote,
      true,
      "removeFromRole" in input && input.removeFromRole === true,
    );
    const result = {
      feedback: input,
      source: context.source,
      workspace: context.workspace,
      status,
      ...(context.choice ? { choice: context.choice } : {}),
    };
    const completed = await tx.externalEffect.updateMany({
      where: {
        id: effect.id,
        spaceId: actor.spaceId,
        runId: run.id,
        status: "executing",
        run: {
          status: "running",
        },
      },
      data: { status: "completed", result: result as unknown as Prisma.InputJsonValue },
    });
    if (completed.count !== 1) throw new IsolationError();
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.recorded",
      payload: { effectId: effect.id, tool: "recruiting_feedback", result },
    });
    return result;
  });
}

export async function listRecruitingFeedback(
  prisma: PrismaClient,
  actor: Actor,
  untrusted: { roleId: string; candidateKey?: string; limit?: number; before?: string },
): Promise<{ feedback: RecruitingFeedbackRecord[]; nextCursor: string | null }> {
  const input = ListRecruitingFeedbackInput.parse(untrusted);
  return prisma.$transaction(async (tx) => {
    const role = await requireRole(tx, actor, input.roleId);
    const where: Prisma.ExternalEffectWhereInput = {
      spaceId: actor.spaceId,
      kind: "recruiting_feedback",
      status: "completed",
      run: { userId: actor.userId, spaceId: actor.spaceId },
      AND: [
        { request: { path: ["roleId"], equals: input.roleId } },
        { result: { path: ["status"], equals: "recorded" } },
        ...(input.candidateKey
          ? [{ request: { path: ["candidateKeys"], array_contains: [input.candidateKey] } }]
          : []),
      ],
    };
    const messageWhere: Prisma.MessageWhereInput = {
      role: "user",
      botId: null,
      externalTranscriptFor: null,
      thread: { spaceId: actor.spaceId, userId: actor.userId },
      blocks: {
        array_contains: [
          {
            kind: "text",
            recruitingFeedback: {
              roleId: input.roleId,
              ...(input.candidateKey ? { candidateKeys: [input.candidateKey] } : {}),
            },
          },
        ],
      },
    };
    const before = input.before
      ? ((await tx.message.findFirst({ where: { ...messageWhere, id: input.before } })) ??
        (await tx.externalEffect.findFirst({ where: { ...where, id: input.before } })))
      : null;
    if (input.before && !before) throw new IsolationError();
    const cutoff = before
      ? {
          OR: [
            { createdAt: { lt: before.createdAt } },
            { createdAt: before.createdAt, id: { lt: before.id } },
          ],
        }
      : {};
    const rows = await tx.externalEffect.findMany({
      where: { ...where, ...cutoff },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: input.limit + 1,
    });
    const native = await tx.message.findMany({
      where: { ...messageWhere, ...cutoff },
      include: humanMessageInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: input.limit + 1,
    });
    const feedback: RecruitingFeedbackRecord[] = [];
    // Feedback history is context for the next step: a record that can't be verified is left out,
    // never a reason to fail the read (and with it every later run on the role).
    for (const message of native) {
      if (!isNativeHumanMessage(message)) continue;
      const blocks = MessageBlockSchema.array().parse(message.blocks);
      const index = blocks.findIndex(
        (item) => item.kind === "text" && item.recruitingFeedback?.roleId === role.id,
      );
      const block = blocks[index];
      if (block?.kind !== "text" || !block.recruitingFeedback) continue;
      const selected = block.recruitingFeedback;
      if (input.candidateKey && !selected.candidateKeys.includes(input.candidateKey)) continue;
      feedback.push(
        RecruitingFeedbackRecordSchema.parse({
          id: message.id,
          createdAt: message.createdAt.toISOString(),
          roleRevisionId: selected.roleRevisionId,
          choice: selected.choice,
          feedback: {
            target: "candidate",
            operation: ["hold", "pass", "resume"].includes(selected.choice)
              ? selected.choice
              : "review",
            ...(selected.candidateRevisions
              ? { candidateRevisions: selected.candidateRevisions }
              : {}),
            roleId: role.id,
            expectedRoleRevision: selected.expectedRoleRevision,
            candidateKeys: selected.candidateKeys,
            summary: selected.choice,
            intent: { basis: "direct", quote: block.text },
            sourceRefs: [],
          },
          source: {
            id: `human-message:${message.id}`,
            kind: "original_material",
            anchor: { kind: "message", messageId: message.id, locator: `blocks[${index}].text` },
            quote: block.text,
            readState: "read",
            readAt: message.createdAt.toISOString(),
          },
        }),
      );
    }
    const nativeIds = new Set(feedback.map((record) => record.id));
    for (const row of rows) {
      const result = row.result as {
        feedback?: unknown;
        source?: unknown;
        workspace?: { revision?: { id?: unknown } };
        choice?: unknown;
      } | null;
      const parsed = RecruitingFeedbackRecordSchema.safeParse({
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        roleRevisionId: result?.workspace?.revision?.id,
        feedback: result?.feedback,
        source: result?.source,
        ...(result?.choice ? { choice: result.choice } : {}),
      });
      const request = RecruitingFeedbackInputSchema.safeParse(row.request);
      if (!parsed.success || !request.success) continue;
      const record = parsed.data;
      if (
        (record.feedback.target !== "candidate" && record.feedback.target !== "round") ||
        record.feedback.roleId !== input.roleId ||
        stableJsonValue(record.feedback) !== stableJsonValue(request.data) ||
        record.feedback.intent.basis !== "direct" ||
        record.source.anchor.kind !== "message"
      )
        continue;
      if (nativeIds.has(record.source.anchor.messageId)) continue;
      feedback.push(record);
    }
    const sourceIds = [
      ...new Set(
        feedback.flatMap((record) =>
          record.source.anchor.kind === "message" && !nativeIds.has(record.source.anchor.messageId)
            ? [record.source.anchor.messageId]
            : [],
        ),
      ),
    ];
    const messages = sourceIds.length
      ? await tx.message.findMany({
          where: {
            id: {
              in: sourceIds,
            },
          },
          include: humanMessageInclude,
        })
      : [];
    const byId = new Map([...native, ...messages].map((message) => [message.id, message]));
    const authorizedThreads = new Set([role.sourceThreadId]);
    const verified = new Set<string>();
    for (const record of feedback) {
      const human =
        record.source.anchor.kind === "message"
          ? byId.get(record.source.anchor.messageId)
          : undefined;
      // Chat deletion removes navigable proof, not the independent candidate consideration.
      if (!human || !isNativeHumanMessage(human)) continue;
      if (!authorizedThreads.has(human.threadId)) {
        const visible = await requireThread(tx, actor, human.threadId).then(
          () => true,
          () => false,
        );
        if (!visible) continue;
        authorizedThreads.add(human.threadId);
      }
      if (
        (record.feedback.target !== "candidate" && record.feedback.target !== "round") ||
        record.choice !==
          verifiedFeedbackChoice(
            human,
            record.feedback.roleId,
            record.feedback.expectedRoleRevision,
            record.feedback.target === "candidate" ? record.feedback.candidateKeys : undefined,
          )
      )
        continue;
      verified.add(record.id);
    }
    feedback.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    );
    const page = feedback.slice(0, input.limit);
    return ListRecruitingFeedbackOutput.parse({
      feedback: page.filter((record) => verified.has(record.id)),
      nextCursor: feedback.length > input.limit ? page.at(-1)!.id : null,
    });
  });
}

/**
 * A memory save a run makes belongs to that run: its run and thread, its own bot for agent memory
 * and its own group for conversation memory. A save outside a run (the API, an import) keeps its
 * own authenticated boundary.
 */
export async function authorizeRunMemoryCommit(
  tx: Tx,
  request: MemoryCommitRequest,
  context: AdapterContext,
): Promise<void> {
  if (!context.runId) return;
  const actor: Actor = {
    spaceId: context.spaceId,
    userId: context.userId,
    email: "",
    isDeploymentOwner: false,
  };
  const { run, thread } = await lockLiveRecruitingRun(tx, actor, context.runId);
  if (
    request.sourceRunId !== run.id ||
    request.sourceThreadId !== run.threadId ||
    (context.botId !== undefined && context.botId !== run.botId) ||
    (request.scope === "bot" && request.botId !== run.botId) ||
    (request.scope === "group" &&
      (request.botId !== undefined || !thread.groupId || request.groupId !== thread.groupId))
  )
    throw new IsolationError();
}

/** Runtime-only receipt identity. Direct human API writes keep their own authenticated boundary. */
export type RecruitingRoleMutationContext = {
  runId: string;
  threadId: string;
  botId: string;
  sourceMessageId: string | null;
  effectId: string;
  effectRequest: unknown;
};

/**
 * What a completed role save keeps in its effect row: the outcome and which role revision it
 * saved. The role itself lives in its own record.
 */
type RoleSaveReceipt = Pick<RecruitingRoleToolResult, "status" | "changed" | "source"> & {
  roleId: string | null;
  roleRevisionId: string | null;
};

function roleSaveReceipt(value: unknown): RoleSaveReceipt {
  const saved = value as Partial<RoleSaveReceipt> | null;
  if (
    !saved ||
    typeof saved !== "object" ||
    Object.keys(saved).sort().join() !== "changed,roleId,roleRevisionId,source,status" ||
    (saved.status !== "saved" && saved.status !== "needs_clarification") ||
    typeof saved.changed !== "boolean" ||
    (saved.roleId === null) !== (saved.roleRevisionId === null) ||
    (saved.roleId !== null &&
      (typeof saved.roleId !== "string" || typeof saved.roleRevisionId !== "string"))
  )
    throw new IsolationError();
  return {
    status: saved.status,
    changed: saved.changed,
    source: saved.source === null ? null : RecruitingSourceRefSchema.parse(saved.source),
    roleId: saved.roleId,
    roleRevisionId: saved.roleRevisionId,
  } as RoleSaveReceipt;
}

export async function executeRecruitingRoleMutation(
  prisma: PrismaClient,
  actor: Actor,
  context: RecruitingRoleMutationContext,
  untrusted: RecruitingRoleMutationInput,
): Promise<RecruitingRoleToolResult> {
  const input = RecruitingRoleToolInputSchema.parse(untrusted);
  if (
    input.operation === "read" ||
    stableJsonValue(input) !==
      stableJsonValue(RecruitingRoleToolInputSchema.parse(context.effectRequest))
  )
    throw new IsolationError();
  // A partial update is merged onto its expected revision first; the locked transaction below
  // still rejects it if that revision is no longer current.
  const archiveInput =
    input.operation === "archive" || input.operation === "unarchive" ? input : undefined;
  let definitionInput: RecruitingRoleDefinitionInput | undefined =
    input.operation === "update" || input.operation === "archive" || input.operation === "unarchive"
      ? undefined
      : input;
  if (input.operation === "update") {
    const current = await prisma.$transaction((tx) =>
      requireRole(tx, actor, input.roleId).then((role) => roleSnapshot(tx, role)),
    );
    if (current.role.revision === input.expectedRevision)
      definitionInput = mergeRecruitingRoleUpdate(current, input);
  }
  const transactionAt = Date.now();
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, context.runId, false);
    if (run.threadId !== context.threadId || run.botId !== context.botId)
      throw new IsolationError();
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${context.effectId} FOR UPDATE`,
    );
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: context.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_role",
      },
    });
    if (!effect || stableJsonValue(effect.request) !== stableJsonValue(context.effectRequest))
      throw new IsolationError();
    if (effect.status === "completed") {
      const saved = roleSaveReceipt(effect.result);
      const { status, changed, source, roleId, roleRevisionId } = saved;
      if (
        source &&
        (source.anchor.kind !== "message" ||
          !(await threadMessage(tx, source.anchor.messageId, run.threadId)))
      )
        throw new IsolationError();
      // The role is read from its own record; the receipt only names the revision it saved.
      let workspace: RoleSnapshot | null = null;
      if (roleId) {
        const role = await requireRole(tx, actor, roleId);
        const row = await tx.recruitingRoleRevision.findFirst({
          where: { id: roleRevisionId!, roleId: role.id },
        });
        if (row?.roleId !== role.id) throw new IsolationError();
        if (
          status === "saved" &&
          input.operation !== "bind" &&
          (role.id !== input.roleId ||
            row.revision !== input.expectedRevision + (archiveInput ? 0 : 1))
        )
          throw new IsolationError();
        workspace = await roleSnapshot(tx, role);
      }
      if (status === "saved" && (input.operation === "bind" ? roleId !== input.roleId : !roleId))
        throw new IsolationError();
      return { status, workspace, source, changed };
    }
    requireLiveRun(run);
    if (effect.status !== "executing") throw new IsolationError();
    // Every role save is record keeping: it cites the run's provenance and is never refused over
    // who wrote it. The expected revision, the run, the thread and the effect row still apply.
    const humanSource = (await runProvenance(tx, run, context.sourceMessageId))?.source ?? null;
    const currentRole = thread.activeRecruitingRoleId
      ? await requireRole(tx, actor, thread.activeRecruitingRoleId, true, thread)
      : null;
    const current = currentRole ? await roleSnapshot(tx, currentRole) : null;
    if (!definitionInput && !archiveInput)
      throw input.operation === "update" && current?.role.id === input.roleId
        ? staleRoleRevision(current.role.revision, input.expectedRevision)
        : new RecruitingConflictError();
    if (definitionInput?.operation === "revise") {
      if (current?.role.id !== definitionInput.roleId) throw new IsolationError();
      if (current.role.revision !== definitionInput.expectedRevision)
        throw staleRoleRevision(current.role.revision, definitionInput.expectedRevision);
    }
    let result: RecruitingRoleToolResult;
    if (input.intent.basis === "inferred")
      result = {
        status: "needs_clarification",
        workspace: current,
        source: humanSource,
        changed: false,
      };
    else if (archiveInput)
      result = {
        status: "saved",
        source: humanSource,
        ...(await archiveRoleInTransaction(tx, actor, archiveInput)),
      };
    else {
      let workspace: RoleSnapshot | null;
      if (!definitionInput) {
        throw new RecruitingConflictError();
      } else if (definitionInput.operation === "bind") {
        workspace = await bindRoleInTransaction(tx, actor, {
          threadId: run.threadId,
          roleId: definitionInput.roleId,
        });
      } else {
        const definition = {
          title: definitionInput.title,
          brief: definitionInput.brief,
          sourceRefs: [
            ...definitionInput.sourceRefs.filter((ref) => ref.id !== humanSource?.id),
            ...(humanSource ? [humanSource] : []),
          ],
          criteria: definitionInput.criteria,
          preferences: definitionInput.preferences,
          ideals: definitionInput.ideals,
          definitionQuestions: definitionInput.definitionQuestions,
        };
        workspace = await reviseRoleInTransaction(
          tx,
          actor,
          ReviseRecruitingRoleInput.parse({
            ...definition,
            roleId: definitionInput.roleId,
            expectedRevision: definitionInput.expectedRevision,
          }),
          currentRole!,
          thread,
        );
      }
      result = {
        status: "saved",
        workspace,
        source: humanSource,
        changed:
          input.operation !== "bind" || current?.role.id !== (workspace?.role.id ?? undefined),
        ...(definitionInput?.operation === "revise"
          ? { alreadyFound: REQUIREMENT_CHANGE_PEOPLE_FACT }
          : {}),
      };
    }
    const receipt: RoleSaveReceipt = {
      status: result.status,
      changed: result.changed,
      source: result.source,
      roleId: result.workspace?.role.id ?? null,
      roleRevisionId: result.workspace?.revision.id ?? null,
    };
    const completed = await tx.externalEffect.updateMany({
      where: {
        id: effect.id,
        spaceId: actor.spaceId,
        runId: run.id,
        status: "executing",
        run: {
          status: "running",
        },
      },
      data: { status: "completed", result: receipt as unknown as Prisma.InputJsonValue },
    });
    if (completed.count !== 1) throw new IsolationError();
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: thread.id,
      botId: run.botId,
      runId: run.id,
      type: "effect.recorded",
      payload: {
        effectId: effect.id,
        tool: "recruiting_role",
        operation: input.operation,
        status: receipt.status,
        changed: receipt.changed,
        roleId: receipt.roleId,
        roleRevisionId: receipt.roleRevisionId,
      },
    });
    getLogger().info("recruiting.role.mutation.timing", {
      runId: context.runId,
      operation: input.operation,
      transactionMs: Date.now() - transactionAt,
    });
    return result;
  });
}

export type RecruitingResearchArtifactInput = {
  name: string;
  mimeType: string;
  size: number;
  hash: string;
  storageKey: string;
  clientNonce: string;
  /** A server-owned working copy, hidden from the recruiter's Files. */
  internal?: boolean;
};

type LooseRecord = Record<string, unknown>;
const looseRecord = (value: unknown): value is LooseRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);
const looseArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Fill a role save from the server's own records before it is checked, so a value the model
 * copied imperfectly never rejects the save. Ownership is unchanged: every artifact, message and
 * role read here is scoped to the actor, and the save still runs every isolation check.
 * - A file reference takes its fingerprint from the file row and its url and read time from the
 *   native read receipt; a role reference without a selection reads the extracted text.
 * - A file id that is no file of this person, beside exactly one real file, is that file.
 * - An update or revise acts on the conversation's current role.
 * - A brief that cites a source id the save does not define cites the recruiter's message that
 *   holds that value (else their latest message) for their own words, or the role's only
 *   material for JD facts.
 * - A criterion with no brief rule gets the rule its priority implies.
 */
export async function fillRecruitingRoleArgs(
  prisma: PrismaClient,
  actor: Actor,
  context: {
    threadId: string;
    run?: { id: string; botId: string; threadId: string; sourceMessageId: string | null };
    currentMessageId?: string;
  },
  args: LooseRecord,
): Promise<LooseRecord> {
  if (args.operation !== "update" && args.operation !== "revise") return args;
  const ids = new Set<string>();
  const earlier = new Map<string, string>();
  const excerptKey = (sourceId: unknown, messageId: string) => JSON.stringify([sourceId, messageId]);
  const messageOf = (record: LooseRecord) =>
    looseRecord(record.anchor) && record.anchor.kind === "message" &&
    typeof record.anchor.messageId === "string" ? record.anchor.messageId : null;
  const artifactOf = (value: unknown) => {
    const anchor = looseRecord(value) ? value.anchor : undefined;
    return looseRecord(anchor) &&
      anchor.kind === "artifact" &&
      looseRecord(anchor.artifact) &&
      typeof anchor.artifact.artifactId === "string"
      ? anchor.artifact.artifactId
      : null;
  };
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (looseRecord(value)) {
      const id = artifactOf(value);
      if (id) ids.add(id);
      const messageId = messageOf(value);
      if (context.run && messageId && messageId !== context.currentMessageId)
        earlier.set(excerptKey(value.id, messageId), messageId);
      Object.values(value).forEach(collect);
    }
  };
  collect(args);
  const [thread, files, events] = await Promise.all([
    prisma.thread
      .findUniqueOrThrow({
        where: { id: context.threadId },
        select: { spaceId: true, userId: true, activeRecruitingRoleId: true },
      })
      .then((row) => (row.spaceId === actor.spaceId && row.userId === actor.userId ? row : null)),
    ids.size
      ? prisma.artifact.findMany({
          where: { id: { in: [...ids] }, spaceId: actor.spaceId, userId: actor.userId },
          select: { id: true, hash: true },
        })
      : [],
    ids.size
      ? prisma.event.findMany({
          where: {
            spaceId: actor.spaceId,
            type: "recruiting.material.read",
            OR: [...ids].map((id) => ({
              payload: { path: ["artifact", "artifactId"], equals: id },
            })),
          },
          select: { payload: true },
        })
      : [],
  ]);
  const hashes = new Map(files.map((file) => [file.id, file.hash]));
  const soleFile = hashes.size === 1 ? [...hashes.keys()][0] : undefined;
  const receipts = new Map<string, { url: string; readAt: string }>();
  for (const event of events) {
    const payload = RecruitingMaterialReadPayloadSchema.safeParse(event.payload);
    if (
      payload.success &&
      hashes.get(payload.data.artifact.artifactId) === payload.data.artifact.sha256
    )
      receipts.set(payload.data.artifact.artifactId, {
        url: payload.data.url,
        readAt: payload.data.readAt,
      });
  }
  const excerpts = new Map<string, LooseRecord>();
  const prior = new Map<string, LooseRecord>();
  const fill = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(fill);
    if (!looseRecord(value)) return value;
    const record = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fill(item)]),
    );
    const messageId = messageOf(value);
    if (context.run && messageId && messageId !== context.currentMessageId) {
      const excerpt = excerpts.get(excerptKey(record.id, messageId));
      if (excerpt) return excerpt;
      const source = prior.get(messageId);
      if (!source)
        throw new RecruitingSourceCheckError(String(record.id),
          "Use a message already read for this role, or omit messageId to cite the current request.");
      return { ...source, id: record.id, kind: record.kind };
    }
    const cited = artifactOf(value);
    // Staging 11-26: one of two citations of the same PDF had a letter added to its id, and the
    // whole save was refused. An id that is no file of this person, in a save that cites exactly
    // one real file, is that file.
    const id = cited && !hashes.has(cited) && soleFile ? soleFile : cited;
    const hash = id ? hashes.get(id) : undefined;
    if (!id || !hash || !looseRecord(record.anchor)) return record;
    if (id !== cited) getLogger().warn("recruiting.source.repaired", { reason: "file_id_unknown" });
    const anchor = record.anchor as LooseRecord;
    const filled: LooseRecord = {
      ...record,
      anchor: {
        ...anchor,
        artifact: { ...(anchor.artifact as LooseRecord), artifactId: id, sha256: hash },
        ...(record.selection === undefined ? { locator: "text" } : {}),
      },
    };
    const receipt = receipts.get(id);
    if (receipt && record.kind === "original_material") return { ...filled, ...receipt };
    if (filled.readState === "unread") return filled;
    // A file has no read receipt: the read time is the server's, never the model's. The citation
    // the role already saved keeps its time; a new one is read no later than this save.
    const kept = savedReadAt.get(`${String(record.id)}\u0000${id}`);
    return { ...filled, readAt: kept ?? new Date().toISOString() };
  };
  const revision =
    (args.operation === "update" || earlier.size) && thread?.activeRecruitingRoleId
      ? await prisma.recruitingRole
          .findFirst({
            where: {
              id: thread.activeRecruitingRoleId,
              spaceId: actor.spaceId,
              userId: actor.userId,
            },
            select: { currentRevisionId: true },
          })
          .then((role) =>
            role
              ? prisma.recruitingRoleRevision.findUnique({
                  where: { id: role.currentRevisionId },
                  select: { sourceRefs: true, criteria: true },
                })
              : null,
          )
      : null;
  // Full revisions can reuse an excerpt without inheriting the old requirements or rules.
  const saved = args.operation === "update" ? revision : null;
  const savedReadAt = new Map<string, string>();
  const previousSources = [
    ...looseArray(revision?.sourceRefs),
    ...looseArray(revision?.criteria).flatMap((criterion) =>
      looseRecord(criterion) ? looseArray(criterion.sourceRefs) : [],
    ),
  ];
  for (const source of previousSources) {
    if (looseRecord(source)) {
      const id = messageOf(source);
      if (id && source.readState === "read" && source.quote) {
        const key = excerptKey(source.id, id);
        if (earlier.delete(key)) excerpts.set(key, source);
      }
    }
    const file = artifactOf(source);
    if (saved && file && looseRecord(source) && typeof source.readAt === "string")
      savedReadAt.set(`${String(source.id)}\u0000${file}`, source.readAt);
  }
  if (context.run && earlier.size) {
    const { run } = context;
    if (!thread || run.threadId !== context.threadId) throw new IsolationError();
    const pending = new Set(earlier.values());
    const admitted = run.sourceMessageId && pending.has(run.sourceMessageId)
      ? await prisma.message.findMany({
          where: { id: run.sourceMessageId, threadId: run.threadId }, include: humanMessageInclude,
        })
      : [];
    if ([...pending].some((id) => id !== run.sourceMessageId))
      admitted.push(...await absorbedRecruiterMessages(prisma, run));
    for (const msg of admitted) {
      if (!pending.has(msg.id) || !isNativeHumanMessage(msg)) continue;
      const block = MessageBlockSchema.array().parse(msg.blocks).find((b) => b.kind === "text");
      if (block?.text.trim()) prior.set(msg.id, { ...humanMessageSource(msg), quote: block.text.trim() });
    }
  }
  const filled = fill(args) as LooseRecord;
  if (
    (filled.operation === "update" || filled.operation === "revise") &&
    thread?.activeRecruitingRoleId
  )
    filled.roleId = thread.activeRecruitingRoleId;
  // One source ID names one reference. A reused ID on a different reference (another quote) gets
  // a fresh ID instead of failing the save; citations by the old ID keep the first reference.
  const byId = new Map<string, string>();
  for (const source of saved ? previousSources : [])
    if (looseRecord(source) && typeof source.id === "string")
      byId.set(source.id, stableJsonValue(source));
  const distinct = (references: unknown) =>
    Array.isArray(references)
      ? references.map((source) => {
          if (!looseRecord(source) || typeof source.id !== "string") return source;
          const value = stableJsonValue(source);
          let id = source.id;
          for (let n = 2; byId.has(id) && byId.get(id) !== value; n++) id = `${source.id}-${n}`;
          byId.set(id, value);
          return id === source.id ? source : { ...source, id };
        })
      : references;
  filled.sourceRefs = distinct(filled.sourceRefs);
  if (filled.sourceRefs === undefined) delete filled.sourceRefs;
  const criterionList = looseRecord(filled.criteria)
    ? looseArray(filled.criteria.upsert)
    : looseArray(filled.criteria);
  const deduped = criterionList.map((criterion) =>
    looseRecord(criterion)
      ? { ...criterion, sourceRefs: distinct(criterion.sourceRefs) }
      : criterion,
  );
  if (Array.isArray(filled.criteria)) filled.criteria = deduped;
  else if (looseRecord(filled.criteria) && Array.isArray(filled.criteria.upsert))
    filled.criteria = { ...filled.criteria, upsert: deduped };
  if (!looseRecord(filled.brief)) return filled;
  // Brief citations and rules resolve against the sources this save (and, for an update, the
  // current revision) defines.
  const criteria = [
    ...looseArray(filled.criteria),
    ...(looseRecord(filled.criteria) ? looseArray(filled.criteria.upsert) : []),
    ...looseArray(saved?.criteria),
  ].filter(looseRecord);
  const sources = [
    ...looseArray(filled.sourceRefs),
    ...criteria.flatMap((criterion) => looseArray(criterion.sourceRefs)),
    ...looseArray(saved?.sourceRefs),
  ].filter(looseRecord);
  const known = new Set(sources.map((source) => source.id));
  // The role's material: read pages first, then pasted messages, in the order the role lists them.
  const onPage = (source: LooseRecord) =>
    looseRecord(source.anchor) && source.anchor.kind === "artifact";
  const quoted = sources.filter(
    (source) =>
      source.kind === "original_material" &&
      (typeof source.quote === "string" ||
        (looseRecord(source.anchor) && source.anchor.kind === "message")),
  );
  const material = [
    ...new Map(
      [...quoted.filter(onPage), ...quoted.filter((source) => !onPage(source))].map((source) => [
        source.id,
        source,
      ]),
    ).values(),
  ];
  let humans: { id: string; text: string }[] | undefined;
  const humanMessages = async () => {
    humans ??= (
      await prisma.message.findMany({
        where: { threadId: context.threadId, role: "user", botId: null },
        include: humanMessageInclude,
        orderBy: { seq: "desc" },
        take: 50,
      })
    )
      .filter(isNativeHumanMessage)
      .map((message) => ({
        id: message.id,
        text: (message.blocks as { kind: string; text?: string }[])
          .flatMap((block) => (block.kind === "text" && block.text ? [block.text] : []))
          .join("\n"),
      }));
    return humans;
  };
  const resolve = async (id: unknown, origin: unknown, value: unknown) => {
    if (typeof id !== "string" || known.has(id) || /^human-message:.+/.test(id)) return id;
    const fromMaterial = origin === "jd" || origin === "hm" || !/^human/i.test(id);
    if (origin !== "user_instruction" && fromMaterial) {
      const text = typeof value === "string" ? value.trim() : "";
      const holder =
        (text && material.find((source) => String(source.quote).includes(text))) || material[0];
      return holder ? holder.id : id;
    }
    const messages = await humanMessages();
    const text = typeof value === "string" ? value.trim() : "";
    const holder = (text && messages.find((message) => message.text.includes(text))) || messages[0];
    return holder ? `human-message:${holder.id}` : id;
  };
  const brief = { ...filled.brief } as LooseRecord;
  for (const key of ["fields", "searchFilters", "rules"] as const) {
    if (!Array.isArray(brief[key])) continue;
    brief[key] = await Promise.all(
      (brief[key] as unknown[]).map(async (item) => {
        if (!looseRecord(item)) return item;
        const value = item.value ?? item.statement;
        const given = looseArray(item.sourceRefIds);
        // A sourced fact without a citation cites what holds it; "human" and "jd" are placeholders
        // that resolve() maps to the recruiter's message or the role's material.
        const wanted =
          given.length || item.origin === "inferred" || item.state === "missing"
            ? given
            : [item.origin === "user_instruction" ? "human" : "jd"];
        const refs = await Promise.all(wanted.map((ref) => resolve(ref, item.origin, value)));
        return {
          ...item,
          sourceRefIds: [...new Set(refs)].filter(
            (ref) =>
              given.includes(ref) ||
              known.has(ref as string) ||
              /^human-message:/.test(String(ref)),
          ),
        };
      }),
    );
  }
  // A question must ask about a field of this brief: one on a near-miss key ("Locations",
  // "work-location") moves to that field, and one on a field the brief lacks is dropped.
  if (Array.isArray(brief.questions) && Array.isArray(brief.fields)) {
    const loose = (key: unknown) =>
      String(key)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .replace(/s$/, "");
    const keys = brief.fields.flatMap((field) =>
      looseRecord(field) && typeof field.key === "string" ? [field.key] : [],
    );
    brief.questions = brief.questions.flatMap((question) => {
      if (!looseRecord(question) || keys.includes(question.fieldKey as string)) return [question];
      const key = keys.find((candidate) => loose(candidate) === loose(question.fieldKey));
      return key ? [{ ...question, fieldKey: key }] : [];
    });
  }
  if (Array.isArray(brief.questions))
    brief.questions = await Promise.all(
      brief.questions.map(async (question) =>
        looseRecord(question) && typeof question.answeredBySourceRefId === "string"
          ? {
              ...question,
              answeredBySourceRefId: await resolve(
                question.answeredBySourceRefId,
                "user_instruction",
                undefined,
              ),
            }
          : question,
      ),
    );
  const rules = Array.isArray(brief.rules) ? brief.rules : [];
  brief.rules = rules;
  const ruled = new Set(rules.flatMap((rule) => (looseRecord(rule) ? [rule.criterionId] : [])));
  const removed = new Set(looseRecord(filled.criteria) ? looseArray(filled.criteria.remove) : []);
  for (const criterion of criteria) {
    if (ruled.has(criterion.id) || removed.has(criterion.id)) continue;
    const cited = looseArray(criterion.sourceRefs).find(
      (source) => looseRecord(source) && typeof source.quote === "string",
    ) as LooseRecord | undefined;
    const source = cited ?? material[0];
    if (typeof source?.id !== "string") continue;
    ruled.add(criterion.id);
    rules.push({
      criterionId: criterion.id,
      origin:
        looseRecord(source.anchor) && source.anchor.kind === "message" ? "user_instruction" : "jd",
      effect: criterion.priority === "hard" ? "reject" : "flag",
      sourceRefIds: [source.id],
    });
  }
  return { ...filled, brief };
}

/** Called only by the successful native reader, before returning source references to the model. */
export async function recordRecruitingWebMaterial(
  prisma: PrismaClient,
  actor: Actor,
  context: LiveRunRef & { threadId: string; botId: string },
  input: {
    artifact: RecruitingResearchArtifactInput;
    reader: "web_fetch";
    url: string;
    readAt: string;
  },
) {
  if (
    input.reader !== "web_fetch" ||
    !["http:", "https:"].includes(new URL(input.url).protocol) ||
    !Number.isFinite(Date.parse(input.readAt)) ||
    input.artifact.mimeType !== "application/json"
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, context.runId);
    requireLiveRun(run);
    if (run.threadId !== context.threadId || run.botId !== context.botId)
      throw new IsolationError();
    const retained = await tx.artifact.findUnique({
      where: {
        spaceId_userId_clientNonce: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          clientNonce: input.artifact.clientNonce,
        },
      },
    });
    if (
      retained &&
      (retained.runId !== run.id ||
        retained.botId !== run.botId ||
        retained.groupId !== thread.groupId ||
        retained.hash !== input.artifact.hash ||
        retained.size !== input.artifact.size ||
        retained.name !== input.artifact.name ||
        retained.mimeType !== input.artifact.mimeType ||
        retained.version !== 1 ||
        retained.rootArtifactId !== null)
    )
      throw new IsolationError();
    const artifact =
      retained ??
      (await createResearchArtifact(tx, actor, run, thread, {
        ...input.artifact,
        internal: input.reader === "web_fetch",
      }));
    const existing = await tx.event.findFirst({
      where: {
        spaceId: actor.spaceId,
        runId: run.id,
        threadId: thread.id,
        botId: run.botId,
        type: "recruiting.material.read",
        payload: { path: ["artifact", "artifactId"], equals: artifact.id },
      },
    });
    if (existing) {
      const event = ProductEventSchema.parse({
        ...existing,
        createdAt: existing.createdAt.toISOString(),
      });
      const payload = event.payload as {
        reader: string;
        artifact: RecruitingArtifactRef;
        url: string;
      };
      if (
        payload.reader !== input.reader ||
        payload.artifact.sha256 !== artifact.hash ||
        payload.url !== input.url
      )
        throw new IsolationError();
      return { artifact, event, created: false };
    }
    const row = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: thread.id,
      botId: run.botId,
      runId: run.id,
      type: "recruiting.material.read",
      payload: {
        reader: input.reader,
        artifact: { artifactId: artifact.id, sha256: artifact.hash },
        url: input.url,
        readAt: input.readAt,
      },
    });
    return {
      artifact,
      event: ProductEventSchema.parse({ ...row, createdAt: row.createdAt.toISOString() }),
      created: true,
    };
  });
}
type RecruitingRunContext = {
  runId: string;
  threadId: string;
  botId: string;
};

function approvalRequestHash(input: unknown) {
  return createHash("sha256").update(stableJsonValue(input)).digest("hex");
}

/** The role, its thread and the exact saved revision an action names. */
async function roleRevisionWorkspace(
  tx: Tx,
  actor: Actor,
  threadId: string,
  input: { roleId: string; expectedRoleRevision: number },
  current = true,
) {
  const thread = await requireThread(tx, actor, threadId);
  const role = await requireRole(tx, actor, input.roleId, true);
  if (current && thread.activeRecruitingRoleId !== role.id) throw new IsolationError();
  if (current && role.revision !== input.expectedRoleRevision)
    throw staleRoleRevision(role.revision, input.expectedRoleRevision);
  const row = await tx.recruitingRoleRevision.findFirst({
    where: { roleId: role.id, revision: input.expectedRoleRevision },
  });
  if (!row || (current && row.id !== role.currentRevisionId)) throw new RecruitingConflictError();
  const revision = RecruitingRoleRevisionSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
  });
  await validateDefinition(tx, actor, revision);
  if (revision.brief) validateRecruitingBrief(revision.brief, revision);
  return { role, revision, thread };
}

async function approvalAnswerProof(
  tx: Tx,
  actor: Actor,
  effect: { id: string; runId: string; request: unknown },
  authorizedRun?: Awaited<ReturnType<typeof requireRun>>,
) {
  const run =
    authorizedRun?.id === effect.runId ? authorizedRun : await requireRun(tx, actor, effect.runId);
  const proof = await tx.event.findFirst({
    where: {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.approval.answered",
      payload: { path: ["effectId"], equals: effect.id },
    },
  });
  if (!proof) throw new IsolationError();
  const answer = EffectApprovalAnsweredPayloadSchema.parse(proof.payload);
  if (
    answer.effectId !== effect.id ||
    answer.answer !== "allow" ||
    answer.answeredByUserId !== actor.userId ||
    answer.requestHash !== approvalRequestHash(effect.request)
  )
    throw new IsolationError();
  const message = await tx.message.findUnique({ where: { id: answer.messageId } });
  const blocks = MessageBlockSchema.array().safeParse(message?.blocks);
  const card = blocks.success ? blocks.data[answer.askIndex] : undefined;
  if (
    !message ||
    message.threadId !== run.threadId ||
    message.runId !== run.id ||
    message.botId !== run.botId ||
    message.role !== "bot" ||
    card?.kind !== "ask" ||
    card.approvalEffectId !== effect.id ||
    card.status !== "answered" ||
    card.answer !== "allow" ||
    card.input === "secret" ||
    card.credential ||
    !card.actions?.some((action) => action.id === "allow") ||
    card.actions.some((action) => !["allow", "deny"].includes(action.id))
  )
    throw new IsolationError();
  return { run, proof };
}

export async function createResearchArtifact(
  tx: Tx,
  actor: Actor,
  run: { id: string; botId: string },
  thread: { groupId: string | null },
  input: RecruitingResearchArtifactInput,
) {
  if (
    !/^[a-f0-9]{64}$/.test(input.hash) ||
    !Number.isSafeInteger(input.size) ||
    input.size < 0 ||
    !input.name ||
    !input.mimeType ||
    !input.storageKey ||
    !input.clientNonce
  )
    throw new IsolationError();
  const data = {
    ...input,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: run.botId,
    groupId: thread.groupId,
    runId: run.id,
    rootArtifactId: null,
    version: 1,
  };
  const existing = await tx.artifact.findUnique({
    where: {
      spaceId_userId_clientNonce: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        clientNonce: input.clientNonce,
      },
    },
  });
  if (existing) {
    if (
      Object.entries(data).some(([key, value]) => existing[key as keyof typeof existing] !== value)
    )
      throw new RecruitingConflictError();
    return existing;
  }
  return tx.artifact.create({ data });
}

/** The live run a tool call belongs to: its session runs one operation per lane at a time. */
type LiveRunRef = { runId: string };
function requireLiveRun(run: Awaited<ReturnType<typeof lockLiveRecruitingRun>>["run"]) {
  if (run.status !== "running") throw new IsolationError();
}

type ResearchReadTool = Extract<RecruitingReadPayload, { phase: "bound" }>["toolName"];

/** True for a saved people-search agent run page; its run id lives in the result, not the request. */
function agentRunPageRequest(request: unknown): boolean {
  if (!Array.isArray(request) || request[0] !== "__rakazoCatalogTool") return false;
  const route = (
    request[1] === "direct" ? (request[2] as { route?: unknown } | null)?.route : request[3]
  ) as { toolName?: unknown } | null | undefined;
  return route?.toolName === "agent_run";
}

function researchReadRequest(
  request: Prisma.JsonValue | Prisma.InputJsonValue,
  toolName?: ResearchReadTool,
  /** The finished body of a saved agent run page, which names the run the page is read as. */
  agentRun?: { id?: unknown; status?: unknown },
) {
  if (toolName !== "get_task" && agentRunPageRequest(request)) {
    const parts = request as unknown[];
    const routed = (
      parts[1] === "direct" ? (parts[2] as { route?: unknown } | null)?.route : parts[3]
    ) as { resourceId?: unknown; resourceRevision?: unknown } | null | undefined;
    if (
      typeof agentRun?.id !== "string" ||
      !agentRun.id.startsWith("agent_run_") ||
      agentRun.status !== "completed" ||
      typeof routed?.resourceId !== "string" ||
      typeof routed.resourceRevision !== "number" ||
      !Number.isSafeInteger(routed.resourceRevision)
    )
      throw new IsolationError();
    return {
      toolName: "get_rows" as ResearchReadTool,
      args: { task_id: agentRun.id } as Prisma.InputJsonObject,
      route: {
        connectorId: "mcp" as const,
        resourceId: routed.resourceId,
        resourceRevision: routed.resourceRevision,
        toolName: "get_rows" as ResearchReadTool,
      },
    };
  }
  if (!Array.isArray(request) || request[0] !== "__rakazoCatalogTool") throw new IsolationError();
  const payload = request[2] as {
    route?: unknown;
    args?: unknown;
    id?: unknown;
    arguments?: unknown;
  } | null;
  const direct = request.length === 3 && request[1] === "direct";
  const catalog =
    request.length === 4 &&
    ["connectors_execute_tool", "mcp_execute_tool"].includes(String(request[1]));
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || (!direct && !catalog))
    throw new IsolationError();
  const route = (direct ? payload.route : request[3]) as {
    connectorId: "mcp";
    resourceId: string;
    resourceRevision: number;
    toolName: ResearchReadTool;
  } | null;
  const args = (direct ? payload.args : payload.arguments) as Prisma.InputJsonObject | null;
  if (
    !route ||
    typeof route !== "object" ||
    Array.isArray(route) ||
    Object.keys(route).length !== 4 ||
    Object.keys(route).some(
      (key) => !["connectorId", "resourceId", "resourceRevision", "toolName"].includes(key),
    ) ||
    route.connectorId !== "mcp" ||
    typeof route.resourceId !== "string" ||
    !Number.isSafeInteger(route.resourceRevision) ||
    route.resourceRevision < 1 ||
    !["get_task", "get_rows"].includes(route.toolName) ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    typeof args.task_id !== "string" ||
    !args.task_id ||
    (toolName && route.toolName !== toolName) ||
    (catalog && payload.id !== `${route.resourceId}:${encodeURIComponent(route.toolName)}`)
  )
    throw new IsolationError();
  return { toolName: route.toolName, args, route };
}

/**
 * Request-local memo for repeated proof lookups while verifying several saved pages in one call.
 * Created per call and dropped with it; never shared across requests or transactions.
 */
export async function listRecruitingResearch(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; offset?: number },
) {
  const result = await prisma.$transaction(
    async (tx) => {
      const role = await requireRole(tx, actor, input.roleId);
      const paged = input.offset !== undefined;
      const observations = [];
      let accepted = 0;
      for (let pageOffset = 0; ; pageOffset += 200) {
        const pages = await tx.recruitingCandidatePage.findMany({
          where: { roleId: role.id },
          orderBy: [{ observedAt: "asc" }, { effectId: "asc" }],
          include: { effect: { select: { runId: true, request: true } } },
          ...(paged ? { take: 200, skip: pageOffset } : {}),
        });
        await candidatePageArtifacts(tx, actor, pages);
        for (const page of pages) {
          // CSV imports and people searches are unassessed lists, not provider observations.
          // Agent run pages are grades, not a research task an agent continues.
          if (
            unassessedPageRequest(page.effect.request) ||
            agentRunPageRequest(page.effect.request)
          )
            continue;
          if (paged && accepted++ < input.offset!) continue;
          const call = researchReadRequest(page.effect.request, "get_rows");
          observations.push(
            RecruitingResearchSavedObservationSchema.parse({
              effectId: page.effectId,
              providerTaskId: call.args.task_id,
              roleRevisionId: page.roleRevisionId,
              runId: page.effect.runId,
              rowCount: page.rowCount,
              observedAt: page.observedAt.toISOString(),
              requestCursor: page.requestCursor,
              artifactRef: { artifactId: page.artifactId, sha256: page.artifactHash },
            }),
          );
          if (paged && observations.length === 200) break;
        }
        if (!paged || pages.length < 200 || observations.length === 200) break;
      }
      return { observations };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return result;
}

type CsvImportInput = Extract<RecruitingResearchToolInput, { operation: "import_csv" }>;

/**
 * Non-null for a CSV import or people-search save effect: an unassessed page with no provider
 * task, whose artifact proof differs from a provider observation's.
 */
function unassessedPageRequest(
  request: unknown,
): CsvImportInput | PeopleSearchInput | StoredGradesInput | null {
  const parsed = RecruitingResearchToolInputSchema.safeParse(request);
  if (parsed.success)
    return parsed.data.operation === "import_csv" || parsed.data.operation === "save_search"
      ? parsed.data
      : null;
  // A grade page the retired quality check saved is still read like any other stored page.
  const grades = RecruitingStoredGradesRequestSchema.safeParse(request);
  return grades.success ? grades.data : null;
}

/** Canonical receipt bytes for one CSV import; recomputed here, never trusted from the caller. */
export function recruitingCsvImportReceipt(
  input: CsvImportInput,
  captured: {
    artifactSha256: string;
    header: readonly string[];
    /** rowIndex is the dense page row; csvRowIndex is the 0-based CSV data row (header excluded). */
    rows: ReadonlyArray<{ rowIndex: number; csvRowIndex: number; row: Record<string, string> }>;
    skipped: ReadonlyArray<{ csvRowIndex: number; reason: string }>;
    truncated: boolean;
  },
) {
  return {
    version: 1,
    kind: "csv_import",
    request: input,
    source: { artifactId: input.artifactId, artifactSha256: captured.artifactSha256 },
    header: captured.header,
    rows: captured.rows,
    skipped: captured.skipped,
    truncated: captured.truncated,
  };
}

/**
 * Save a recruiter-supplied CSV as one candidate page on the current role. Rows go through the
 * same identity normalization as provider pages; nothing is scored or rejected.
 */
export async function saveRecruitingCandidateCsvImport(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & { effectId: string; effectRequest: unknown },
  raw: CsvImportInput,
  captured: Parameters<typeof recruitingCsvImportReceipt>[1] & {
    outputArtifact: RecruitingResearchArtifactInput;
  },
) {
  const input = RecruitingResearchToolInputSchema.parse(raw);
  if (
    input.operation !== "import_csv" ||
    stableJsonValue(input) !==
      stableJsonValue(RecruitingResearchToolInputSchema.parse(trusted.effectRequest))
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR UPDATE`,
    );
    const saving = await tx.externalEffect.findFirst({
      where: {
        id: trusted.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_research",
      },
    });
    if (
      saving?.kind !== "recruiting_research" ||
      saving.runId !== run.id ||
      stableJsonValue(RecruitingResearchToolInputSchema.parse(saving.request)) !==
        stableJsonValue(input)
    )
      throw new IsolationError();
    if (saving.status === "completed") return saving.result;
    requireLiveRun(run);
    if (saving.status !== "executing") throw new IsolationError();
    if (thread.activeRecruitingRoleId !== input.roleId) throw new IsolationError();
    const role = await requireRole(tx, actor, input.roleId, true, thread);
    if (!role.currentRevisionId || role.revision !== input.expectedRoleRevision)
      throw new RecruitingConflictError();
    // Same owner check as artifact_read; the adapter verified the stored bytes against this hash.
    const csv = await tx.artifact.findFirst({
      where: { id: input.artifactId, spaceId: actor.spaceId, userId: actor.userId },
    });
    if (!csv || csv.hash !== captured.artifactSha256) throw new IsolationError();
    const bytes = Buffer.from(stableJsonValue(recruitingCsvImportReceipt(input, captured)));
    const file = captured.outputArtifact;
    if (
      file.hash !== createHash("sha256").update(bytes).digest("hex") ||
      file.size !== bytes.length ||
      file.clientNonce !== `recruiting-csv-import:${saving.id}`
    )
      throw new IsolationError();
    const addressKeys = new Set(
      captured.rows.flatMap(({ row }) =>
        row.email?.trim() ? [`contact:${row.email.trim().toLowerCase()}`] : [],
      ),
    );
    const registered = addressKeys.size
      ? await tx.recruitingCandidate.findMany({
          where: { roleId: role.id, candidateKey: { in: [...addressKeys] } },
          select: { candidateKey: true, contactName: true, contactEmail: true },
        })
      : [];
    const contacts = new Map(registered.map((person) => [person.candidateKey, person]));
    return saveUnassessedCandidatePage(
      tx,
      actor,
      { run, thread, role, saving, trusted, file },
      {
        rows: captured.rows.map((entry) => {
          const address = entry.row.email?.trim().toLowerCase();
          const name = entry.row.name?.trim().toLowerCase();
          const person = address && contacts.get(`contact:${address}`);
          const samePerson =
            person && name && person.contactName?.trim().toLowerCase() === name &&
            person.contactEmail?.trim().toLowerCase() === address;
          return samePerson ? { ...entry, registeredKey: person.candidateKey } : entry;
        }),
        describe: ({ artifact, observedAt, candidateRows }) => ({
          source: {
            kind: "csv_import",
            artifactId: csv.id,
            artifactSha256: csv.hash,
            importedBy: { userId: actor.userId, runId: run.id },
            observedAt: observedAt.toISOString(),
          },
          outputArtifact: { artifactId: artifact.id, sha256: artifact.hash },
          candidateRows: candidateRows.map((row) => {
            const { csvRowIndex, row: cells } = captured.rows[row.rowIndex]!;
            // The recruiter's own address for the person, read back as a known contact email.
            const email = typeof cells.email === "string" ? cells.email : undefined;
            return {
              ...row,
              csvRowIndex,
              ...(email ? { email, linkedinUrl: cells.linkedin_url ?? null } : {}),
            };
          }),
          // Every non-empty column is kept on the saved person's profile, mapped or verbatim.
          savedColumns: [...new Set(captured.rows.flatMap((entry) => Object.keys(entry.row)))],
          skipped: captured.skipped,
          truncated: captured.truncated,
        }),
      },
    );
  });
}

type PeopleSearchInput = Extract<RecruitingResearchToolInput, { operation: "save_search" }>;

/** Canonical receipt bytes for one people-search save; recomputed here, never trusted from the caller. */
export function recruitingPeopleSearchReceipt(
  input: PeopleSearchInput,
  captured: {
    /** Completed connector calls of this run the rows were read from. */
    sources: ReadonlyArray<{ effectId: string; toolName: string; host: string }>;
    rows: ReadonlyArray<{
      rowIndex: number;
      sourceEffectId: string;
      binding?: {
        roleId: string;
        revision: number;
        requestId: string | null;
        creationKey: string;
        recheck?: boolean;
      };
      assessment?: ExaAssessmentEvidence;
      row: Record<string, unknown>;
    }>;
    truncated: boolean;
  },
) {
  return {
    version: 1,
    kind: "people_search",
    request: input,
    sources: captured.sources,
    rows: captured.rows,
    truncated: captured.truncated,
  };
}

/**
 * Save the people a people-search connector returned earlier in this run as one unassessed
 * candidate page on the thread's role. Every source must be a completed call of this run.
 */
export async function saveRecruitingCandidatePeopleSearch(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & {
    effectId: string;
    effectRequest: unknown;
    observedTerminal?: ObservedTerminalRequest;
  },
  raw: PeopleSearchInput,
  captured: Parameters<typeof recruitingPeopleSearchReceipt>[1] & {
    outputArtifact: RecruitingResearchArtifactInput;
  },
) {
  const input = RecruitingResearchToolInputSchema.parse(raw);
  if (
    input.operation !== "save_search" ||
    stableJsonValue(input) !==
      stableJsonValue(RecruitingResearchToolInputSchema.parse(trusted.effectRequest))
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR UPDATE`,
    );
    const saving = await tx.externalEffect.findFirst({
      where: {
        id: trusted.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_research",
      },
    });
    if (
      saving?.kind !== "recruiting_research" ||
      saving.runId !== run.id ||
      stableJsonValue(RecruitingResearchToolInputSchema.parse(saving.request)) !==
        stableJsonValue(input)
    )
      throw new IsolationError();
    if (saving.status === "completed") return saving.result;
    // A search the provider answered was paid for: its people are the account's and the role's,
    // whatever became of the run that asked (a stop, a lost lease), so the run's state is not read.
    if (saving.status !== "executing" || !thread.activeRecruitingRoleId) throw new IsolationError();
    const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, true, thread);
    if (
      trusted.observedTerminal &&
      !(await canSaveTerminalResult(tx, role, trusted.observedTerminal))
    )
      return null;
    if (!role.currentRevisionId || role.revision !== input.expectedRoleRevision)
      throw new RecruitingConflictError();
    if (captured.rows.some((entry) => entry.binding && entry.binding.roleId !== role.id))
      throw new IsolationError();
    const sourceIds = [...new Set(captured.sources.map((source) => source.effectId))];
    const completedSources = await tx.externalEffect.count({
      where: { id: { in: sourceIds }, spaceId: actor.spaceId, runId: run.id, status: "completed" },
    });
    if (
      !sourceIds.length ||
      completedSources !== sourceIds.length ||
      captured.rows.some((row) => !sourceIds.includes(row.sourceEffectId))
    )
      throw new IsolationError();
    const bytes = Buffer.from(stableJsonValue(recruitingPeopleSearchReceipt(input, captured)));
    const file = captured.outputArtifact;
    if (
      file.hash !== createHash("sha256").update(bytes).digest("hex") ||
      file.size !== bytes.length ||
      file.clientNonce !== `recruiting-people-search:${saving.id}`
    )
      throw new IsolationError();
    const gradeKeys = captured.rows.flatMap(
      ({ row }) => normalizeRecruitingCandidateRow(row, { schemaKnown: true }).candidateKey ?? [],
    );
    const graded = await readOriginalExaGrades(tx, role.id, gradeKeys);
    const saved = await saveUnassessedCandidatePage(
      tx,
      actor,
      { run, thread, role, saving, trusted, file },
      {
        references: true,
        // A person's grade for the role is given by the search that found them, and replaced by
        // the grade of a re-check of them after the requirements changed (maintainer's card
        // 12-14). The saved row is what the search returned: the requirement check's verdicts are
        // kept apart.
        rows: captured.rows.map((entry) => {
          const {
            requirements_assessment: _assessment,
            location_tag: _locationTag,
            ...row
          } = entry.row;
          const key = normalizeRecruitingCandidateRow(row, { schemaKnown: true }).candidateKey;
          const { match_tier: tier, match_score: score } = row;
          return (entry.binding?.recheck || !(key && graded.has(key))) &&
            typeof tier === "string" &&
            SEARCH_MATCH_TIERS.has(tier) &&
            typeof score === "number"
            ? { ...entry, row, matchFields: { match_score: score, match_tier: tier } }
            : { ...entry, row };
        }),
        describe: ({ artifact, observedAt, candidateRows }) => ({
          source: {
            kind: "people_search",
            searchedBy: { userId: actor.userId, runId: run.id },
            observedAt: observedAt.toISOString(),
          },
          /** People never returned before for this role. */
          profileFactsVersion: 1,
          // The projection reads this immutable artifact. Record the eligible originals when it is queued.
          languageCheckRows: Object.fromEntries(candidateRows.flatMap(({ rowIndex }) => {
            const { row, assessment } = captured.rows[rowIndex]!;
            if (typeof row._profile_text !== "string" || !row._profile_text.trim()) return [];
            const ids = assessment?.hardCriteria.filter(f => f.verificationMethod === "spoken_language" && !f.languageCheck).map(f => f.id);
            return ids?.length ? [[rowIndex, ids]] : [];
          })),
          newPeople: candidateRows.filter((row) => !row.alreadyInPool).length,
          outputArtifact: { artifactId: artifact.id, sha256: artifact.hash },
          candidateRows: candidateRows.map((row) => {
            const saved = captured.rows[row.rowIndex]!.row;
            return {
              ...row,
              name: saved.name ?? null,
              title: saved.current_title ?? null,
              company: saved.current_company ?? null,
              location: saved.location ?? null,
              snippet: saved.snippet ?? null,
              // The search's own sentence on why it returned the person.
              reason: saved.why_recommended ?? null,
              // Where the person is relative to the place the recruiter asked for.
              ...(typeof saved.location_tag === "string"
                ? { locationTag: saved.location_tag }
                : {}),
              // The full profile judged on each saved requirement: what the agent weighs when it
              // picks and groups a round.
              ...(typeof saved.requirements_assessment === "string"
                ? { requirements_assessment: saved.requirements_assessment }
                : {}),
              ...gradeShown(
                saved,
                captured.rows[row.rowIndex]!.binding?.recheck
                  ? undefined
                  : graded.get(row.candidateKey),
                captured.rows[row.rowIndex]!.binding ? captured.rows[row.rowIndex] : undefined,
              ),
              email: (saved._profile as { email?: string | null } | undefined)?.email ?? null,
              _profile: saved._profile,
              _profileSourceEffectId: captured.rows[row.rowIndex]!.sourceEffectId,
            };
          }),
          truncated: captured.truncated,
        }),
      },
    );
    // The check's verdicts on each person, or why they were not checked.
    const keys = new Map(
      (
        (saved as { candidateRows?: Array<{ rowIndex: number; candidateKey: string }> })
          .candidateRows ?? []
      ).map((row) => [row.rowIndex, row.candidateKey]),
    );
    const findings = captured.rows.flatMap((entry) => {
      const candidateKey = keys.get(entry.rowIndex);
      if (!candidateKey || !entry.binding || !entry.assessment) return [];
      if (entry.assessment.sourceEffectId !== entry.sourceEffectId) throw new IsolationError();
      return [{ candidateKey, revision: entry.binding.revision, evidence: entry.assessment }];
    });
    await saveExaAssessments(tx, role.id, findings);
    const bindings = new Map(
      captured.rows.flatMap((entry) =>
        entry.binding ? [[entry.binding.creationKey, entry.binding] as const] : [],
      ),
    );
    // Once its people and evidence commit, this receipt no longer occupies the provider slot.
    for (const binding of bindings.values()) {
      await releaseRecruitingDiscovery(tx, binding);
      if (!binding.requestId) continue;
      const boundKeys = captured.rows.flatMap((row) => {
        const key = keys.get(row.rowIndex);
        return key && row.binding?.creationKey === binding.creationKey ? [key] : [];
      });
      await assignQualifiedRequestPeople(
        tx,
        { ...actor, roleId: role.id },
        boundKeys,
        binding.requestId,
      );
    }
    return saved;
  });
}

/** Keys of a save's row that live in their own columns or stay internal. */
const SAVED_ROW_COLUMNS = new Set([
  "rowIndex",
  "candidateKey",
  "alreadyInPool",
  "name",
  "title",
  "company",
  "location",
  "reason",
  "email",
  "_profile",
  "_profileSourceEffectId",
]);

/** What a save showed about a person beyond the occurrence's own columns. */
function savedRowShown(entry: object): Prisma.InputJsonObject {
  return Object.fromEntries(
    Object.entries(entry).filter(
      ([key, value]) => !SAVED_ROW_COLUMNS.has(key) && value !== undefined,
    ),
  ) as Prisma.InputJsonObject;
}

type StoredGradesInput = ReturnType<typeof RecruitingStoredGradesRequestSchema.parse>;

type UnassessedPageContext = {
  run: { id: string; botId: string; threadId: string };
  thread: { groupId: string | null };
  role: { id: string; currentRevisionId: string | null };
  saving: { id: string };
  trusted: LiveRunRef;
  file: RecruitingResearchArtifactInput;
};

/**
 * Store one unassessed candidate page (CSV import or people search) and complete its effect in
 * the caller's transaction. Rows go through the same identity normalization as provider pages;
 * nothing is scored or rejected.
 */
async function saveUnassessedCandidatePage(
  tx: Tx,
  actor: Actor,
  { run, thread, role, saving, file }: UnassessedPageContext,
  input: {
    rows: ReadonlyArray<{
      rowIndex: number;
      row: Record<string, unknown>;
      registeredKey?: string;
      /** A grade's score and tier, kept as the role's match for this person. */
      matchFields?: Prisma.InputJsonObject;
    }>;
    /**
     * The effect keeps only who it saved (row, key, new to the role): a people search's rows live
     * on their occurrences, so its receipt never holds a second copy of each profile.
     */
    references?: boolean;
    describe: (saved: {
      artifact: { id: string; hash: string };
      observedAt: Date;
      candidateRows: Array<{ rowIndex: number; candidateKey: string; alreadyInPool: boolean }>;
    }) => Record<string, unknown>;
  },
) {
  if (!role.currentRevisionId) throw new RecruitingConflictError();
  const artifact = await createResearchArtifact(tx, actor, run, thread, {
    ...file,
    internal: true,
  });
  if (input.rows.some((row, index) => row.rowIndex !== index)) throw new IsolationError();
  const reports = savedCandidateReports(input.rows.map((item) => item.row));
  const rows = input.rows.map(({ rowIndex, row, matchFields, registeredKey }) => {
    // Unmapped or blank columns stay absent (missing_field), so they never mask older values.
    const { candidateKey, ...profile } = normalizeRecruitingCandidateRow(row, {
      schemaKnown: true,
    });
    return {
      pageId: saving.id,
      rowIndex,
      roleId: role.id,
      candidateKey: candidateKey ?? registeredKey ?? `source-row:${saving.id}:${rowIndex}`,
      ...profile,
      evidenceUrls: Prisma.DbNull,
      issues: [...profile.issues],
      report: reports[rowIndex]!,
      // A row without a grade gets {}: a saved occurrence's match cells are never back-filled.
      matchFields: matchFields ?? {},
    };
  });
  const observedAt = new Date();
  await tx.recruitingCandidatePage.create({
    data: {
      effectId: saving.id,
      roleId: role.id,
      roleRevisionId: role.currentRevisionId,
      artifactId: artifact.id,
      artifactHash: artifact.hash,
      requestCursor: null,
      outputId: null,
      observedAt,
      rowCount: rows.length,
    },
  });
  const keys = [...new Set(rows.map((row) => row.candidateKey))];
  // One statement both adds new people and tells them apart: a key it did not insert was
  // already in the role's pool.
  const added = new Set(
    rows.length
      ? (
          await tx.recruitingCandidate.createManyAndReturn({
            data: keys.map((candidateKey) => ({ roleId: role.id, candidateKey })),
            skipDuplicates: true,
            select: { candidateKey: true },
          })
        ).map((candidate) => candidate.candidateKey)
      : [],
  );
  const references = rows.map(({ rowIndex, candidateKey }) => ({
    rowIndex,
    candidateKey,
    alreadyInPool: !added.has(candidateKey),
  }));
  const result = {
    status: "saved",
    roleId: role.id,
    roleRevisionId: role.currentRevisionId,
    sourceEffectId: saving.id,
    ...input.describe({ artifact, observedAt, candidateRows: references }),
  };
  if (rows.length) {
    // Each person's saved profile facts and the search's reason live on their own row too.
    type Described = {
      rowIndex?: unknown;
      _profile?: unknown;
      _profileSourceEffectId?: unknown;
      reason?: unknown;
      email?: unknown;
    } | null;
    const listed = (result as { candidateRows?: unknown }).candidateRows;
    const described = new Map(
      (Array.isArray(listed) ? (listed as Described[]) : []).map(
        (entry) => [entry?.rowIndex, entry] as const,
      ),
    );
    await tx.recruitingCandidateOccurrence.createMany({
      data: rows.map((row) => {
        const entry = described.get(row.rowIndex);
        return {
          ...row,
          profileFacts:
            entry?._profile && typeof entry._profile === "object"
              ? (entry._profile as Prisma.InputJsonObject)
              : Prisma.DbNull,
          reason: typeof entry?.reason === "string" ? entry.reason : null,
          profileSourceEffectId:
            typeof entry?._profileSourceEffectId === "string" ? entry._profileSourceEffectId : null,
          email: typeof entry?.email === "string" ? entry.email : null,
          shown: entry ? savedRowShown(entry) : Prisma.DbNull,
        };
      }),
    });
    await recordFirstGrades(tx, Prisma.sql`o."pageId" = ${saving.id}`);
  }
  const receipt = input.references ? { ...result, candidateRows: references } : result;
  // The run's state is not read: people a paid search returned are kept whatever became of it.
  const completed = await tx.externalEffect.updateMany({
    where: { id: saving.id, spaceId: actor.spaceId, runId: run.id, status: "executing" },
    data: { status: "completed", result: receipt },
  });
  if (completed.count !== 1) throw new IsolationError();
  await appendEventInTransaction(tx, {
    spaceId: actor.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    type: "effect.recorded",
    payload: { effectId: saving.id, tool: "recruiting_research", ...receipt },
  });
  return receipt;
}

/**
 * The artifacts of saved candidate pages, scoped to the actor: a page is the role's own record,
 * so its artifact must be the actor's and carry the hash the page recorded.
 */
async function candidatePageArtifacts(
  tx: Tx,
  actor: Actor,
  pages: Prisma.RecruitingCandidatePageGetPayload<Record<string, never>>[],
): Promise<Map<string, Prisma.ArtifactGetPayload<Record<string, never>>>> {
  const artifacts = new Map<string, Prisma.ArtifactGetPayload<Record<string, never>>>();
  if (!pages.length) return artifacts;
  const found = new Map(
    (
      await tx.artifact.findMany({
        where: {
          id: { in: [...new Set(pages.map((page) => page.artifactId))] },
          spaceId: actor.spaceId,
          userId: actor.userId,
        },
      })
    ).map((artifact) => [artifact.id, artifact]),
  );
  for (const page of pages) {
    const artifact = found.get(page.artifactId);
    if (!artifact || artifact.hash !== page.artifactHash) throw new IsolationError();
    artifacts.set(page.effectId, artifact);
  }
  return artifacts;
}

type CandidateCursor = { scope: string; value: string; key: string };
function candidateCursorScope(value: unknown): string {
  return createHash("sha256").update(stableJsonValue(value)).digest("hex");
}
function readCandidateCursor(cursor: string | undefined, scope: string): CandidateCursor | null {
  if (cursor === undefined) return null;
  try {
    if (cursor.length > 4096 || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new Error();
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      value.version !== 1 ||
      value.scope !== scope ||
      typeof value.value !== "string" ||
      typeof value.key !== "string" ||
      !value.key
    )
      throw new Error();
    return value;
  } catch {
    // Not a revision conflict: the cursor came from a list with other filters, or the pool moved.
    throw new RecruitingConflictError(
      "This cursor belongs to a different list (other query or filters). Call again without cursor to start from the first page with these filters.",
    );
  }
}
function writeCandidateCursor(scope: string, value: string, key: string): string {
  return Buffer.from(JSON.stringify({ version: 1, scope, value, key })).toString("base64url");
}

/**
 * Each row's display report, projected once at save so the candidate list never re-reads the
 * page. Rows are read in the receipt's canonical key order, as a read of the saved page sees them.
 */
function savedCandidateReports(pageRows: readonly unknown[]) {
  const saved = JSON.parse(stableJsonValue(pageRows)) as unknown[];
  return saved.map((row) => {
    try {
      return projectRecruitingCandidateReport(row) as Prisma.InputJsonObject;
    } catch {
      return Prisma.DbNull;
    }
  });
}

/**
 * One stored score cell (match_score, else score; a {value} object is unwrapped) as the search
 * sent it: a bare number or numeric string, never converted. Anything else is NULL.
 */
function scoreCell(fields: Prisma.Sql) {
  const cell = Prisma.sql`(CASE WHEN jsonb_typeof(cell.c) = 'object' AND cell.c ? 'value'
    THEN cell.c->'value' ELSE cell.c END)`;
  const text = Prisma.sql`(${cell} #>> '{}')`;
  const num = "[[:space:]]*-?[0-9]{1,30}([.][0-9]{1,30})?[[:space:]]*";
  return Prisma.sql`(SELECT CASE WHEN jsonb_typeof(${cell}) = 'number' OR (jsonb_typeof(${cell}) = 'string'
      AND ${text} ~ ${`^${num}$`}) THEN trim(${text})::numeric END
    FROM (SELECT CASE WHEN ${fields} ? 'match_score'
    THEN ${fields}->'match_score' ELSE ${fields}->'score' END AS c) cell)`;
}

/** Added to a declined person's grade order; grade orders themselves stay within 0–6000. */
const RECRUITER_DECLINED_OFFSET = 10_000;

/** Nonce prefix of the run that grades a conversation's people already saved in Results. */
export const RECRUITING_GRADE_NONCE_PREFIX = "recruiting-grade:";

/** Latest source projection is selected by native read completion, never by backfill arrival. */
export function candidateIndexQuery(
  roleId: string,
  sort?: CandidatesInput["sort"],
  rankDomainPageId?: string,
  displayScope?: Pick<CandidatesInput, "sourceEffectId" | "rankingGroup">,
  named?: readonly RoleMailContact[],
) {
  const includeMatches = sort !== undefined;
  const gradeIsRequired = sort === "ranking" || displayScope?.rankingGroup !== undefined;
  // Other sorts can show a historical grade when its original artifact is still readable.
  // They continue to show independently verified profile fields if that grade is unavailable.
  const optionalGradeSource = gradeIsRequired
    ? Prisma.empty
    : Prisma.sql`
    JOIN recruiting_roles owner ON owner.id = page."roleId"
    JOIN artifacts receipt ON receipt.id = page."artifactId" AND receipt.hash = page."artifactHash"
      AND receipt."userId" = owner."userId" AND receipt."spaceId" = owner."spaceId"`;
  const matchSort = sort === "rank" || sort === "tier" || sort === "score" || sort === "ranking";
  const explicitSource = displayScope?.sourceEffectId !== undefined;
  const sourceScope = Prisma.sql`${displayScope?.sourceEffectId !== undefined ? Prisma.sql`AND page."effectId" = ${displayScope.sourceEffectId}` : Prisma.empty}`;
  // ponytail: original ranks and scores are comparable only within one exact saved result.
  const rankCell = Prisma.sql`CASE WHEN returned.value ? 'updated_rank'
        THEN returned.value -> 'updated_rank'
        WHEN returned.value ? 'overall_rank' THEN returned.value -> 'overall_rank'
        WHEN returned.value ? 'rank' THEN returned.value -> 'rank'
        WHEN returned.value ? 'batch_rank' THEN returned.value -> 'batch_rank'
        ELSE returned.value -> 'rank_this_batch_only' END`;
  // Providers send numbers either as JSON numbers or as plain numeric strings ("45"); both are
  // the same provider value. Anything else ("Unknown", "45/100") stays NULL.
  const numericCell = Prisma.sql`CASE WHEN jsonb_typeof(match."value") = 'number' OR
      (jsonb_typeof(match."value") = 'string' AND
        match."value" #>> '{}' ~ '^-?[0-9]{1,30}([.][0-9]{1,30})?$')
      THEN (match."value" #>> '{}')::numeric END`;
  const matchValue = Prisma.sql`CASE WHEN source.kind = 'rank' THEN
      CASE WHEN ${numericCell} BETWEEN 1 AND 9007199254740991
        AND trunc(${numericCell}) = ${numericCell}
        THEN (${numericCell})::bigint END
      WHEN source.kind = 'score' THEN ${scoreCell(Prisma.sql`returned.value`)}
      ELSE CASE match."value" #>> '{}'
        WHEN 'Strong' THEN 0 WHEN 'Promising' THEN 1 WHEN 'Partial' THEN 2 WHEN 'Uncertain' THEN 3 END END`;
  // A person keeps their grade after a brief change until a re-check of them gives a new one.
  // Grade bands are 1000 apart; within a band the search's own score orders people, bounded
  // to 0–100 here only so an out-of-range score cannot cross into another band.
  const bandScore = (score: Prisma.Sql) => Prisma.sql`(100 - LEAST(100, GREATEST(0, ${score})))`;
  const rankingValue = Prisma.sql`CASE WHEN reviewer."roleRevisionId" IS NOT NULL THEN
    CASE reviewer.grade WHEN 'Strong' THEN 0 WHEN 'Promising' THEN 1000
      WHEN 'Partial' THEN 2000 ELSE 3000 END + COALESCE(${bandScore(Prisma.sql`reviewer.score`)}, 101)
    ELSE 6000 END`;
  const displayMatches = explicitSource
    ? Prisma.sql`match."rankValue",match."tierValue",match."scoreValue"`
    : Prisma.sql`NULL::bigint AS "rankValue",CASE reviewer.grade WHEN 'Strong' THEN 0 WHEN 'Promising' THEN 1 WHEN 'Partial' THEN 2 WHEN 'Uncertain' THEN 3 END AS "tierValue",reviewer.score AS "scoreValue"`;
  // A person the recruiter turned down for this role (not a fit, or passed) sorts after everyone
  // else in the grade orders; the grade itself and its group stay as the search gave them (P2).
  const recruiterOrdered = Prisma.sql`(${rankingValue} + CASE WHEN c.verdict->>'fit' = 'not_fit'
      OR c.consideration->>'operation' = 'pass' THEN ${RECRUITER_DECLINED_OFFSET} ELSE 0 END)`;
  const sortMatch =
    sort === "ranking"
      ? recruiterOrdered
      : !explicitSource && sort === "score"
        ? Prisma.sql`reviewer.score`
        : !explicitSource && sort === "tier"
          ? recruiterOrdered
          : !explicitSource && sort === "rank"
            ? Prisma.sql`NULL::bigint`
            : Prisma.sql`match.${Prisma.raw('"' + sort + 'Value"')}`;
  const fields = [
    ["name", "name"],
    ["title", "current_title"],
    ["company", "current_company"],
    ["location", "location"],
    ["linkedinUrl", "linkedin_url"],
    ["resumeUrl", "resume_url"],
    ["evidenceUrls", "evidence_urls"],
  ] as const;
  return Prisma.sql`WITH ${roleDirectoryMembershipSql(Prisma.sql`SELECT ${roleId}::text`, named)}, ${
    includeMatches
      ? Prisma.sql`exa_grades AS MATERIALIZED (${originalExaGradesSql([roleId])}),rank_page AS MATERIALIZED (
    SELECT ${
      displayScope?.sourceEffectId === undefined
        ? Prisma.sql`COALESCE((
        -- Scores compare within the newest saved result that carries them, so a later result
        -- without scores (a re-check, a contact lookup) does not hide the role's scores.
        SELECT page."effectId" FROM "recruiting_candidate_pages" page
        WHERE page."roleId" = ${roleId} ${sourceScope} AND EXISTS (
          SELECT 1 FROM "recruiting_candidate_occurrences" scored
          WHERE scored."pageId" = page."effectId"
            AND (scored."matchFields" ? 'match_score' OR scored."matchFields" ? 'score'))
        ORDER BY page."observedAt" DESC, page."effectId" DESC LIMIT 1), `
        : Prisma.empty
    }${
      rankDomainPageId === undefined
        ? Prisma.sql`(SELECT CASE WHEN count(*) = 1 THEN min("effectId") END FROM (
          SELECT "effectId" FROM "recruiting_candidate_pages" page WHERE "roleId" = ${roleId} ${sourceScope} LIMIT 2
        ) rank_pages)`
        : Prisma.sql`${rankDomainPageId}::text`
    }${displayScope?.sourceEffectId === undefined ? Prisma.sql`)` : Prisma.empty} AS "pageId"
  ), grade_pages AS MATERIALIZED (
    -- Grading batches answer one grade schema on 0–100 against the same requirements, so while
    -- the newest scored result is one of them, their scores compare across batches like one
    -- result. Read once per role, never per row.
    SELECT page."effectId", page."roleRevisionId" FROM "recruiting_candidate_pages" page
    JOIN "external_effects" e ON e."id" = page."effectId"
    LEFT JOIN "runs" r ON r."id" = e."runId"
    WHERE page."roleId" = ${roleId} ${sourceScope}
      -- Reviewer supports direct self-grades and provider-backed grading batches. The latter
      -- are identified by the scheduler's run nonce, not by returned tier labels.
      AND (starts_with(r."clientNonce", ${RECRUITING_GRADE_NONCE_PREFIX}) OR
        (e."kind" = 'recruiting_research' AND e."status" = 'completed'
          AND e."request"->>'operation' = 'save_grades'))
  ), rank_scope AS MATERIALIZED (
    -- Scores sort as the search sent them; they compare only within one saved result.
    SELECT rank_page."pageId",
      rank_page."pageId" IN (SELECT "effectId" FROM grade_pages) AS "gradeScope"
    FROM rank_page
  ),`
      : Prisma.empty
  } profile_fact_pages AS MATERIALIZED (
    -- This role's pages whose saved rows carry profile facts, looked up by the page key.
    -- Grades can repeat every display field without becoming the source of profile/media facts.
    SELECT page."effectId" AS "pageId" FROM "recruiting_candidate_pages" page
    WHERE page."roleId" = ${roleId} ${sourceScope} AND EXISTS (
      SELECT 1 FROM "recruiting_candidate_occurrences" facts
      WHERE facts."pageId" = page."effectId" AND facts."profileFacts" IS NOT NULL)
  ), base AS (
    SELECT c."roleId", c."candidateKey", c."shortlisted",
      to_char(c."shortlistedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "shortlistedAt",
      c."revision", c.verdict->>'fit' AS "recruiterVerdict", c."consideration",
      ${includeMatches ? Prisma.sql`${displayMatches},reviewer."pageId" AS "reviewerPageId", provider."pageId" AS "providerPageId", reviewer."roleRevisionId" AS "reviewerRoleRevisionId", reviewer.grade AS "reviewerGrade", reviewer.score AS "reviewerScore",reviewer.reason AS "gradeReason",reviewer."providerEffectId" AS "gradeProviderEffectId", provider.score AS "providerScore", provider."roleRevisionId" AS "providerRoleRevisionId", ${rankingValue} AS "rankingValue",` : Prisma.empty}
      ${matchSort ? Prisma.sql`${sortMatch} AS "matchValue",` : Prisma.empty}
      COALESCE(NULLIF(btrim(p.email),''),c."contactEmail",c."outreachEmail") AS email,
      CASE WHEN c."outreachOnly" THEN 'recruiter_outreach' END AS origin,
      p."pageId" AS "sourcePageId", p."rowIndex" AS "sourceRowIndex",
      ${Prisma.join(
        fields.map(([column]) =>
          column === "name"
            ? Prisma.sql`COALESCE(profile."name"->>'value', c."contactName") AS name`
            : column === "linkedinUrl"
              // A person the recruiter saved by link alone is keyed by that profile.
              ? Prisma.sql`COALESCE(profile."linkedinUrl"->>'value', CASE WHEN starts_with(c."candidateKey", 'linkedin:/in/')
                THEN 'https://www.linkedin.com' || substr(c."candidateKey", 10) END) AS "linkedinUrl"`
            : column === "evidenceUrls"
              ? Prisma.sql`profile.${Prisma.raw(`"${column}"`)}->'value' AS ${Prisma.raw(`"${column}"`)}`
              : Prisma.sql`profile.${Prisma.raw(`"${column}"`)}->>'value' AS ${Prisma.raw(`"${column}"`)}`,
        ),
      )},
      ${explicitSource ? Prisma.sql`profile."identifiedLinkedinUrl"` : Prisma.sql`profile."linkedinUrl"->>'value'`} IS NOT NULL AS "countIdentified",
      ARRAY(SELECT DISTINCT value->>'pageId' FROM (VALUES ${Prisma.join(
        fields.map(([column]) => Prisma.sql`(profile.${Prisma.raw(`"${column}"`)})`),
      )}) fields(value) WHERE value IS NOT NULL
      UNION SELECT profile."factsPageId" WHERE profile."factsPageId" IS NOT NULL
      ${
        includeMatches
          ? Prisma.sql`UNION SELECT reviewer."pageId" WHERE reviewer."pageId" IS NOT NULL
        UNION SELECT provider."pageId" WHERE provider."pageId" IS NOT NULL`
          : Prisma.empty
      }
      ${matchSort && sort !== "ranking" ? Prisma.sql`UNION SELECT match.${Prisma.raw(`"${sort}PageId"`)} WHERE match.${Prisma.raw(`"${sort}PageId"`)} IS NOT NULL` : Prisma.empty}) AS "profileSourcePageIds",
      COALESCE(p."issues", '[]'::jsonb) AS "issues",
      d."discoveryCount",
      to_char(d."firstDiscoveredAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "firstDiscoveredAt",
      to_char(d."lastDiscoveredAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastDiscoveredAt"
    FROM directory_people c
    LEFT JOIN LATERAL (
      SELECT o.* FROM "recruiting_candidate_occurrences" o
      JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
      WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey"
        ${sourceScope}
      ORDER BY page."observedAt" DESC, page."effectId" COLLATE "C" DESC, o."rowIndex" DESC LIMIT 1
    ) p ON true
    LEFT JOIN LATERAL (
      SELECT ${Prisma.join(
        fields.map(
          ([column, key]) => Prisma.sql`(array_agg(
            jsonb_build_object('value', o.${Prisma.raw(`"${column}"`)}, 'pageId', o."pageId")
            ORDER BY page."observedAt" DESC, page."effectId" COLLATE "C" DESC, o."rowIndex" DESC
          ) FILTER (WHERE NOT (o."issues" ? ${`missing_field:${key}`}) ${sourceScope}))[1] AS ${Prisma.raw(`"${column}"`)}`,
        ),
      )},
      (array_agg(o."pageId" ORDER BY page."observedAt" DESC, page."effectId" COLLATE "C" DESC, o."rowIndex" DESC)
        FILTER (WHERE o."pageId" IN (SELECT "pageId" FROM profile_fact_pages) ${sourceScope}))[1] AS "factsPageId"
      ${
        explicitSource
          ? Prisma.sql`, (array_agg(o."linkedinUrl"
        ORDER BY page."observedAt" DESC, page."effectId" COLLATE "C" DESC, o."rowIndex" DESC
      ) FILTER (WHERE NOT (o."issues" ? ${"missing_field:linkedin_url"})))[1] AS "identifiedLinkedinUrl"`
          : Prisma.empty
      }
      FROM "recruiting_candidate_occurrences" o
      JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
      WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey"
    ) profile ON true
    ${
      includeMatches
        ? Prisma.sql`LEFT JOIN LATERAL (
      SELECT
        (array_agg(m.value ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'rank'))[1] AS "rankValue",
        (array_agg(m.value ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'tier'))[1] AS "tierValue",
        (array_agg(m.value ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'score'))[1] AS "scoreValue",
        (array_agg(m."pageId" ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'rank'))[1] AS "rankPageId",
        (array_agg(m."pageId" ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'tier'))[1] AS "tierPageId",
        (array_agg(m."pageId" ORDER BY m."observedAt" DESC, m."pageId" COLLATE "C" DESC, m."rowIndex" DESC)
          FILTER (WHERE m.kind = 'score'))[1] AS "scorePageId"
      FROM (
        -- Reads the match cells stored on each occurrence; saved page JSON is never parsed here.
        SELECT o."pageId", page."observedAt", o."rowIndex", source.kind, ${matchValue} AS value
        FROM "recruiting_candidate_occurrences" o
        JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
        -- Legacy NULL rows were backfilled once (migration 20261129180000).
        CROSS JOIN LATERAL (SELECT COALESCE(o."matchFields", '{}'::jsonb) AS value) returned
        CROSS JOIN rank_scope
        CROSS JOIN LATERAL (SELECT page."effectId" IN (SELECT "effectId" FROM grade_pages) AS yes) grading
        CROSS JOIN LATERAL (VALUES
          ('rank', ${rankCell},
            (rank_scope."pageId" IS NULL OR page."effectId" = rank_scope."pageId") AND
            (returned.value ? 'updated_rank' OR returned.value ? 'overall_rank' OR
              (rank_scope."pageId" IS NOT NULL AND
                (returned.value ? 'rank' OR returned.value ? 'batch_rank' OR returned.value ? 'rank_this_batch_only')))),
          ('tier', to_jsonb(c."grade"), o."pageId" = c."gradedPageId"),
          ('score', CASE WHEN returned.value ? 'match_score' THEN returned.value -> 'match_score'
            ELSE returned.value -> 'score' END,
            (returned.value ? 'match_score' OR returned.value ? 'score') AND
            ((rank_scope."pageId" IS NOT NULL AND page."effectId" = rank_scope."pageId") OR
              (rank_scope."gradeScope" AND grading.yes)))
        ) source(kind, cell, present)
        CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(source.cell) = 'object' AND source.cell ? 'value'
          THEN source.cell->'value' ELSE source.cell END AS "value") match
        WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey"
          ${sourceScope}
          AND source.present
      ) m
    ) match ON true
    LEFT JOIN exa_grades reviewer ON reviewer."roleId"=c."roleId" AND reviewer."candidateKey"=c."candidateKey"
    LEFT JOIN LATERAL (
      -- Use exactly the visible score projection: one saved provider result, never an older
      -- per-person score outside rank_scope. Reviewer batches have their own projection above.
      SELECT page."effectId" AS "pageId", page."roleRevisionId", match."scoreValue" AS score
      FROM "recruiting_candidate_pages" page
      ${optionalGradeSource}
      WHERE page."effectId" = match."scorePageId" AND match."scoreValue" IS NOT NULL
        AND page."effectId" NOT IN (SELECT "effectId" FROM grade_pages)
    ) provider ON true`
        : Prisma.empty
    }
    LEFT JOIN LATERAL (
      -- A grade saved for a person is not a search finding them again: with graders saving five
      -- at a time, half of a role's "found again" count was its own grading (play, 11-25).
      SELECT (count(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM "external_effects" graded WHERE graded."id" = page."effectId"
            AND graded."kind" = 'recruiting_research'
            AND graded."request"->>'operation' = 'save_grades')))::int AS "discoveryCount",
        min(page."observedAt") AS "firstDiscoveredAt",
        max(page."observedAt") AS "lastDiscoveredAt"
      FROM "recruiting_candidate_occurrences" o
      JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
      WHERE o."roleId" = c."roleId" AND o."candidateKey" = c."candidateKey"
    ) d ON true
    WHERE c."roleId" = ${roleId}
  )`;
}

type CandidateQueryRow = {
  origin: "recruiter_outreach" | null;
  email: string | null;
  recruiterVerdict: "good_example" | "not_fit" | null;
  consideration: Prisma.JsonValue | null;
  reviewerPageId?: string | null;
  providerPageId?: string | null;
  reviewerRoleRevisionId?: string | null;
  gradeReason?: string | null;
  gradeProviderEffectId?: string | null;
  reviewerGrade?: string | null;
  reviewerScore?: unknown;
  providerScore?: unknown;
  providerRoleRevisionId?: string | null;
  rankingValue?: unknown;
  matchValue?: unknown;
  rankValue?: unknown;
  tierValue?: unknown;
  scoreValue?: unknown;
  sourcePageId: string | null;
  sourceRowIndex: number | null;
  profileSourcePageIds: string[];
  countIdentified: boolean;
  roleId: string;
  candidateKey: string;
  name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  linkedinUrl: string | null;
  resumeUrl: string | null;
  evidenceUrls: unknown;
  issues: unknown;
  shortlisted: boolean;
  shortlistedAt: string | null;
  revision: number;
  discoveryCount: number;
  firstDiscoveredAt: string | null;
  lastDiscoveredAt: string | null;
  sortValue: string;
};

async function candidateProfilePages(
  tx: Tx,
  actor: Actor,
  roleId: string,
  rows: Pick<CandidateQueryRow, "sourcePageId" | "profileSourcePageIds">[],
) {
  const pageIds = [
    ...new Set(
      rows.flatMap((row) => [
        ...(row.sourcePageId ? [row.sourcePageId] : []),
        ...row.profileSourcePageIds,
      ]),
    ),
  ];
  const pages = new Map(
    (pageIds.length
      ? await tx.recruitingCandidatePage.findMany({
          where: { roleId, effectId: { in: pageIds } },
          include: { effect: { select: { request: true } } },
        })
      : []
    ).map((page) => [page.effectId, page]),
  );
  if (pages.size !== pageIds.length) throw new IsolationError();
  for (const page of pages.values()) {
    if (page.roleId !== roleId) throw new IsolationError();
  }
  await candidatePageArtifacts(tx, actor, [...pages.values()]);
  return pages;
}

async function crmReadTarget(
  tx: Tx,
  actor: Actor,
  run: { id: string; threadId: string; botId: string },
  effectId: string,
) {
  const effect = await tx.externalEffect.findFirst({
    where: { id: effectId, spaceId: actor.spaceId, status: "completed" },
  });
  if (!effect) throw new IsolationError();
  const owner = effect.runId === run.id ? run : await requireRun(tx, actor, effect.runId);
  const target = extractRecruitingCrmTarget(effect);
  if (!target || owner.threadId !== run.threadId || owner.botId !== run.botId)
    throw new IsolationError();
  return target;
}

async function internalCrmEffectRun(
  tx: Tx,
  actor: Actor,
  effect: { id: string; runId: string; status: string; request: unknown },
  authorizedRun?: Awaited<ReturnType<typeof requireRun>>,
) {
  const run =
    authorizedRun?.id === effect.runId ? authorizedRun : await requireRun(tx, actor, effect.runId);
  const card = await tx.message.findFirst({
    where: {
      runId: run.id,
      role: "bot",
      blocks: { array_contains: [{ approvalEffectId: effect.id }] },
    },
    select: { id: true },
  });
  const answer = await tx.event.findFirst({
    where: {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.approval.answered",
      payload: { path: ["effectId"], equals: effect.id },
    },
  });
  // Internal record keeping is autonomous; an existing card still owns its exact decision.
  const requiresHumanApproval = effect.status === "approved" || Boolean(card || answer);
  if (requiresHumanApproval) await approvalAnswerProof(tx, actor, effect, run);
  return { run, requiresHumanApproval };
}

/**
 * A role's CRM binding as its completed receipt saved it. The target was checked when the binding
 * was saved; reading it does not re-derive it from the CRM read it came from.
 */
async function crmBindingReceipt(tx: Tx, actor: Actor, roleId: string, effectId: string) {
  const effect = await tx.externalEffect.findFirst({
    where: {
      id: effectId,
      spaceId: actor.spaceId,
      status: "completed",
      kind: "recruiting_crm_target",
    },
  });
  if (effect?.kind !== "recruiting_crm_target" || effect.status !== "completed")
    throw new IsolationError();
  await requireRun(tx, actor, effect.runId);
  const saved = effect.result as {
    status?: unknown;
    roleId?: unknown;
    bindingEffectId?: unknown;
    target?: unknown;
  } | null;
  const target = RecruitingCrmTargetSchema.safeParse(saved?.target);
  if (
    saved?.status !== "connected" ||
    saved.roleId !== roleId ||
    saved.bindingEffectId !== effect.id ||
    !target.success
  )
    throw new IsolationError();
  return { status: "connected" as const, roleId, bindingEffectId: effect.id, target: target.data };
}

async function currentCrmServer(
  tx: Tx,
  actor: Actor,
  run: { botId: string },
  target: RecruitingCrmTarget,
) {
  const server = await tx.mcpServer.findFirst({
    where: { id: target.mcpServerId, spaceId: actor.spaceId, userId: actor.userId, enabled: true },
  });
  const assignment = await tx.botMcpServer.findFirst({
    where: {
      botId: run.botId,
      serverId: target.mcpServerId,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  const allowed = assignment?.allowedTools;
  if (
    !server?.enabled ||
    server.revision !== target.serverRevision ||
    !assignment ||
    (!assignment.allowAllTools &&
      (!Array.isArray(allowed) ||
        !["get_crm_role", "crm_import_candidate"].every((tool) => allowed.includes(tool))))
  )
    throw new IsolationError();
}

async function nativeMcpReadProof(
  tx: Tx,
  actor: Actor,
  runId: string,
  route: { connectorId: string; resourceId: string; resourceRevision: number; toolName: string },
  args:
    | Record<string, unknown>
    | ((args: Record<string, unknown>, result: Record<string, unknown>) => boolean),
) {
  // ponytail: compare this run's native envelopes in O(n); index by route if long runs require it.
  const effects = await tx.externalEffect.findMany({
    where: { spaceId: actor.spaceId, runId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const seenQueries = new Set<string>();
  for (const effect of effects) {
    if (effect.spaceId !== actor.spaceId || effect.runId !== runId) throw new IsolationError();
    const marker = "__rakazoCatalogTool";
    const direct = boundDirectApprovalDetails(effect.request, marker);
    const catalog = catalogApprovalDetails(effect.request, marker);
    const nativeArgs = direct?.args ?? catalog?.args.arguments;
    if (!nativeArgs || typeof nativeArgs !== "object" || Array.isArray(nativeArgs)) continue;
    const readArgs = nativeArgs as Record<string, unknown>;
    // p_review verifies an additional audit receipt for the same pipeline read. A newer
    // failed verification must block an older successful snapshot too.
    const expectedArgs =
      typeof args === "function"
        ? readArgs
        : route.toolName === "get_crm_candidate_review" && "p_review" in readArgs
          ? { ...args, p_review: readArgs.p_review }
          : args;
    const expected = direct
      ? boundDirectApprovalRequest(route, expectedArgs, marker)
      : catalog && ["connectors_execute_tool", "mcp_execute_tool"].includes(catalog.toolName)
        ? catalogApprovalRequest(
            catalog.toolName,
            {
              id: `${route.resourceId}:${encodeURIComponent(route.toolName)}`,
              arguments: expectedArgs,
            },
            marker,
            route,
          )
        : null;
    if (!expected || stableJsonValue(effect.request) !== stableJsonValue(expected)) continue;
    // Discovery considers only the newest native receipt for each exact query,
    // including failed or empty reads; a different query can still prove the target.
    const queryKey = stableJsonValue(expectedArgs);
    if (seenQueries.has(queryKey)) continue;
    seenQueries.add(queryKey);
    const result = effect.result;
    if (
      effect.status !== "completed" ||
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      (result.isError !== undefined && result.isError !== false) ||
      result.error !== undefined
    ) {
      if (typeof args === "function") continue;
      return null;
    }
    if (typeof args === "function" && !args(readArgs, result)) continue;
    return { effectId: effect.id, result };
  }
  return null;
}

/** Display only a canonical CRM target read by this bot; the write keeps its original payload. */
export async function readNativeCrmWriteApproval(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & { threadId: string; botId: string },
  input: {
    route: { connectorId: string; resourceId: string; resourceRevision: number; toolName: string };
    args: Record<string, unknown>;
  },
) {
  const { route, args } = input;
  const stage = route.toolName === "crm_update_candidate_stage";
  const binding = route.toolName === "crm_bind_candidate_role";
  if (
    route.connectorId !== "mcp" ||
    (!binding && !stage && route.toolName !== "crm_append_candidate_note") ||
    !route.resourceId?.trim() ||
    !Number.isSafeInteger(route.resourceRevision) ||
    route.resourceRevision < 1 ||
    ![
      args.p_org,
      args.p_candidate,
      args.p_role,
      ...(binding ? [] : [args.p_expected_updated_at]),
    ].every((value) => typeof value === "string" && value.trim()) ||
    (binding
      ? ![args.p_org, args.p_candidate, args.p_role].every(
          (value) => RecruitingCrmImportArgsSchema.shape.p_org.safeParse(value).success,
        )
      : stage
        ? ![args.p_expected_stage, args.p_stage].every(
            (value) => value === null || typeof value === "string",
          )
        : (args.p_expected_notes !== null && typeof args.p_expected_notes !== "string") ||
          typeof args.p_note !== "string" ||
          !args.p_note.trim())
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run } = await lockLiveRecruitingRun(tx, actor, trusted.runId);
    requireLiveRun(run);
    if (run.threadId !== trusted.threadId || run.botId !== trusted.botId)
      throw new IsolationError();
    await requireReplyAssignment(tx, actor, run, route.resourceId, route.resourceRevision, [
      ...(binding ? ["list_crm_candidates", "get_crm_role"] : ["get_crm_candidate_review"]),
      route.toolName,
    ]);
    if (binding) {
      const proof = await nativeMcpReadProof(
        tx,
        actor,
        run.id,
        { ...route, toolName: "list_crm_candidates" },
        (readArgs, result) => {
          const data = result.structuredContent as { data?: { rows?: unknown } } | undefined;
          return (
            readArgs.p_org === args.p_org &&
            Array.isArray(data?.data?.rows) &&
            data.data.rows.some(
              (row) =>
                row &&
                typeof row === "object" &&
                !Array.isArray(row) &&
                row.candidate_id === args.p_candidate,
            )
          );
        },
      );
      const rows = (
        proof?.result.structuredContent as
          | { data?: { rows?: Record<string, unknown>[] } }
          | undefined
      )?.data?.rows;
      const candidates = rows?.filter((row) => row?.candidate_id === args.p_candidate);
      const roleProof = await nativeMcpReadProof(
        tx,
        actor,
        run.id,
        { ...route, toolName: "get_crm_role" },
        { p_org: args.p_org, p_role: args.p_role },
      );
      const role = (
        roleProof?.result.structuredContent as { data?: Record<string, unknown> } | undefined
      )?.data;
      if (
        candidates?.length !== 1 ||
        !role ||
        typeof role !== "object" ||
        Array.isArray(role) ||
        role.role_spec_id !== args.p_role ||
        !RecruitingCrmImportArgsSchema.shape.p_org.safeParse(role.client_id).success ||
        ![candidates[0]?.full_name, role.role_label, role.client_label].every(
          (value) =>
            typeof value === "string" && value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
        )
      )
        throw new IsolationError();
      return {
        candidateName: candidates[0]!.full_name as string,
        roleTitle: role.role_label as string,
        clientName: role.client_label as string,
      };
    }
    const proof = await nativeMcpReadProof(
      tx,
      actor,
      run.id,
      { ...route, toolName: "get_crm_candidate_review" },
      { p_org: args.p_org, p_candidate: args.p_candidate },
    );
    const result = proof?.result;
    const structured =
      result && typeof result === "object" && !Array.isArray(result)
        ? result.structuredContent
        : null;
    const row =
      structured && typeof structured === "object" && !Array.isArray(structured)
        ? structured.data
        : null;
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      row.organization_id !== args.p_org ||
      row.candidate_id !== args.p_candidate ||
      row.role_spec_id !== args.p_role ||
      row.updated_at !== args.p_expected_updated_at ||
      ![row.candidate_full_name, row.canonical_role_title].every(
        (value) =>
          typeof value === "string" && value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
      ) ||
      (stage ? row.stage !== args.p_expected_stage : row.notes !== args.p_expected_notes)
    )
      throw new IsolationError();
    return {
      candidateName: row.candidate_full_name as string,
      roleTitle: row.canonical_role_title as string,
      ...(stage
        ? {
            currentStage: args.p_expected_stage as string | null,
            newStage: args.p_stage as string | null,
          }
        : { note: args.p_note as string }),
    };
  });
}

/** Retained native source identity only: this grants neither freshness nor send approval. */
export async function readNativeReplyEmailProof(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: {
    route: {
      connectorId: "mcp";
      resourceId: string;
      resourceRevision: number;
      toolName: "reply_to_email";
    };
    replyToEmailId: string;
  },
) {
  const route = input?.route;
  if (
    route?.connectorId !== "mcp" ||
    route.toolName !== "reply_to_email" ||
    typeof route.resourceId !== "string" ||
    !route.resourceId.trim() ||
    !Number.isSafeInteger(route.resourceRevision) ||
    route.resourceRevision < 1 ||
    typeof input.replyToEmailId !== "string" ||
    !input.replyToEmailId.trim()
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run } = await lockLiveRecruitingRun(tx, actor, trusted.runId);
    requireLiveRun(run);
    const server = await tx.mcpServer.findFirst({
      where: { id: route.resourceId, spaceId: actor.spaceId, userId: actor.userId, enabled: true },
    });
    const assignment = await tx.botMcpServer.findFirst({
      where: {
        serverId: route.resourceId,
        botId: run.botId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    });
    const allowed = assignment?.allowedTools;
    if (
      !server?.enabled ||
      server.id !== route.resourceId ||
      server.spaceId !== actor.spaceId ||
      server.userId !== actor.userId ||
      server.revision !== route.resourceRevision ||
      !assignment ||
      (!assignment.allowAllTools &&
        (!Array.isArray(allowed) ||
          !["get_email", "reply_to_email"].every((tool) => allowed.includes(tool))))
    )
      throw new IsolationError();
    const readRoute = {
      connectorId: "mcp",
      resourceId: route.resourceId,
      resourceRevision: route.resourceRevision,
      toolName: "get_email",
    };
    return nativeMcpReadProof(tx, actor, run.id, readRoute, { id: input.replyToEmailId });
  });
}

export async function getRecruitingCrmTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { runId: string; roleId: string },
) {
  return prisma.$transaction(async (tx) => {
    const run = await requireRun(tx, actor, input.runId);
    const thread = await requireThread(tx, actor, run.threadId);
    const role = await requireRole(tx, actor, input.roleId);
    if (thread.activeRecruitingRoleId !== role.id) throw new IsolationError();
    const attached = await attachedCrmTarget(tx, actor, role.id, thread.id);
    const bound = role.crmBindingEffectId
      ? await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId)
      : null;
    return {
      roleId: role.id,
      bindingEffectId: bound?.bindingEffectId ?? null,
      target: attached ?? bound?.target ?? null,
    };
  });
}

async function prepareCrmBinding(
  tx: Tx,
  actor: Actor,
  trusted: RecruitingRunContext,
  input: ReturnType<typeof RecruitingCrmBindingInputSchema.parse>,
) {
  const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId);
  requireLiveRun(run);
  if (run.threadId !== trusted.threadId || run.botId !== trusted.botId) throw new IsolationError();
  const role = await requireRole(tx, actor, input.roleId, true);
  if (thread.activeRecruitingRoleId !== role.id) throw new IsolationError();
  if (
    role.revision !== input.expectedRoleRevision ||
    (role.crmBindingEffectId ?? null) !== input.expectedBindingEffectId
  )
    throw new RecruitingConflictError();
  const target = await crmReadTarget(tx, actor, run, input.crmRoleReadEffectId);
  await currentCrmServer(tx, actor, run, target);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.userId, actor.spaceId, target.mcpServerId, target.organizationId, target.crmRoleId])}, 3))`;
  const attachments = await tx.recruitingCrmWorkspaceAttachment.findMany({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      OR: [
        { roleId: role.id },
        {
          mcpServerId: target.mcpServerId,
          organizationId: target.organizationId,
          crmRoleId: target.crmRoleId,
        },
      ],
    },
  });
  if (
    attachments.some(
      (row) =>
        row.roleId !== role.id ||
        row.mcpServerId !== target.mcpServerId ||
        row.organizationId !== target.organizationId ||
        row.crmRoleId !== target.crmRoleId,
    )
  )
    throw new RecruitingConflictError();
  const duplicate = await tx.recruitingRole.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      id: { not: role.id },
      crmBindingEffect: {
        status: "completed",
        kind: "recruiting_crm_target",
        AND: [
          { result: { path: ["target", "mcpServerId"], equals: target.mcpServerId } },
          { result: { path: ["target", "organizationId"], equals: target.organizationId } },
          { result: { path: ["target", "crmRoleId"], equals: target.crmRoleId } },
        ],
      },
    },
  });
  if (duplicate) throw new RecruitingConflictError();
  return { target, roleTitle: role.title, role, run };
}

export async function prepareRecruitingCrmBinding(
  prisma: PrismaClient,
  actor: Actor,
  trusted: RecruitingRunContext,
  raw: unknown,
) {
  const input = RecruitingCrmBindingInputSchema.parse(raw);
  return prisma.$transaction(async (tx) => {
    const { target, roleTitle } = await prepareCrmBinding(tx, actor, trusted, input);
    return { target, roleTitle };
  });
}

export async function executeRecruitingCrmBinding(
  prisma: PrismaClient,
  actor: Actor,
  trusted: RecruitingRunContext & { effectId: string; effectRequest: unknown },
  raw: unknown,
) {
  const input = RecruitingCrmBindingInputSchema.parse(raw);
  if (stableJsonValue(input) !== stableJsonValue(trusted.effectRequest)) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    if (run.threadId !== trusted.threadId || run.botId !== trusted.botId)
      throw new IsolationError();
    const role = await requireRole(tx, actor, input.roleId, true);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR UPDATE`,
    );
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: trusted.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_crm_target",
      },
    });
    if (
      effect?.kind !== "recruiting_crm_target" ||
      effect.runId !== run.id ||
      stableJsonValue(effect.request) !== stableJsonValue(input)
    )
      throw new IsolationError();
    if (effect.status === "completed") return crmBindingReceipt(tx, actor, role.id, effect.id);
    if (effect.status !== "executing") throw new IsolationError();
    const { target } = await prepareCrmBinding(tx, actor, trusted, input);
    await internalCrmEffectRun(tx, actor, effect, run);
    const changed = await tx.recruitingRole.updateMany({
      where: {
        id: role.id,
        spaceId: actor.spaceId,
        userId: actor.userId,
        revision: input.expectedRoleRevision,
        currentRevisionId: role.currentRevisionId,
        crmBindingEffectId: input.expectedBindingEffectId,
      },
      data: { crmBindingEffectId: effect.id },
    });
    if (changed.count !== 1) throw new RecruitingConflictError();
    const result = {
      status: "connected" as const,
      roleId: role.id,
      bindingEffectId: effect.id,
      target,
    };
    const completed = await tx.externalEffect.updateMany({
      where: { id: effect.id, spaceId: actor.spaceId, runId: run.id, status: "executing" },
      data: { status: "completed", result },
    });
    if (completed.count !== 1) throw new IsolationError();
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.recorded",
      payload: { effectId: effect.id, tool: "recruiting_crm_target", ...result },
    });
    return result;
  });
}

async function crmImportSource(
  tx: Tx,
  actor: Actor,
  input: RecruitingCrmImportInput,
  verifiedPages?: ReadonlyMap<
    string,
    Prisma.RecruitingCandidatePageGetPayload<Record<string, never>>
  >,
  source?: Prisma.RecruitingCandidateOccurrenceGetPayload<{ include: { page: true } }>,
) {
  const occurrence =
    source ??
    (await tx.recruitingCandidateOccurrence.findUnique({
      where: { pageId_rowIndex: { pageId: input.sourceEffectId, rowIndex: input.rowIndex } },
      include: { page: true },
    }));
  if (
    !occurrence ||
    occurrence.pageId !== input.sourceEffectId ||
    occurrence.rowIndex !== input.rowIndex ||
    occurrence.roleId !== input.roleId ||
    occurrence.candidateKey !== input.candidateKey
  )
    throw new IsolationError();
  const { page } = occurrence;
  const verified = verifiedPages?.get(page.effectId);
  if (
    !verified ||
    verified.effectId !== page.effectId ||
    verified.roleId !== input.roleId ||
    verified.roleId !== page.roleId ||
    verified.roleRevisionId !== page.roleRevisionId ||
    verified.artifactId !== page.artifactId ||
    verified.artifactHash !== page.artifactHash ||
    verified.rowCount !== page.rowCount ||
    verified.requestCursor !== page.requestCursor
  )
    await candidatePageArtifacts(tx, actor, [page]);
  if (page.rowCount === null || input.rowIndex >= page.rowCount) throw new IsolationError();
  const identity = occurrence.linkedinUrl
    ? recruitingCalibrationIdentity(occurrence.linkedinUrl)
    : null;
  if (!identity || occurrence.candidateKey !== `linkedin:${identity}` || !occurrence.name?.trim())
    throw new IsolationError();
  return occurrence;
}

function crmImportArgs(
  target: RecruitingCrmTarget,
  source: Prisma.RecruitingCandidateOccurrenceGetPayload<{ include: { page: true } }>,
) {
  return RecruitingCrmImportArgsSchema.parse({
    p_org: target.organizationId,
    p_role: target.crmRoleId,
    p_name: source.name,
    p_linkedin_url: source.linkedinUrl,
    p_source_file: `rakazo:artifact:${source.page.artifactId}:sha256:${source.page.artifactHash}:row:${source.rowIndex}`,
    ...(source.title ? { p_title: source.title } : {}),
    ...(source.company ? { p_company: source.company } : {}),
    ...(source.location ? { p_location: source.location } : {}),
  });
}

function assertCrmImportRequest(
  request: unknown,
  route: { connectorId: string; resourceId: string; resourceRevision: number; toolName: string },
  args: Record<string, unknown>,
) {
  const direct = boundDirectApprovalDetails(request, "__rakazoCatalogTool");
  const catalog = catalogApprovalDetails(request, "__rakazoCatalogTool");
  const expected = direct
    ? boundDirectApprovalRequest(route, args, "__rakazoCatalogTool")
    : catalog
      ? catalogApprovalRequest(
          catalog.toolName,
          { id: `${route.resourceId}:${encodeURIComponent(route.toolName)}`, arguments: args },
          "__rakazoCatalogTool",
          route,
        )
      : null;
  if (!expected || stableJsonValue(request) !== stableJsonValue(expected))
    throw new IsolationError();
}

function crmImportKey(input: RecruitingCrmImportInput) {
  return `recruiting-crm-import:${stableJsonValue([input.bindingEffectId, input.sourceEffectId, input.rowIndex])}`;
}

async function crmImportContext(
  tx: Tx,
  actor: Actor,
  trusted: LiveRunRef & { approvedEffectId?: string },
  raw: RecruitingCrmImportInput | null,
) {
  const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
  let input = raw;
  if (trusted.approvedEffectId) {
    const approvedLink = await tx.recruitingCrmImport.findUnique({
      where: { effectId: trusted.approvedEffectId },
      include: { occurrence: true },
    });
    if (approvedLink) {
      const approved = await tx.externalEffect.findFirst({
        where: {
          id: trusted.approvedEffectId,
          spaceId: actor.spaceId,
          runId: run.id,
          status: "approved",
        },
      });
      if (approved?.status !== "approved" || approved.runId !== run.id) throw new IsolationError();
      await approvalAnswerProof(tx, actor, approved);
      input = {
        roleId: approvedLink.occurrence.roleId,
        candidateKey: approvedLink.occurrence.candidateKey,
        bindingEffectId: approvedLink.bindingEffectId,
        sourceEffectId: approvedLink.pageId,
        rowIndex: approvedLink.rowIndex,
      };
    }
  }
  if (input === null) return null;
  input = RecruitingCrmImportInputSchema.parse(input);
  const role = await requireRole(tx, actor, input.roleId, true, thread);
  const binding = await crmBindingReceipt(tx, actor, role.id, input.bindingEffectId);
  const source = await crmImportSource(tx, actor, input);
  const args = crmImportArgs(binding.target, source);
  const route = {
    connectorId: "mcp",
    resourceId: binding.target.mcpServerId,
    resourceRevision: binding.target.serverRevision,
    toolName: "crm_import_candidate",
  };
  const link = await tx.recruitingCrmImport.findUnique({
    where: {
      bindingEffectId_pageId_rowIndex: {
        bindingEffectId: input.bindingEffectId,
        pageId: input.sourceEffectId,
        rowIndex: input.rowIndex,
      },
    },
    include: { effect: true },
  });
  const effect = link?.effect;
  if (effect) {
    if (effect.runId !== run.id) await requireRun(tx, actor, effect.runId, thread);
    if (effect.spaceId !== actor.spaceId || effect.idempotencyKey !== crmImportKey(input))
      throw new IsolationError();
    assertCrmImportRequest(effect.request, route, args);
  }
  if (!effect || (effect.runId === run.id && ["intended", "approved"].includes(effect.status))) {
    requireLiveRun(run);
    if (
      thread.activeRecruitingRoleId !== role.id ||
      role.crmBindingEffectId !== input.bindingEffectId
    )
      throw new RecruitingConflictError();
    await currentCrmServer(tx, actor, run, binding.target);
  } else if (effect.status === "executing") requireLiveRun(run);
  return { input, target: binding.target, args, route, effect, run };
}

export async function resolveRecruitingCrmImport(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & { approvedEffectId?: string },
  input: RecruitingCrmImportInput | null,
) {
  return prisma.$transaction(async (tx) => {
    const resolved = await crmImportContext(tx, actor, trusted, input);
    if (!resolved) return null;
    const { run: _run, ...result } = resolved;
    return result;
  });
}

export async function admitRecruitingCrmImport(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: RecruitingCrmImportInput,
  native: { effectKind: string; effectRequest: unknown },
) {
  return prisma.$transaction(async (tx) => {
    const resolved = await crmImportContext(tx, actor, trusted, input);
    if (!resolved) throw new IsolationError();
    let { effect } = resolved;
    if (!effect) {
      if (!native.effectKind) throw new IsolationError();
      assertCrmImportRequest(native.effectRequest, resolved.route, resolved.args);
      if (await tx.externalEffect.findUnique({ where: { idempotencyKey: crmImportKey(input) } }))
        throw new IsolationError();
      effect = await tx.externalEffect.create({
        data: {
          spaceId: actor.spaceId,
          runId: trusted.runId,
          kind: native.effectKind,
          idempotencyKey: crmImportKey(input),
          status: "intended",
          request: native.effectRequest as Prisma.InputJsonValue,
        },
      });
      await tx.recruitingCrmImport.create({
        data: {
          effectId: effect.id,
          bindingEffectId: input.bindingEffectId,
          pageId: input.sourceEffectId,
          rowIndex: input.rowIndex,
        },
      });
    }
    if (effect.status === "completed") return { status: "completed" as const, effect };
    if (effect.status === "denied") return { status: "denied" as const, effect };
    if (effect.status === "uncertain") return { status: "unknown" as const, effect };
    const owner =
      effect.runId === resolved.run.id
        ? resolved.run
        : await tx.run.findUniqueOrThrow({
            where: { id: effect.runId },
            select: { status: true },
          });
    const live = ["queued", "leased", "running", "waiting_input"].includes(owner.status);
    if (effect.runId !== trusted.runId && live) return { status: "busy" as const, effect };
    if (effect.status === "executing") return { status: "unknown" as const, effect };
    if (
      effect.runId !== trusted.runId &&
      effect.status === "intended" &&
      ["failed", "completed"].includes(owner.status)
    ) {
      requireLiveRun(resolved.run);
      const thread = await requireThread(tx, actor, resolved.run.threadId);
      const role = await requireRole(tx, actor, input.roleId, false, thread);
      if (
        thread.activeRecruitingRoleId !== role.id ||
        role.crmBindingEffectId !== input.bindingEffectId
      )
        throw new RecruitingConflictError();
      await currentCrmServer(tx, actor, resolved.run, resolved.target);
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${effect.id} FOR UPDATE`,
      );
      const pending = await tx.externalEffect.findFirst({
        where: { id: effect.id, spaceId: actor.spaceId, runId: effect.runId, status: "intended" },
      });
      if (!pending) return { status: "busy" as const, effect };
      if (
        pending.kind !== native.effectKind ||
        pending.idempotencyKey !== crmImportKey(input) ||
        stableJsonValue(pending.request) !== stableJsonValue(native.effectRequest)
      )
        throw new IsolationError();
      assertCrmImportRequest(pending.request, resolved.route, resolved.args);
      const history = await internalCrmEffectRun(tx, actor, pending);
      if (
        history.run.threadId !== resolved.run.threadId ||
        history.run.botId !== resolved.run.botId
      )
        throw new IsolationError();
      if (history.requiresHumanApproval) return { status: "stopped" as const, effect };
      const transferred = await tx.externalEffect.updateMany({
        where: {
          id: pending.id,
          spaceId: actor.spaceId,
          runId: history.run.id,
          status: "intended",
          kind: native.effectKind,
          request: { equals: pending.request as Prisma.InputJsonValue },
          run: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            threadId: resolved.run.threadId,
            botId: resolved.run.botId,
            status: { in: ["failed", "completed"] },
          },
        },
        data: { runId: resolved.run.id },
      });
      if (transferred.count !== 1) return { status: "busy" as const, effect };
      effect = { ...pending, runId: resolved.run.id };
      await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: resolved.run.threadId,
        botId: resolved.run.botId,
        runId: resolved.run.id,
        type: "effect.reconciled",
        payload: { effectId: effect.id, previousRunId: history.run.id, kind: effect.kind },
      });
      return { status: "ready" as const, effect };
    }
    if (
      effect.runId !== trusted.runId ||
      ["cancelled", "failed", "completed"].includes(owner.status)
    )
      return { status: "stopped" as const, effect };
    if (
      !["intended", "approved"].includes(effect.status) ||
      effect.kind !== native.effectKind ||
      stableJsonValue(effect.request) !== stableJsonValue(native.effectRequest)
    )
      throw new IsolationError();
    return { status: "ready" as const, effect };
  });
}

export async function claimRecruitingCrmImport(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: RecruitingCrmImportInput,
  native: {
    effectId: string;
    effectKind: string;
    effectRequest: unknown;
    from: "approved" | "intended";
  },
) {
  return prisma.$transaction(async (tx) => {
    const resolved = await crmImportContext(tx, actor, trusted, input);
    if (!resolved?.effect) throw new IsolationError();
    requireLiveRun(resolved.run);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${native.effectId} FOR UPDATE`,
    );
    const effect = await tx.externalEffect.findFirst({
      where: { id: native.effectId, spaceId: actor.spaceId, runId: trusted.runId },
    });
    if (
      !effect ||
      effect.id !== resolved.effect.id ||
      effect.kind !== native.effectKind ||
      effect.runId !== trusted.runId ||
      stableJsonValue(effect.request) !== stableJsonValue(native.effectRequest)
    )
      throw new IsolationError();
    if (effect.status !== native.from || !["approved", "intended"].includes(native.from))
      return false;
    assertCrmImportRequest(effect.request, resolved.route, resolved.args);
    await internalCrmEffectRun(tx, actor, effect, resolved.run);
    const changed = await tx.externalEffect.updateMany({
      where: {
        id: effect.id,
        spaceId: actor.spaceId,
        runId: trusted.runId,
        status: native.from,
        request: { equals: effect.request as Prisma.InputJsonValue },
      },
      data: { status: "executing" },
    });
    return changed.count === 1;
  });
}

type ReplyLink = Prisma.RecruitingReplyGetPayload<{
  include: { effect: true; roleRevision: true };
}>;

type NativeReplyTarget = Pick<
  RecruitingReplyTarget,
  "mcpServerId" | "serverRevision" | "replyToEmailId"
> & { recipient: string };
type ReplyTarget = RecruitingReplyTarget | NativeReplyTarget;
type NativeReplyScope = {
  roleId: string;
  roleRevisionId: string;
  expectedRoleRevision: number;
  bindingEffectId: string;
  candidateId: string;
  emailReadEffectId: string;
  crmContextReadEffectId: string;
  membershipReadEffectId: string;
};

// Server-owned evidence lives beside the native envelope, never in provider arguments.
function replyScope(request: unknown): NativeReplyScope | undefined {
  if (!Array.isArray(request)) return;
  const payload = request[request.length === 4 ? 3 : 2];
  return payload && typeof payload === "object" ? payload.recruitingReply : undefined;
}
function replyEnvelope(request: unknown, scope?: NativeReplyScope) {
  if (!Array.isArray(request)) throw new IsolationError();
  const index = request.length === 4 ? 3 : 2;
  const payload = request[index];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new IsolationError();
  const { recruitingReply: _scope, ...native } = payload;
  const result = [...request];
  result[index] = scope ? { ...native, recruitingReply: scope } : native;
  return result;
}

function replyNativeCall(request: unknown, operation: string) {
  const direct = boundDirectApprovalDetails(request, "__rakazoCatalogTool");
  const catalog = catalogApprovalDetails(request, "__rakazoCatalogTool");
  const saved = direct?.route ?? catalog?.route;
  const args = direct?.args ?? catalog?.args.arguments;
  if (
    saved?.connectorId !== "mcp" ||
    saved.toolName !== operation ||
    !saved.resourceId.trim() ||
    typeof saved.resourceRevision !== "number" ||
    !Number.isSafeInteger(saved.resourceRevision) ||
    saved.resourceRevision < 1 ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    (catalog && !["connectors_execute_tool", "mcp_execute_tool"].includes(catalog.toolName))
  )
    throw new IsolationError();
  const route = {
    connectorId: "mcp" as const,
    resourceId: saved.resourceId,
    resourceRevision: saved.resourceRevision,
    toolName: operation,
  };
  assertCrmImportRequest(replyEnvelope(request), route, args as Record<string, unknown>);
  return { route, args: args as Record<string, unknown> };
}

async function replyLinkTarget(tx: Tx, actor: Actor, link: ReplyLink) {
  const owner = await requireRun(tx, actor, link.effect.runId);
  if (link.effect.spaceId !== actor.spaceId) throw new IsolationError();
  const email = await tx.externalEffect.findFirst({
    where: { id: link.emailReadEffectId, spaceId: actor.spaceId, runId: owner.id },
  });
  if (!email || email.spaceId !== actor.spaceId || email.runId !== owner.id)
    throw new IsolationError();
  const call = replyNativeCall(email.request, "get_email");
  if (Object.keys(call.args).length !== 1 || typeof call.args.id !== "string")
    throw new IsolationError();
  const input = RecruitingReplyTargetSchema.parse({
    roleId: link.roleRevision.roleId,
    expectedRoleRevision: link.roleRevision.revision,
    crmImportEffectId: link.crmImportEffectId,
    mcpServerId: call.route.resourceId,
    serverRevision: call.route.resourceRevision,
    replyToEmailId: call.args.id,
  });
  const reply = replyNativeCall(link.effect.request, "reply_to_email");
  if (
    stableJsonValue(reply.route) !== stableJsonValue({ ...call.route, toolName: "reply_to_email" })
  )
    throw new IsolationError();
  return input;
}

async function requireReplyAssignment(
  tx: Tx,
  actor: Actor,
  run: { botId: string },
  serverId: string,
  revision: number,
  tools: readonly string[],
) {
  const server = await tx.mcpServer.findFirst({
    where: { id: serverId, spaceId: actor.spaceId, userId: actor.userId, enabled: true },
  });
  const assignment = await tx.botMcpServer.findFirst({
    where: { serverId, botId: run.botId, spaceId: actor.spaceId, userId: actor.userId },
  });
  const allowed = assignment?.allowedTools;
  if (
    !server?.enabled ||
    server.id !== serverId ||
    server.spaceId !== actor.spaceId ||
    server.userId !== actor.userId ||
    server.revision !== revision ||
    !assignment ||
    (!assignment.allowAllTools &&
      (!Array.isArray(allowed) || !tools.every((tool) => allowed.includes(tool))))
  )
    throw new IsolationError();
}

async function retainedReplyProof(
  tx: Tx,
  actor: Actor,
  runId: string,
  effectId: string,
  route: { connectorId: string; resourceId: string; resourceRevision: number; toolName: string },
  args: Record<string, unknown>,
) {
  const effect = await tx.externalEffect.findFirst({
    where: { id: effectId, spaceId: actor.spaceId, runId, status: "completed" },
  });
  if (
    !effect ||
    effect.spaceId !== actor.spaceId ||
    effect.runId !== runId ||
    effect.status !== "completed"
  )
    throw new IsolationError();
  await requireRun(tx, actor, effect.runId);
  replyNativeCall(effect.request, route.toolName);
  assertCrmImportRequest(effect.request, route, args);
  const result = effect.result;
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    (result.isError !== undefined && result.isError !== false) ||
    result.error !== undefined
  )
    throw new IsolationError();
  return { effectId: effect.id, result };
}

/** Capture authorized immutable native reply evidence; parsing runs after the read transaction. */
export async function readRecruitingNativeCorrespondence(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    threadId: string;
    roleId?: string;
    target?: Pick<
      RecruitingCrmTarget,
      "mcpServerId" | "serverRevision" | "organizationId" | "crmRoleId"
    >;
  },
) {
  const captured = await prisma.$transaction(
    async (tx) => {
      const thread = await requireThread(tx, actor, input.threadId);
      if (!thread.activeRecruitingRoleId) return null;
      if (input.roleId && input.roleId !== thread.activeRecruitingRoleId)
        throw new IsolationError();
      const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, false, thread);
      if (!role.crmBindingEffectId) return null;
      const binding = await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId);
      if (
        input.target &&
        Object.entries(input.target).some(
          ([key, value]) => binding.target[key as keyof RecruitingCrmTarget] !== value,
        )
      )
        return null;
      const where = {
        spaceId: actor.spaceId,
        run: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          threadId: thread.id,
          bot: { userId: actor.userId, spaceId: actor.spaceId },
        },
      };
      const include = {
        run: {
          select: {
            id: true,
            botId: true,
            userId: true,
            spaceId: true,
            threadId: true,
            sourceMessageId: true,
          },
        },
      } as const;
      // ponytail: retain 200 scoped operations; native fresh reads provide newer coverage without replay.
      const effects = await tx.externalEffect.findMany({
        where: {
          ...where,
          OR: [
            { request: { path: ["2", "recruitingReply", "roleId"], equals: role.id } },
            { request: { path: ["3", "recruitingReply", "roleId"], equals: role.id } },
          ],
        },
        include,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 201,
      });
      const scopedEffects = effects.slice(0, 200).filter((effect) => replyScope(effect.request));
      if (!scopedEffects.length) return null;
      const proofIds = [
        ...new Set(
          scopedEffects.flatMap((effect) => {
            const saved = replyScope(effect.request)!;
            return [
              saved.emailReadEffectId,
              saved.crmContextReadEffectId,
              saved.membershipReadEffectId,
            ];
          }),
        ),
      ];
      const records = await tx.externalEffect.findMany({
        where: { ...where, id: { in: proofIds } },
        include,
      });
      const revisions = await tx.recruitingRoleRevision.findMany({
        where: {
          id: {
            in: [
              ...new Set(scopedEffects.map((effect) => replyScope(effect.request)!.roleRevisionId)),
            ],
          },
          roleId: role.id,
        },
        select: { id: true, roleId: true, revision: true },
      });
      const serverIds = [
        ...new Set([
          binding.target.mcpServerId,
          ...scopedEffects.flatMap((effect) => {
            const route =
              boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool")?.route ??
              catalogApprovalDetails(effect.request, "__rakazoCatalogTool")?.route;
            return route?.connectorId === "mcp" && typeof route.resourceId === "string"
              ? [route.resourceId]
              : [];
          }),
        ]),
      ];
      const observations = await tx.externalEffect.findMany({
        where: {
          ...where,
          OR: serverIds.flatMap((serverId) =>
            ["get_email", "list_crm_candidate_roles"].flatMap((tool) => [
              {
                AND: [
                  { request: { path: ["2", "route", "resourceId"], equals: serverId } },
                  { request: { path: ["2", "route", "toolName"], equals: tool } },
                ],
              },
              {
                AND: [
                  { request: { path: ["3", "resourceId"], equals: serverId } },
                  { request: { path: ["3", "toolName"], equals: tool } },
                ],
              },
            ]),
          ),
        },
        include,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 201,
      });
      const servers = await tx.mcpServer.findMany({
        where: {
          id: { in: serverIds },
          userId: actor.userId,
          spaceId: actor.spaceId,
          enabled: true,
        },
      });
      const assignments = await tx.botMcpServer.findMany({
        where: {
          serverId: { in: serverIds },
          botId: {
            in: [...new Set([...scopedEffects, ...observations].map((effect) => effect.run.botId))],
          },
          userId: actor.userId,
          spaceId: actor.spaceId,
        },
      });
      return {
        ...binding,
        effects: scopedEffects,
        records,
        revisions,
        observations: observations.slice(0, 200),
        servers,
        assignments,
        partial: effects.length > 200 || observations.length > 200,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (!captured) return null;
  const authorizations = new Map<
    string,
    { server: (typeof captured.servers)[number]; botId: string; tool: string }
  >();
  const authorized = (effect: (typeof captured.records)[number], operation: string) => {
    if (
      effect.spaceId !== actor.spaceId ||
      effect.run.userId !== actor.userId ||
      effect.run.spaceId !== actor.spaceId ||
      effect.run.threadId !== input.threadId ||
      effect.run.id !== effect.runId
    )
      throw new IsolationError();
    const call = replyNativeCall(effect.request, operation);
    const server = captured.servers.find((row) => row.id === call.route.resourceId);
    const assignment = captured.assignments.find(
      (row) => row.serverId === server?.id && row.botId === effect.run.botId,
    );
    if (
      !server?.enabled ||
      server.userId !== actor.userId ||
      server.spaceId !== actor.spaceId ||
      server.revision !== call.route.resourceRevision ||
      !assignment ||
      assignment.userId !== actor.userId ||
      assignment.spaceId !== actor.spaceId ||
      (!assignment.allowAllTools &&
        (!Array.isArray(assignment.allowedTools) || !assignment.allowedTools.includes(operation)))
    )
      throw new IsolationError();
    authorizations.set(stableJsonValue([server.id, effect.run.botId, operation]), {
      server,
      botId: effect.run.botId,
      tool: operation,
    });
    return { ...call, server };
  };
  const successful = (effect: (typeof captured.records)[number]) => {
    const result = effect.result;
    return (
      effect.status === "completed" &&
      result &&
      typeof result === "object" &&
      !Array.isArray(result) &&
      result.error === undefined &&
      (result.isError === undefined || result.isError === false)
    );
  };
  const byId = new Map(captured.records.map((effect) => [effect.id, effect]));
  const latest = new Map<string, (typeof captured.records)[number]>();
  for (const effect of captured.observations) {
    for (const tool of ["get_email", "list_crm_candidate_roles"]) {
      try {
        const call = authorized(effect, tool);
        const key = stableJsonValue([call.route, call.args]);
        if (!latest.has(key)) latest.set(key, effect);
      } catch {
        /* Other tools or revoked sources cannot establish a current association. */
      }
    }
  }
  const records = (captured.effects ?? []).flatMap((effect) => {
    try {
      const scope = replyScope(effect.request)!;
      if (
        scope.roleId !== captured.roleId ||
        scope.bindingEffectId !== captured.bindingEffectId ||
        [
          scope.candidateId,
          scope.roleRevisionId,
          scope.emailReadEffectId,
          scope.crmContextReadEffectId,
          scope.membershipReadEffectId,
        ].some((id) => typeof id !== "string" || !id.trim()) ||
        !captured.revisions.some(
          (row) =>
            row.id === scope.roleRevisionId &&
            row.roleId === captured.roleId &&
            row.revision === scope.expectedRoleRevision,
        )
      )
        throw new IsolationError();
      const reply = authorized(effect, "reply_to_email");
      const proof = (
        id: string,
        tool: string,
        route: typeof reply.route,
        args: Record<string, unknown>,
      ) => {
        const value = byId.get(id);
        if (!value || value.runId !== effect.runId || !successful(value))
          throw new IsolationError();
        authorized(value, tool);
        assertCrmImportRequest(value.request, { ...route, toolName: tool }, args);
        return value;
      };
      const crmRoute = {
        connectorId: "mcp" as const,
        resourceId: captured.target.mcpServerId,
        resourceRevision: captured.target.serverRevision,
        toolName: "get_crm_candidate_outreach_context",
      };
      const crmArgs = { p_org: captured.target.organizationId, p_candidate: scope.candidateId };
      const emailRead = proof(scope.emailReadEffectId, "get_email", reply.route, {
        id: reply.args.reply_to_uuid,
      });
      const crmRead = proof(scope.crmContextReadEffectId, crmRoute.toolName, crmRoute, crmArgs);
      proof(scope.membershipReadEffectId, "list_crm_candidate_roles", crmRoute, crmArgs);
      const membershipRoute = { ...crmRoute, toolName: "list_crm_candidate_roles" };
      const membership = latest.get(stableJsonValue([membershipRoute, crmArgs]));
      if (!membership || !successful(membership)) throw new IsolationError();
      const members = mcpObject(membership.result)?.data;
      const candidate = (
        mcpObject(crmRead.result)?.data as { candidate?: Record<string, unknown> } | undefined
      )?.candidate;
      if (
        !candidate ||
        candidate.id !== scope.candidateId ||
        candidate.organization_id !== captured.target.organizationId ||
        typeof candidate.email !== "string" ||
        typeof reply.args.to !== "string" ||
        candidate.email.trim().toLowerCase() !== reply.args.to.trim().toLowerCase() ||
        !Array.isArray(members) ||
        members.some(
          (row) =>
            !row ||
            typeof row !== "object" ||
            row.organization_id !== captured.target.organizationId ||
            row.candidate_id !== scope.candidateId ||
            typeof row.membership_id !== "string",
        ) ||
        !members.some(
          (row) =>
            row.role_spec_id === captured.target.crmRoleId &&
            row.client_id === captured.target.crmClientId,
        )
      )
        throw new IsolationError();
      return [
        {
          effect,
          scope,
          source: reply.server,
          args: reply.args,
          emailRead,
          reads: [...latest.values()].filter((read) => {
            try {
              const call = authorized(read, "get_email");
              return (
                call.route.resourceId === reply.route.resourceId &&
                call.route.resourceRevision === reply.route.resourceRevision
              );
            } catch {
              return false;
            }
          }),
        },
      ];
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
      captured.partial = true;
      return [];
    }
  });
  const crmSource = captured.servers.find((server) => server.id === captured.target.mcpServerId);
  return {
    roleId: captured.roleId,
    bindingEffectId: captured.bindingEffectId,
    target: captured.target,
    crmSource,
    authorizations: [...authorizations.values()],
    partial: captured.partial,
    records,
  };
}

async function nativeReplyContext(
  tx: Tx,
  actor: Actor,
  trusted: LiveRunRef & { approvedEffectId?: string },
  raw: NativeReplyTarget | null,
  run: Awaited<ReturnType<typeof lockLiveRecruitingRun>>["run"],
) {
  let effect = trusted.approvedEffectId
    ? await tx.externalEffect.findFirst({
        where: { id: trusted.approvedEffectId, spaceId: actor.spaceId, runId: run.id },
      })
    : null;
  let saved = effect ? replyScope(effect.request) : undefined;
  if (!raw && !saved) return null;
  if (saved) {
    if (effect?.status !== "approved") throw new IsolationError();
    await approvalAnswerProof(tx, actor, effect);
    const call = replyNativeCall(effect.request, "reply_to_email");
    raw = {
      mcpServerId: call.route.resourceId,
      serverRevision: call.route.resourceRevision,
      replyToEmailId: call.args.reply_to_uuid as string,
      recipient: call.args.to as string,
    };
  }
  if (
    !raw ||
    Object.keys(raw).some(
      (key) => !["mcpServerId", "serverRevision", "replyToEmailId", "recipient"].includes(key),
    ) ||
    [raw.mcpServerId, raw.replyToEmailId, raw.recipient].some(
      (value) => typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value),
    ) ||
    !Number.isSafeInteger(raw.serverRevision) ||
    raw.serverRevision < 1
  )
    throw new IsolationError();
  if (!effect) {
    const effects = await tx.externalEffect.findMany({
      where: { spaceId: actor.spaceId, runId: run.id },
    });
    effect =
      effects.find((item) => {
        if (!replyScope(item.request)) return false;
        const call = replyNativeCall(item.request, "reply_to_email");
        return (
          call.route.resourceId === raw!.mcpServerId &&
          call.args.reply_to_uuid === raw!.replyToEmailId
        );
      }) ?? null;
    saved = effect ? replyScope(effect.request) : undefined;
  }
  requireLiveRun(run);
  const thread = await requireThread(tx, actor, run.threadId);
  if (!thread.activeRecruitingRoleId || (saved && saved.roleId !== thread.activeRecruitingRoleId))
    throw new IsolationError();
  const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, true);
  if (!role.crmBindingEffectId) throw new IsolationError();
  const bound = await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId);
  const row = await tx.recruitingRoleRevision.findFirst({
    where: { roleId: role.id, revision: role.revision },
  });
  if (!row || row.id !== role.currentRevisionId) throw new RecruitingConflictError();
  const roleRevision = RecruitingRoleRevisionSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
  });
  await requireReplyAssignment(
    tx,
    actor,
    run,
    bound.target.mcpServerId,
    bound.target.serverRevision,
    ["get_crm_candidate_outreach_context", "list_crm_candidate_roles"],
  );
  await requireReplyAssignment(tx, actor, run, raw.mcpServerId, raw.serverRevision, [
    "get_email",
    "list_emails",
    "reply_to_email",
  ]);
  const route = {
    connectorId: "mcp" as const,
    resourceId: raw.mcpServerId,
    resourceRevision: raw.serverRevision,
    toolName: "reply_to_email" as const,
  };
  const crmRoute = {
    connectorId: "mcp",
    resourceId: bound.target.mcpServerId,
    resourceRevision: bound.target.serverRevision,
    toolName: "get_crm_candidate_outreach_context",
  };
  const crmProof = saved
    ? await retainedReplyProof(tx, actor, run.id, saved.crmContextReadEffectId, crmRoute, {
        p_org: bound.target.organizationId,
        p_candidate: saved.candidateId,
      })
    : await nativeMcpReadProof(tx, actor, run.id, crmRoute, (args, result) => {
        const data = mcpObject(result)?.data as { candidate?: Record<string, unknown> } | undefined;
        const candidate = data?.candidate;
        return (
          Object.keys(args).length === 2 &&
          args.p_org === bound.target.organizationId &&
          typeof args.p_candidate === "string" &&
          candidate?.id === args.p_candidate &&
          candidate.organization_id === args.p_org &&
          typeof candidate.email === "string" &&
          typeof raw!.recipient === "string" &&
          candidate.email.trim().toLowerCase() === raw!.recipient.trim().toLowerCase()
        );
      });
  if (!crmProof) throw new IsolationError();
  const data = mcpObject(crmProof.result)?.data as
    | { candidate?: Record<string, unknown> }
    | undefined;
  const candidate = data?.candidate;
  if (!candidate || typeof candidate.id !== "string") throw new IsolationError();
  const candidateId = candidate.id;
  if (
    candidate.organization_id !== bound.target.organizationId ||
    typeof candidate.email !== "string" ||
    typeof raw.recipient !== "string" ||
    candidate.email.trim().toLowerCase() !== raw.recipient.trim().toLowerCase()
  )
    throw new IsolationError();
  if (saved)
    await retainedReplyProof(
      tx,
      actor,
      run.id,
      saved.membershipReadEffectId,
      { ...crmRoute, toolName: "list_crm_candidate_roles" },
      { p_org: bound.target.organizationId, p_candidate: candidateId },
    );
  const membershipProof = await nativeMcpReadProof(
    tx,
    actor,
    run.id,
    { ...crmRoute, toolName: "list_crm_candidate_roles" },
    { p_org: bound.target.organizationId, p_candidate: candidateId },
  );
  const rows = membershipProof && mcpObject(membershipProof.result)?.data;
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.some(
      (value) =>
        !value ||
        typeof value !== "object" ||
        value.organization_id !== bound.target.organizationId ||
        value.candidate_id !== candidateId ||
        typeof value.membership_id !== "string",
    ) ||
    !rows.some(
      (value) =>
        value.role_spec_id === bound.target.crmRoleId &&
        value.client_id === bound.target.crmClientId,
    )
  )
    throw new IsolationError();
  const emailProof = saved
    ? await retainedReplyProof(
        tx,
        actor,
        run.id,
        saved.emailReadEffectId,
        { ...route, toolName: "get_email" },
        { id: raw.replyToEmailId },
      )
    : await nativeMcpReadProof(
        tx,
        actor,
        run.id,
        { ...route, toolName: "get_email" },
        { id: raw.replyToEmailId },
      );
  if (!emailProof || !membershipProof) throw new IsolationError();
  // A native CRM member need not have a search occurrence; existing local hold/pass still applies.
  if (
    typeof candidate.linkedin_identity === "string" &&
    /^\/in\/[^/]+$/.test(candidate.linkedin_identity)
  ) {
    const key = `linkedin:${candidate.linkedin_identity}`;
    const local = await tx.recruitingCandidate.findUnique({
      where: { roleId_candidateKey: { roleId: role.id, candidateKey: key } },
    });
    if (local) await requireCandidateConsideration(tx, actor, role.id, key);
  }
  const nativeScope: NativeReplyScope = {
    roleId: role.id,
    roleRevisionId: roleRevision.id,
    expectedRoleRevision: role.revision,
    bindingEffectId: role.crmBindingEffectId,
    candidateId,
    emailReadEffectId: emailProof.effectId,
    crmContextReadEffectId: crmProof.effectId,
    membershipReadEffectId: saved?.membershipReadEffectId ?? membershipProof.effectId,
  };
  if (saved && stableJsonValue(saved) !== stableJsonValue(nativeScope))
    throw new RecruitingConflictError();
  return {
    input: raw,
    target: bound.target,
    crmImportReceipt: null,
    candidateId,
    membershipProof,
    nativeScope,
    role,
    roleRevision,
    route,
    emailProof,
    crmProof,
    effect: effect ?? undefined,
    link: null,
    run,
  };
}

async function replyContext(
  tx: Tx,
  actor: Actor,
  trusted: LiveRunRef & { approvedEffectId?: string },
  raw: ReplyTarget | null,
) {
  const { run } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
  let input: RecruitingReplyTarget | null = raw && "crmImportEffectId" in raw ? raw : null;
  let link: ReplyLink | null = null;
  if (trusted.approvedEffectId) {
    link = await tx.recruitingReply.findUnique({
      where: { effectId: trusted.approvedEffectId },
      include: { effect: true, roleRevision: true },
    });
    if (link) {
      if (link.effect.runId !== run.id || link.effect.status !== "approved")
        throw new IsolationError();
      await approvalAnswerProof(tx, actor, link.effect);
      input = await replyLinkTarget(tx, actor, link);
    }
  }
  if (!input && !link)
    return nativeReplyContext(tx, actor, trusted, raw as NativeReplyTarget | null, run);
  input = RecruitingReplyTargetSchema.parse(input);
  const role = await requireRole(tx, actor, input.roleId, true);
  if (!link) {
    // ponytail: scan this import's reply links; add an anchor index if long-lived imports require it.
    const links = await tx.recruitingReply.findMany({
      where: { crmImportEffectId: input.crmImportEffectId },
      include: { effect: true, roleRevision: true },
    });
    for (const candidate of links) {
      const saved = await replyLinkTarget(tx, actor, candidate);
      if (
        saved.roleId === input.roleId &&
        saved.mcpServerId === input.mcpServerId &&
        saved.replyToEmailId === input.replyToEmailId
      ) {
        if (link) throw new IsolationError();
        link = candidate;
        input = saved;
      }
    }
  }
  const imported = await tx.recruitingCrmImport.findUnique({
    where: { effectId: input.crmImportEffectId },
    include: { effect: true, occurrence: true },
  });
  if (!imported || imported.occurrence.roleId !== input.roleId) throw new IsolationError();
  const importInput = {
    roleId: input.roleId,
    candidateKey: imported.occurrence.candidateKey,
    bindingEffectId: imported.bindingEffectId,
    sourceEffectId: imported.pageId,
    rowIndex: imported.rowIndex,
  };
  const bound = await crmBindingReceipt(tx, actor, input.roleId, imported.bindingEffectId);
  const source = await crmImportSource(tx, actor, importInput);
  await requireRun(tx, actor, imported.effect.runId);
  if (
    imported.effect.spaceId !== actor.spaceId ||
    imported.effect.idempotencyKey !== crmImportKey(importInput)
  )
    throw new IsolationError();
  const importArgs = crmImportArgs(bound.target, source);
  const crmImportReceipt = parseRecruitingCrmImportReceipt(
    imported.effect,
    bound.target,
    importArgs,
  );
  if (!crmImportReceipt) throw new IsolationError();
  const effect = link?.effect;
  const current =
    !effect || (effect.runId === run.id && ["intended", "approved"].includes(effect.status));
  const workspace = await roleRevisionWorkspace(tx, actor, run.threadId, input, current);
  if (current) {
    requireLiveRun(run);
    if (role.crmBindingEffectId !== imported.bindingEffectId) throw new RecruitingConflictError();
    await requireCandidateConsideration(tx, actor, role.id, imported.occurrence.candidateKey);
    await requireReplyAssignment(
      tx,
      actor,
      run,
      bound.target.mcpServerId,
      bound.target.serverRevision,
      ["get_crm_candidate_outreach_context"],
    );
    await requireReplyAssignment(tx, actor, run, input.mcpServerId, input.serverRevision, [
      "get_email",
      "list_emails",
      "reply_to_email",
    ]);
  }
  const route = {
    connectorId: "mcp" as const,
    resourceId: input.mcpServerId,
    resourceRevision: input.serverRevision,
    toolName: "reply_to_email" as const,
  };
  const emailRoute = { ...route, toolName: "get_email" };
  const crmRoute = {
    connectorId: "mcp",
    resourceId: bound.target.mcpServerId,
    resourceRevision: bound.target.serverRevision,
    toolName: "get_crm_candidate_outreach_context",
  };
  const crmArgs = {
    p_org: crmImportReceipt.organization_id,
    p_candidate: crmImportReceipt.candidate_id,
  };
  const emailProof = link
    ? await retainedReplyProof(tx, actor, link.effect.runId, link.emailReadEffectId, emailRoute, {
        id: input.replyToEmailId,
      })
    : await nativeMcpReadProof(tx, actor, run.id, emailRoute, { id: input.replyToEmailId });
  const crmProof = link
    ? await retainedReplyProof(
        tx,
        actor,
        link.effect.runId,
        link.crmContextReadEffectId,
        crmRoute,
        crmArgs,
      )
    : await nativeMcpReadProof(tx, actor, run.id, crmRoute, crmArgs);
  if (!emailProof || !crmProof) throw new IsolationError();
  return {
    input,
    target: bound.target,
    crmImportReceipt,
    candidateId: crmImportReceipt.candidate_id,
    membershipProof: null,
    nativeScope: undefined,
    role: workspace.role,
    roleRevision: workspace.revision,
    route,
    emailProof,
    crmProof,
    effect,
    link,
    run,
  };
}

export async function resolveRecruitingReply(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & { approvedEffectId?: string },
  input: ReplyTarget | null,
) {
  return prisma.$transaction(async (tx) => {
    const resolved = await replyContext(tx, actor, trusted, input);
    if (!resolved) return null;
    const { run: _run, link: _link, ...result } = resolved;
    return result;
  });
}

/**
 * A reply recipient who is a lead of the role's own outreach campaign. Roles without a CRM
 * record for the person (or with no CRM role linked at all) still get the native reply path:
 * the proof is the role's campaign binding plus either this run's list_leads read naming the
 * address or the binding's own recorded leads. Returns null when the address is neither.
 */
export async function resolveRecruitingCampaignLead(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: { mcpServerId: string; serverRevision: number; recipient: string },
) {
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    requireLiveRun(run);
    if (!thread.activeRecruitingRoleId) return null;
    const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, true, thread);
    const binding = await findRoleCampaign(tx, roleCampaignKey(input.mcpServerId, role.id));
    if (!binding || binding.row.spaceId !== actor.spaceId) return null;
    const bound = binding.binding as {
      campaignId?: unknown;
      eaccount?: unknown;
      leads?: Record<string, { leadId?: unknown; email?: unknown }>;
    } | null;
    const campaignId = bound?.campaignId;
    if (typeof campaignId !== "string" || !campaignId) return null;
    const email = input.recipient.trim().toLowerCase();
    if (!email) return null;
    const same = (value: unknown) =>
      typeof value === "string" && value.trim().toLowerCase() === email;
    const leadOf = (lead: unknown) => {
      const row = lead as { email?: unknown; campaign?: unknown; id?: unknown } | null;
      return Boolean(
        row &&
          typeof row === "object" &&
          same(row.email) &&
          (row.campaign === undefined || row.campaign === null || row.campaign === campaignId),
      );
    };
    let leadId: string | null = null;
    const proof = await nativeMcpReadProof(
      tx,
      actor,
      run.id,
      {
        connectorId: "mcp",
        resourceId: input.mcpServerId,
        resourceRevision: input.serverRevision,
        toolName: "native_instantly_list_leads",
      },
      (args, result) => {
        if (args.campaign_id !== campaignId && !same(args.email)) return false;
        const items = (mcpObject(result)?.result as { items?: unknown } | undefined)?.items;
        const lead = Array.isArray(items) ? items.find(leadOf) : undefined;
        if (!lead) return false;
        leadId = typeof lead.id === "string" ? lead.id : null;
        return true;
      },
    );
    const recorded = Object.values(bound?.leads ?? {}).find((lead) => same(lead?.email));
    if (!proof && !recorded) return null;
    return {
      roleId: role.id,
      campaignId,
      eaccount: typeof bound?.eaccount === "string" ? bound.eaccount : null,
      email,
      leadId: leadId ?? (typeof recorded?.leadId === "string" ? recorded.leadId : null),
      // Stable surrogate for a person who has no CRM candidate id.
      identity: `lead:${campaignId}:${email}`,
      leadReadEffectId: proof?.effectId ?? binding.row.id,
    };
  });
}

export type RecruitingReplyNative = {
  effectKind: string;
  effectRequest: unknown;
  identity: {
    providerWorkspaceId: string;
    account: string;
    threadId: string;
    anchorId: string;
    crmCandidateId: string;
  };
  emailReadEffectId: string;
  crmContextReadEffectId: string;
};

function replyKey(identity: RecruitingReplyNative["identity"]) {
  if (
    !identity ||
    [
      identity.providerWorkspaceId,
      identity.account,
      identity.threadId,
      identity.anchorId,
      identity.crmCandidateId,
    ].some((value) => typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value))
  )
    throw new IsolationError();
  const at = identity.account.lastIndexOf("@");
  const account =
    at < 0
      ? identity.account
      : identity.account.slice(0, at + 1) + identity.account.slice(at + 1).toLowerCase();
  return `recruiting-reply:${stableJsonValue([identity.providerWorkspaceId, account, identity.threadId, identity.anchorId])}`;
}

function assertReplyNative(
  resolved: NonNullable<Awaited<ReturnType<typeof replyContext>>>,
  native: RecruitingReplyNative,
) {
  if (
    !native.effectKind.trim() ||
    native.emailReadEffectId !== resolved.emailProof.effectId ||
    native.crmContextReadEffectId !== resolved.crmProof.effectId ||
    native.identity.crmCandidateId !== resolved.candidateId ||
    native.identity.anchorId !== resolved.input.replyToEmailId
  )
    throw new IsolationError();
  const scope = replyScope(native.effectRequest);
  if (
    scope &&
    (!resolved.nativeScope || stableJsonValue(scope) !== stableJsonValue(resolved.nativeScope))
  )
    throw new IsolationError();
  const call = replyNativeCall(native.effectRequest, "reply_to_email");
  if (stableJsonValue(call.route) !== stableJsonValue(resolved.route)) throw new IsolationError();
}

/** One immutable native draft per provider inbound round; this does not authorize a send. */
export async function admitRecruitingReply(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: ReplyTarget,
  native: RecruitingReplyNative,
) {
  const key = replyKey(native.identity);
  return prisma.$transaction(async (tx) => {
    const resolved = await replyContext(tx, actor, trusted, input);
    if (!resolved) throw new IsolationError();
    assertReplyNative(resolved, native);
    const request = resolved.nativeScope
      ? replyEnvelope(native.effectRequest, resolved.nativeScope)
      : native.effectRequest;
    // Reuse native per-key transaction locks so different roles cannot race the global effect key.
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS "lock"`,
    );
    let effect = await tx.externalEffect.findUnique({ where: { idempotencyKey: key } });
    const existed = !!effect;
    if (!effect) {
      if (resolved.effect) throw new IsolationError();
      effect = await tx.externalEffect.create({
        data: {
          spaceId: actor.spaceId,
          runId: trusted.runId,
          kind: native.effectKind,
          idempotencyKey: key,
          status: "intended",
          request: request as Prisma.InputJsonValue,
        },
      });
      if ("crmImportEffectId" in resolved.input)
        await tx.recruitingReply.create({
          data: {
            effectId: effect.id,
            roleRevisionId: resolved.roleRevision.id,
            crmImportEffectId: resolved.input.crmImportEffectId,
            emailReadEffectId: resolved.emailProof.effectId,
            crmContextReadEffectId: resolved.crmProof.effectId,
          },
        });
    } else {
      if (effect.spaceId !== actor.spaceId) throw new IsolationError();
      await requireRun(tx, actor, effect.runId);
      const link = await tx.recruitingReply.findUnique({
        where: { effectId: effect.id },
        include: { effect: true, roleRevision: true },
      });
      if (link) await replyLinkTarget(tx, actor, link);
      else if (!replyScope(effect.request)) throw new IsolationError();
    }
    if (effect.status === "completed") return { status: "completed" as const, effect };
    if (effect.status === "denied") return { status: "denied" as const, effect };
    if (effect.status === "uncertain") return { status: "unknown" as const, effect };
    const owner = await tx.run.findUniqueOrThrow({ where: { id: effect.runId } });
    const live = ["queued", "leased", "running", "waiting_input", "waiting_takeover"].includes(
      owner.status,
    );
    if (effect.runId !== trusted.runId && live) return { status: "busy" as const, effect };
    if (effect.status === "executing") return { status: "unknown" as const, effect };
    if (
      effect.runId !== trusted.runId ||
      ["cancelled", "failed", "completed"].includes(owner.status)
    )
      return { status: "stopped" as const, effect };
    if (!["intended", "approved"].includes(effect.status)) throw new IsolationError();
    if (
      existed &&
      !resolved.nativeScope &&
      (!resolved.link ||
        resolved.link.effectId !== effect.id ||
        resolved.link.roleRevisionId !== resolved.roleRevision.id ||
        resolved.link.crmImportEffectId !==
          ("crmImportEffectId" in resolved.input ? resolved.input.crmImportEffectId : null) ||
        resolved.link.emailReadEffectId !== native.emailReadEffectId ||
        resolved.link.crmContextReadEffectId !== native.crmContextReadEffectId)
    )
      throw new RecruitingConflictError();
    if (
      effect.kind !== native.effectKind ||
      stableJsonValue(effect.request) !== stableJsonValue(request)
    )
      throw new RecruitingConflictError();
    return { status: "ready" as const, effect };
  });
}

export async function claimRecruitingReply(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef,
  input: ReplyTarget,
  native: RecruitingReplyNative & {
    effectId: string;
    from: "approved";
    crmPreflightReadEffectId: string;
  },
) {
  const key = replyKey(native.identity);
  return prisma.$transaction(async (tx) => {
    const resolved = await replyContext(tx, actor, trusted, input);
    if (!resolved?.effect) throw new IsolationError();
    requireLiveRun(resolved.run);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${native.effectId} FOR UPDATE`,
    );
    const effect = await tx.externalEffect.findFirst({
      where: { id: native.effectId, spaceId: actor.spaceId, runId: trusted.runId },
    });
    if (
      !effect ||
      effect.id !== resolved.effect.id ||
      effect.runId !== trusted.runId ||
      effect.spaceId !== actor.spaceId ||
      effect.idempotencyKey !== key ||
      effect.kind !== native.effectKind ||
      stableJsonValue(effect.request) !== stableJsonValue(native.effectRequest)
    )
      throw new IsolationError();
    if (native.from !== "approved") throw new IsolationError();
    if (effect.status !== "approved") return false;
    assertReplyNative(resolved, native);
    if (
      resolved.link &&
      (resolved.link.roleRevisionId !== resolved.roleRevision.id ||
        resolved.link.crmImportEffectId !==
          ("crmImportEffectId" in resolved.input ? resolved.input.crmImportEffectId : null) ||
        resolved.link.emailReadEffectId !== native.emailReadEffectId ||
        resolved.link.crmContextReadEffectId !== native.crmContextReadEffectId)
    )
      throw new IsolationError();
    await approvalAnswerProof(tx, actor, effect);
    // The card freezes original evidence; dispatch must still use the last clear observation.
    const currentCrm = await nativeMcpReadProof(
      tx,
      actor,
      trusted.runId,
      {
        connectorId: "mcp",
        resourceId: resolved.target.mcpServerId,
        resourceRevision: resolved.target.serverRevision,
        toolName: "get_crm_candidate_outreach_context",
      },
      { p_org: resolved.target.organizationId, p_candidate: resolved.candidateId },
    );
    if (!currentCrm || currentCrm.effectId !== native.crmPreflightReadEffectId)
      throw new RecruitingConflictError("CRM context changed after this reply's preflight");
    const changed = await tx.externalEffect.updateMany({
      where: {
        id: effect.id,
        spaceId: actor.spaceId,
        runId: trusted.runId,
        status: "approved",
        request: { equals: effect.request as Prisma.InputJsonValue },
        run: {
          status: "running",
        },
      },
      data: { status: "executing" },
    });
    return changed.count === 1;
  });
}

async function crmSourceSync(
  tx: Tx,
  actor: Actor,
  links: Prisma.RecruitingCrmImportGetPayload<{ include: { effect: true; occurrence: true } }>[],
  verified: {
    pages: ReadonlyMap<string, Prisma.RecruitingCandidatePageGetPayload<Record<string, never>>>;
    sources: readonly Prisma.RecruitingCandidateOccurrenceGetPayload<{
      include: { page: true };
    }>[];
    binding?: Awaited<ReturnType<typeof crmBindingReceipt>>;
  },
): Promise<Map<string, RecruitingCrmCandidateSync>> {
  const syncs = new Map<string, RecruitingCrmCandidateSync>();
  if (!links.length) return syncs;
  // ponytail: batch retained read proofs inside this snapshot, never cache authorization across reads.
  const sources = new Map(
    verified.sources.map((source) => [`${source.pageId}:${source.rowIndex}`, source]),
  );
  const pages = new Map(verified.pages);
  const missing = new Map<
    string,
    Prisma.RecruitingCandidatePageGetPayload<Record<string, never>>
  >();
  for (const link of links) {
    const source = sources.get(`${link.pageId}:${link.rowIndex}`);
    if (!source) throw new IsolationError();
    const page = source.page;
    if (!pages.has(page.effectId)) missing.set(page.effectId, page);
  }
  await candidatePageArtifacts(tx, actor, [...missing.values()]);
  for (const [id, page] of missing) pages.set(id, page);
  const ownerScope = { spaceId: actor.spaceId, userId: actor.userId };
  const identity = { userId: true, spaceId: true } as const;
  const runs = await tx.run.findMany({
    where: { ...ownerScope, id: { in: [...new Set(links.map((link) => link.effect.runId))] } },
    select: {
      ...identity,
      id: true,
      status: true,
      bot: { select: identity },
      thread: {
        select: {
          ...identity,
          botId: true,
          groupId: true,
          bot: { select: identity },
          group: { select: identity },
          externalConversation: { select: { ...identity, bot: { select: identity } } },
        },
      },
    },
  });
  const owned = (row: typeof ownerScope | null | undefined) =>
    row?.userId === actor.userId && row.spaceId === actor.spaceId;
  // Look up only these receipts' runs and related primary keys. Searching all three possible
  // owner relations in a predicate scans unrelated bots, groups, and external conversations.
  const owners = new Map(runs.filter(({ bot, thread }) => {
    if (!owned(bot) || !owned(thread)) return false;
    if (thread.botId) return owned(thread.bot);
    if (thread.groupId) return owned(thread.group);
    return owned(thread.externalConversation) && owned(thread.externalConversation?.bot);
  }).map((run) => [run.id, run]));
  const bindings = new Map<string, Awaited<ReturnType<typeof crmBindingReceipt>>>();
  for (const link of links) {
    const input = {
      roleId: link.occurrence.roleId,
      candidateKey: link.occurrence.candidateKey,
      bindingEffectId: link.bindingEffectId,
      sourceEffectId: link.pageId,
      rowIndex: link.rowIndex,
    };
    let bound = bindings.get(link.bindingEffectId);
    if (!bound || bound.roleId !== input.roleId) {
      bound =
        verified.binding?.roleId === input.roleId &&
        verified.binding.bindingEffectId === input.bindingEffectId
          ? verified.binding
          : await crmBindingReceipt(tx, actor, input.roleId, input.bindingEffectId);
      bindings.set(link.bindingEffectId, bound);
    }
    const source = await crmImportSource(
      tx,
      actor,
      input,
      pages,
      sources.get(`${link.pageId}:${link.rowIndex}`),
    );
    const args = crmImportArgs(bound.target, source);
    const ownerState = scoped(actor, owners.get(link.effect.runId) ?? null);
    if (link.effect.spaceId !== actor.spaceId || link.effect.idempotencyKey !== crmImportKey(input))
      throw new IsolationError();
    assertCrmImportRequest(
      link.effect.request,
      {
        connectorId: "mcp",
        resourceId: bound.target.mcpServerId,
        resourceRevision: bound.target.serverRevision,
        toolName: "crm_import_candidate",
      },
      args,
    );
    const receipt = parseRecruitingCrmImportReceipt(link.effect, bound.target, args);
    const status = deriveRecruitingCrmImportStatus(
      { ...link.effect, ownerRunStatus: ownerState.status },
      bound.target,
      args,
    );
    syncs.set(link.effect.id, {
      effectId: link.effect.id,
      bindingEffectId: link.bindingEffectId,
      sourceEffectId: link.pageId,
      rowIndex: link.rowIndex,
      target: bound.target,
      status: status === "syncing" && ownerState.status !== "running" ? "unknown" : status,
      receipt,
    });
  }
  return syncs;
}

export async function getRecruitingCrmCandidateSyncs(
  prisma: PrismaClient,
  actor: Actor,
  input: { roleId: string; effectIds: readonly string[] },
): Promise<RecruitingCrmCandidateSync[]> {
  if (
    typeof input.roleId !== "string" ||
    !input.roleId.trim() ||
    !Array.isArray(input.effectIds) ||
    input.effectIds.length > 200 ||
    input.effectIds.some((id) => typeof id !== "string" || !id.trim())
  )
    throw new IsolationError();
  const ids = new Set(input.effectIds);
  if (!ids.size) return [];
  const result = await prisma.$transaction(
    async (tx) => {
      const role = await requireRole(tx, actor, input.roleId);
      if (!role.crmBindingEffectId) throw new IsolationError();
      const binding = await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId);
      const imports = await tx.recruitingCrmImport.findMany({
        where: {
          effectId: { in: [...ids] },
          bindingEffectId: binding.bindingEffectId,
          occurrence: { roleId: role.id },
          effect: {
            spaceId: actor.spaceId,
            run: { spaceId: actor.spaceId, userId: actor.userId },
          },
        },
        include: { effect: true, occurrence: { include: { page: true } } },
      });
      if (
        imports.length !== ids.size ||
        imports.some(
          (link) =>
            !ids.has(link.effectId) ||
            link.bindingEffectId !== binding.bindingEffectId ||
            link.effect.id !== link.effectId ||
            link.effect.spaceId !== actor.spaceId ||
            link.occurrence.roleId !== role.id ||
            link.occurrence.page.roleId !== role.id ||
            link.occurrence.page.effectId !== link.pageId,
        )
      )
        throw new IsolationError();
      const syncs = await crmSourceSync(tx, actor, imports, {
        pages: new Map(),
        sources: imports.map((link) => link.occurrence),
        binding,
      });
      return [...ids].map((id) => syncs.get(id)!);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return result;
}

function candidateSourceReference(
  page: Prisma.RecruitingCandidatePageGetPayload<Record<string, never>> & {
    effect: { request: Prisma.JsonValue };
  },
  rowIndex: number,
) {
  const request = page.effect.request;
  const savedOperation = unassessedPageRequest(request)?.operation;
  const agentRun = agentRunPageRequest(request);
  const providerTaskId = savedOperation || agentRun
    ? null
    : researchReadRequest(request, "get_rows").args.task_id;
  let sourceKind: "import" | "search" | "unknown" = "unknown";
  if (savedOperation === "import_csv") sourceKind = "import";
  else if (savedOperation === "save_search" || agentRun || providerTaskId) sourceKind = "search";
  return {
    sourceKind,
    providerTaskId,
    roleRevisionId: page.roleRevisionId,
    effectId: page.effectId,
    rowIndex,
    artifactRef: { artifactId: page.artifactId, sha256: page.artifactHash },
    requestCursor: page.requestCursor,
    outputId: page.outputId,
    observedAt: page.observedAt.toISOString(),
  };
}

export async function listRecruitingCandidates(
  prisma: PrismaClient,
  actor: Actor,
  raw: CandidatesInput,
  exactKeys?: readonly string[],
  includeOriginalReport = false,
): Promise<CandidatesOutput> {
  const input = ListRecruitingCandidatesInput.parse(raw);
  return prisma.$transaction(
    async (tx) => {
      const role = await requireRole(tx, actor, input.roleId);
      const sort = input.sort ?? "ranking";
      const matchSort =
        sort === "rank" || sort === "tier" || sort === "score" || sort === "ranking";
      const limit = input.limit ?? 25;
      const explicitSource = input.sourceEffectId !== undefined;
      const searches = input.search ? await roleSearches(tx, role.id) : [];
      const search = selectRoleSearch(searches, input.search);
      // Every sort reads the same domain, so availability does not depend on the current sort
      // (a list sorted by name still reports that scores can sort it).
      let rankDomainPageId = input.sourceEffectId;
      if (rankDomainPageId === undefined) {
        const pages = await tx.recruitingCandidatePage.findMany({
          where: { roleId: role.id },
          select: { effectId: true },
          // Ranks and scores compare only within one saved result; with several results the
          // newest one is the role's current ordering (older pages sort after it, unscored).
          orderBy: [{ observedAt: "desc" }, { effectId: "desc" }],
          take: 1,
        });
        if (pages.length === 1) rankDomainPageId = pages[0]!.effectId;
      }
      const scope = candidateCursorScope({
        roleId: role.id,
        roleRevisionId: role.currentRevisionId,
        sort: input.sort ?? "ranking",
        ...(sort === "ranking" ? { rankingProjection: 3 } : {}),
        ...(sort === "rank" ? { rankProjection: 3 } : {}),
        ...(sort === "score" ? { scoreProjection: 1 } : {}),
        ...(input.rankingGroup ? { rankingGroup: input.rankingGroup } : {}),
        ...(explicitSource ? { sourceProjection: 2 } : {}),
        ...(input.sourceEffectId === undefined && rankDomainPageId !== undefined
          ? { rankDomainPageId }
          : {}),
        // Reject search cursors that could skip newly matched whitespace variants.
        ...(input.query ? { queryProjection: 1 } : {}),
        query: input.query ?? "",
        shortlisted: input.shortlisted ?? null,
        ...(input.shortlistedSince ? { shortlistedSince: input.shortlistedSince } : {}),
        ...(input.starred ? { starred: input.starred } : {}),
        sourceEffectId: input.sourceEffectId ?? null,
        ...(search ? { search: search.id } : {}),
      });
      const cursor = readCandidateCursor(input.cursor, scope);
      if (
        matchSort &&
        cursor?.value &&
        (sort === "ranking"
          ? !/^\d+(?:\.\d+)?$/.test(cursor.value) ||
            Number(cursor.value) > 6000 + RECRUITER_DECLINED_OFFSET
          : sort === "score"
            ? !/^-?\d+(?:\.\d+)?$/.test(cursor.value) || !Number.isFinite(Number(cursor.value))
            : !/^\d+$/.test(cursor.value) ||
              !Number.isSafeInteger(Number(cursor.value)) ||
              Number(cursor.value) < (sort === "rank" ? 1 : 0) ||
              (sort === "tier" && Number(cursor.value) > 3))
      )
        throw new RecruitingConflictError();
      const clauses = [Prisma.sql`true`];
      if (exactKeys)
        clauses.push(
          exactKeys.length
            ? Prisma.sql`b."candidateKey" IN (${Prisma.join([...exactKeys])})`
            : Prisma.sql`false`,
        );
      if (input.query) clauses.push(candidateMatchesText(input.query));
      if (input.shortlisted !== undefined)
        clauses.push(Prisma.sql`b."shortlisted" = ${input.shortlisted}`);
      if (input.shortlistedSince)
        clauses.push(
          Prisma.sql`b."shortlistedAt"::timestamptz >= ${new Date(input.shortlistedSince)}`,
        );
      if (input.starred) clauses.push(starredCandidateClause(actor, role.id, input.starred));
      if (explicitSource) clauses.push(Prisma.sql`b."sourcePageId" IS NOT NULL`);
      if (search) clauses.push(roleSearchClause(search));
      if (input.rankingGroup) {
        // Thousands of rankingValue; 4 was the retired "needs a new review".
        const group = {
          strong_match: 0,
          worth_talking: 1,
          partial: 2,
          uncertain: 3,
          unreviewed: 5,
          unscored: 6,
        }[input.rankingGroup];
        clauses.push(Prisma.sql`floor(b."rankingValue" / 1000) = ${group}`);
      }
      const named = await readRoleMailContacts(tx, actor, role.id);
      const filtered = Prisma.sql`${candidateIndexQuery(role.id, sort, rankDomainPageId ?? input.sourceEffectId, input, named)}, filtered AS (SELECT b.* FROM base b WHERE ${Prisma.join(clauses, " AND ")})`;
      const sortValue = matchSort
        ? Prisma.sql`COALESCE("matchValue"::text, '')`
        : sort === "name"
          ? Prisma.sql`lower(COALESCE(NULLIF("name", ''), "candidateKey")) COLLATE "C"`
          : Prisma.sql`COALESCE("lastDiscoveredAt", '') COLLATE "C"`;
      const direction = sort === "name" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
      const after = cursor
        ? matchSort
          ? cursor.value === ""
            ? Prisma.sql`("matchValue" IS NULL AND "candidateKey" > ${cursor.key} COLLATE "C")`
            : Prisma.sql`("matchValue" IS NULL OR "matchValue" ${sort === "score" ? Prisma.sql`<` : Prisma.sql`>`} ${cursor.value}::numeric OR ("matchValue" = ${cursor.value}::numeric AND "candidateKey" > ${cursor.key} COLLATE "C"))`
          : sort === "name"
            ? Prisma.sql`("sortValue" > ${cursor.value} COLLATE "C" OR ("sortValue" = ${cursor.value} COLLATE "C" AND "candidateKey" > ${cursor.key} COLLATE "C"))`
            : Prisma.sql`("sortValue" < ${cursor.value} COLLATE "C" OR ("sortValue" = ${cursor.value} COLLATE "C" AND "candidateKey" > ${cursor.key} COLLATE "C"))`
        : Prisma.sql`true`;
      const order = Prisma.sql`${matchSort ? Prisma.sql`"matchValue" ${sort === "score" ? Prisma.sql`DESC` : Prisma.sql`ASC`} NULLS LAST` : Prisma.sql`"sortValue" ${direction}`}, "candidateKey" COLLATE "C" ASC`;
      // ponytail: totals and the bounded page share one provider/profile projection and snapshot.
      const result = await tx.$queryRaw<
        Array<
          {
            total: bigint;
            sourceRows: bigint;
            candidates: bigint;
            identifiedCandidates: bigint;
            shortlistedCount: bigint;
            rankAvailable: boolean;
            tierAvailable: boolean;
            scoreAvailable: boolean;
          } & (CandidateQueryRow | { [Key in keyof CandidateQueryRow]: null })
        >
      >(Prisma.sql`${filtered}, ordered AS (
        SELECT *, ${sortValue} AS "sortValue" FROM filtered
      ), candidate_page AS (
        SELECT * FROM ordered WHERE ${after} ORDER BY ${order} LIMIT ${limit + 1}
          OFFSET ${input.cursor ? 0 : (input.offset ?? 0)}
      ), totals AS (
        SELECT (SELECT count(*) FROM filtered) AS "total",
          (SELECT COALESCE(bool_or("rankValue" IS NOT NULL), false) FROM filtered) AS "rankAvailable",
          (SELECT COALESCE(bool_or("tierValue" IS NOT NULL), false) FROM filtered) AS "tierAvailable",
          (SELECT COALESCE(bool_or("scoreValue" IS NOT NULL), false) FROM filtered) AS "scoreAvailable",
          COALESCE(sum("discoveryCount"), 0)::bigint AS "sourceRows", count(*) AS "candidates",
          count(*) FILTER (WHERE "countIdentified") AS "identifiedCandidates",
          count(*) FILTER (WHERE "shortlisted") AS "shortlistedCount" FROM base
      ) SELECT totals.*, candidate_page.* FROM totals LEFT JOIN candidate_page ON true
        ORDER BY ${order}`);
      const rows = result.flatMap(
        ({
          total: _total,
          sourceRows: _sourceRows,
          candidates: _candidates,
          identifiedCandidates: _identifiedCandidates,
          shortlistedCount: _shortlisted,
          rankAvailable: _rankAvailable,
          tierAvailable: _tierAvailable,
          scoreAvailable: _scoreAvailable,
          ...row
        }) => (row.candidateKey === null ? [] : [row]),
      );
      const selected = rows.slice(0, limit);
      // The list renders match fields and page provenance only, never action artifacts.
      const pages = await candidateProfilePages(tx, actor, role.id, selected);

      const last = selected.at(-1);
      const {
        total,
        rankAvailable,
        tierAvailable,
        scoreAvailable,
        sourceRows,
        candidates,
        identifiedCandidates,
        shortlistedCount,
      } = result[0]!;
      const counts = {
        sourceRows,
        candidates,
        identifiedCandidates,
        shortlisted: shortlistedCount,
      };
      const attached = await attachedCrmTarget(tx, actor, role.id, role.sourceThreadId);
      const bound = role.crmBindingEffectId
        ? await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId)
        : null;
      const { syncs, identityIds } = await candidateCrmIdentities(
        tx,
        actor,
        role.id,
        bound,
        selected.map((row) => row.candidateKey),
        pages,
      );
      const savedProfiles = await listRecruitingSavedProfiles(
        tx,
        actor,
        selected.map((row) => row.candidateKey),
      );
      const { reports, evidenceByKey, hardCriteria } = await readRecruitingCandidateReports(
        tx,
        role.id,
        selected,
      );
      // Each saved row's own profile facts, on pages already authorized above. Display them
      // before the background projection finishes, without waiting for media.
      const selectedSources = new Map(
        selected.map((row) => [
          row.candidateKey,
          {
            rowIndex: row.sourceRowIndex,
            latestPageId: row.sourcePageId,
            pageIds: new Set([row.sourcePageId, ...row.profileSourcePageIds]),
          },
        ]),
      );
      const factRows = pages.size
        ? await tx.recruitingCandidateOccurrence.findMany({
            where: {
              pageId: { in: [...pages.keys()] },
              candidateKey: { in: [...selectedSources.keys()] },
              profileFacts: { not: Prisma.DbNull },
            },
            select: { pageId: true, rowIndex: true, candidateKey: true, profileFacts: true },
          })
        : [];
      for (const entry of factRows) {
        const page = pages.get(entry.pageId)!;
        const selectedSource = selectedSources.get(entry.candidateKey);
        if (
          !selectedSource?.pageIds.has(entry.pageId) ||
          (selectedSource.latestPageId === entry.pageId &&
            entry.rowIndex !== selectedSource.rowIndex)
        )
          continue;
        const source = RecruitingSavedProfileSchema.safeParse({
          ...(entry.profileFacts as object),
          personKey: entry.candidateKey,
          provider: "people_search",
          fetchedAt: page.observedAt.toISOString(),
        });
        const saved = savedProfiles.get(entry.candidateKey);
        if (source.success && (!saved || source.data.fetchedAt > saved.fetchedAt))
          savedProfiles.set(entry.candidateKey, {
            ...source.data,
            ...mergeRecruitingProfileFacts(saved, source.data),
          });
      }
      await withCompanyFacts(tx, savedProfiles.values());
      const readOriginal = includeOriginalReport && !input.offset && input.shortlisted === undefined &&
        !input.sourceEffectId && !input.rankingGroup;
      const report = !input.cursor && !exactKeys && !input.query
        ? await readRoleReport(tx, actor, role.id, undefined, !readOriginal)
        : null;
      return ListRecruitingCandidatesOutput.parse({
        ...(report ? { reportReferences: report.references } : {}),
        ...(readOriginal && (report?.latestPublishedReport || report?.latestRoleReply)
          ? { originalRoleReport: report } : {}),
        sortAvailability: { rank: rankAvailable, tier: tierAvailable, score: scoreAvailable },
        crmTarget: attached
          ? { bindingEffectId: null, target: attached }
          : bound
            ? { bindingEffectId: bound.bindingEffectId, target: bound.target }
            : null,
        roleId: role.id,
        roleRevisionId: role.currentRevisionId,
        items: selected.map(
          ({
            reviewerPageId,
            providerPageId,
            reviewerRoleRevisionId,
            reviewerGrade,
            reviewerScore,
            gradeReason,
            gradeProviderEffectId,
            providerScore,
            providerRoleRevisionId,
            rankingValue: _ranking,
            matchValue: _match,
            rankValue: _rank,
            tierValue: _tier,
            scoreValue: _score,
            sortValue: _sort,
            sourcePageId,
            sourceRowIndex,
            profileSourcePageIds: _profilePages,
            countIdentified: _identified,
            origin,
            consideration,
            ...profile
          }) => {
            const savedProfile = savedProfiles.get(profile.candidateKey) ?? null;
            const currentJob = savedProfile?.experience.find((job) => job.is_current === true);
            const decision = candidateConsideration(actor, consideration);
            const numeric = (value: unknown) =>
              value === null || value === undefined ? null : Number(value);
            return {
              ...profile,
              title: profile.title ?? currentJob?.title ?? null,
              company: profile.company ?? currentJob?.company_name ?? null,
              location: profile.location ?? currentJob?.location ?? null,
              ...(origin ? { origin } : {}),
              qualification: origin
                ? undefined
                : currentCandidateQualification(
                    consideration,
                    actor,
                    profile.recruiterVerdict,
                    evidenceByKey.get(profile.candidateKey),
                    hardCriteria,
                    reviewerGrade ?? null,
                  ),
              ranking: recruitingCandidateRanking({
                source: reviewerRoleRevisionId ? "exa" : "none",
                roleRevisionId: reviewerRoleRevisionId ?? null,
                sourceEffectId: reviewerPageId ?? null,
                ...(gradeProviderEffectId
                  ? { providerEffectId: gradeProviderEffectId, reason: gradeReason }
                  : {}),
                currentRoleRevisionId: role.currentRevisionId,
                grade: reviewerGrade ?? null,
                score: numeric(reviewerScore),
              }),
              match: {
                rank: numeric(_rank),
                tier: ["Strong", "Promising", "Partial", "Uncertain"][numeric(_tier) ?? -1] ?? null,
                score: numeric(_score),
              },
              crm: syncs.get(profile.candidateKey) ?? null,
              ...(identityIds.has(profile.candidateKey)
                ? { crmCandidateIds: [...identityIds.get(profile.candidateKey)!] }
                : {}),
              savedProfile,
              decision: decision?.operation ?? null,
              decisionReason: decision?.source.quote ?? null,
              decisionAt: decision?.source.createdAt ?? null,
              ...(sourcePageId && sourceRowIndex !== null
                ? {
                    latestSource: {
                      ...candidateSourceReference(pages.get(sourcePageId)!, sourceRowIndex),
                      ...(reports.has(`${sourcePageId}:${sourceRowIndex}`)
                        ? { report: reports.get(`${sourcePageId}:${sourceRowIndex}`) }
                        : {}),
                    },
                  }
                : {}),
            };
          },
        ),
        nextCursor:
          rows.length > limit && last
            ? writeCandidateCursor(scope, last.sortValue, last.candidateKey)
            : null,
        total: Number(total),
        ...(searches.length > 1
          ? {
              searches: searches.map(({ id, startedAt, people }) => ({
                id,
                startedAt: startedAt.toISOString(),
                people,
              })),
              search: search?.id ?? null,
            }
          : {}),
        counts: Object.fromEntries(
          Object.entries(counts).map(([key, value]) => [key, Number(value)]),
        ),
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Saved Home totals for the recruiter's active role conversations, from a single snapshot. */
export async function recruitingOverviewRoster(prisma: Pick<PrismaClient, "$queryRaw">, actor: Actor) {
  const groups = await prisma.$queryRaw<{
    id: string;
    roleId: string;
    threadId: string;
    dates: (Date | null)[];
  }[]>(Prisma.sql`
    SELECT g.id, r.id AS "roleId", t.id AS "threadId",
      ARRAY(SELECT c."shortlistedAt" FROM recruiting_candidates c
            WHERE c."roleId"=r.id AND c.shortlisted) AS dates
    FROM chat_groups g
    JOIN threads t ON t."groupId"=g.id AND t."spaceId"=g."spaceId" AND t."userId"=g."userId"
    JOIN recruiting_roles r ON r.id=t."activeRecruitingRoleId" AND r."sourceThreadId"=t.id
      AND r."spaceId"=g."spaceId" AND r."userId"=g."userId" AND r."archivedAt" IS NULL
    WHERE g."userId"=${actor.userId} AND g."spaceId"=${actor.spaceId} AND g."archivedAt" IS NULL
      AND (SELECT count(*) FROM chat_group_members m JOIN bots b ON b.id=m."botId"
           WHERE m."groupId"=g.id AND b."archivedAt" IS NULL) >= ${GROUP_MEMBER_MIN}
    ORDER BY g.pinned DESC, g."updatedAt" DESC, g.id
  `);
  return groups.map(({ dates, ...group }) => ({
    ...group,
    shortlist: { total: dates.length, dates: dates.map((date) => date?.toISOString() ?? null) },
  }));
}

/** Shortlisted people's shortlist dates for one role; one narrow indexed read, no reports. */
export async function listRecruitingShortlistDates(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
): Promise<{ total: number; dates: (string | null)[] }> {
  return prisma.$transaction(async (tx) => {
    const role = await requireRole(tx, actor, roleId);
    const rows = await tx.recruitingCandidate.findMany({
      where: { roleId: role.id, shortlisted: true },
      select: { shortlistedAt: true },
    });
    return {
      total: rows.length,
      dates: rows.map((row) => row.shortlistedAt?.toISOString() ?? null),
    };
  });
}

export async function setRecruitingCandidateShortlist(
  prisma: PrismaClient,
  actor: Actor,
  raw: ShortlistInput,
): Promise<ShortlistOutput> {
  const input = SetRecruitingCandidateShortlistInput.parse(raw);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${input.threadId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    return setCandidateShortlistInTransaction(tx, actor, input);
  });
}

async function shortlistTarget(
  tx: Tx,
  actor: Actor,
  input: ShortlistInput,
  authorizedThread?: Awaited<ReturnType<typeof requireThread>>,
) {
  const thread = authorizedThread ?? (await requireThread(tx, actor, input.threadId));
  if (thread.activeRecruitingRoleId !== input.roleId) throw new IsolationError();
  const role = await requireRole(tx, actor, input.roleId, true, thread);
  const [candidate] = await readRoleDecisionPeople(tx, actor, role.id, [input.candidateKey]);
  if (!candidate) throw new IsolationError();
  if (candidate.revision !== input.expectedRevision) throw new RecruitingConflictError();
  return { thread, role, candidate };
}

async function candidateProfiles(
  tx: Tx,
  actor: Actor,
  roleId: string,
  people: readonly DecisionPerson[],
) {
  const sourced = people
    .filter((person) => !person.displayName)
    .map((person) => person.candidateKey);
  const profiles = sourced.length
    ? await tx.$queryRaw<
        Pick<
          CandidateQueryRow,
          | "candidateKey"
          | "name"
          | "linkedinUrl"
          | "resumeUrl"
          | "sourcePageId"
          | "profileSourcePageIds"
        >[]
      >(
        Prisma.sql`${candidateIndexQuery(roleId)} SELECT "candidateKey", "name", "linkedinUrl", "resumeUrl", "sourcePageId", "profileSourcePageIds" FROM base WHERE "candidateKey" IN (${Prisma.join(sourced)})`,
      )
    : [];
  if (profiles.length !== sourced.length) throw new IsolationError();
  await candidateProfilePages(tx, actor, roleId, profiles);
  const byKey = new Map(profiles.map((p) => [p.candidateKey, p]));
  return people.map(
    (p) =>
      byKey.get(p.candidateKey) ?? { name: p.displayName!, linkedinUrl: null, resumeUrl: null },
  );
}

export async function setCandidateShortlistInTransaction(
  tx: Tx,
  actor: Actor,
  input: ShortlistInput,
  native?: { runId: string; botId: string; effectId: string },
  target?: Awaited<ReturnType<typeof shortlistTarget>>,
) {
  const { thread, role, candidate } = target ?? (await shortlistTarget(tx, actor, input));
  if (candidate.shortlisted === input.shortlisted)
    return {
      roleId: role.id,
      candidateKey: candidate.candidateKey,
      shortlisted: candidate.shortlisted,
      revision: candidate.revision,
    };
  if (input.shortlisted) {
    // One shortlist at a time per account, so parallel adds cannot pass the plan's limit together.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`account-plan-shortlist:${actor.userId}`}, 0))`;
    requirePlanRoom(await accountPlan(tx, actor.userId), "shortlist");
  }
  await persistRoleDecisionPeople(tx, role.id, [candidate]);
  // A shortlist the agent made is reported in its own reply; only a recruiter's page action is
  // written into the conversation, where it tells the agent what the recruiter did.
  // The profile read also refuses a person whose profile came from another account.
  const profile = (await candidateProfiles(tx, actor, role.id, [candidate]))[0]!;
  const identity = [profile.name ?? "Unnamed candidate", profile.linkedinUrl ?? profile.resumeUrl]
    .filter(Boolean)
    .join(" · ");
  const message = native
    ? undefined
    : await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "user",
        clientNonce: `recruiting-shortlist:${JSON.stringify([role.id, role.currentRevisionId, candidate.candidateKey, candidate.revision, input.shortlisted])}`,
        blocks: [
          {
            kind: "text",
            text: `${input.shortlisted ? "Shortlist" : "Remove from shortlist"} ${identity} for ${role.title} (requirements version ${role.revision}).`,
          },
        ],
      });
  const changed = await tx.recruitingCandidate.updateMany({
    where: {
      roleId: role.id,
      candidateKey: candidate.stateKey,
      // A batch can read a fresh revision after the recruiter has taken this person off the role.
      ...(input.shortlisted ? { removedAt: null } : {}),
      revision: input.expectedRevision,
    },
    data: {
      shortlisted: input.shortlisted,
      shortlistedAt: input.shortlisted ? (candidate.shortlistedAt ?? new Date()) : null,
      revision: candidate.revision + 1,
      shortlistMessageId: message?.id ?? null,
    },
  });
  if (changed.count !== 1) throw new RecruitingConflictError();
  await recordRecruitingChange(tx, actor, thread, role.id);
  return {
    roleId: role.id,
    candidateKey: candidate.candidateKey,
    shortlisted: input.shortlisted,
    revision: candidate.revision + 1,
  };
}

type NativeShortlistContext = LiveRunRef & { threadId: string; botId: string };

async function nativeShortlistTarget(
  tx: Tx,
  actor: Actor,
  trusted: NativeShortlistContext,
  input: ReturnType<typeof RecruitingShortlistToolInputSchema.parse>,
  authorized?: Awaited<ReturnType<typeof lockLiveRecruitingRun>>,
) {
  const { run, thread } = authorized ?? (await lockLiveRecruitingRun(tx, actor, trusted.runId));
  if (run.threadId !== trusted.threadId || run.botId !== trusted.botId) throw new IsolationError();
  requireLiveRun(run);
  const { expectedRoleRevision, ...selection } = input;
  const target = await shortlistTarget(tx, actor, { ...selection, threadId: thread.id }, thread);
  if (target.role.revision !== expectedRoleRevision) throw new RecruitingConflictError();
  return { ...target, run };
}

export async function prepareNativeRecruitingShortlist(
  prisma: PrismaClient,
  actor: Actor,
  trusted: NativeShortlistContext,
  raw: unknown,
) {
  const input = RecruitingShortlistToolInputSchema.parse(raw);
  return prisma.$transaction(async (tx) => {
    const { role, candidate } = await nativeShortlistTarget(tx, actor, trusted, input);
    const profile = (await candidateProfiles(tx, actor, role.id, [candidate]))[0]!;
    if (!profile.name?.trim()) throw new IsolationError();
    return {
      candidateName: profile.name,
      roleTitle: role.title,
      shortlisted: input.shortlisted,
    };
  });
}

export async function executeNativeRecruitingShortlist(
  prisma: PrismaClient,
  actor: Actor,
  trusted: NativeShortlistContext & { effectId: string; effectRequest: unknown },
  raw: unknown,
) {
  const input = RecruitingShortlistToolInputSchema.parse(raw);
  if (stableJsonValue(input) !== stableJsonValue(trusted.effectRequest)) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    if (run.threadId !== trusted.threadId || run.botId !== trusted.botId)
      throw new IsolationError();
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR UPDATE`,
    );
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: trusted.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_shortlist",
      },
    });
    if (!effect || stableJsonValue(effect.request) !== stableJsonValue(input))
      throw new IsolationError();
    if (effect.status === "completed") {
      const result = RecruitingShortlistToolResultSchema.parse(effect.result);
      if (
        result.roleId !== input.roleId ||
        (result.candidateKey !== input.candidateKey &&
          !(await readRoleDecisionPeople(tx, actor, input.roleId, [input.candidateKey])).some(
            (person) => person.candidateKey === result.candidateKey,
          )) ||
        result.shortlisted !== input.shortlisted
      )
        throw new IsolationError();
      return result;
    }
    if (effect.status !== "executing") throw new IsolationError();
    const target = await nativeShortlistTarget(tx, actor, trusted, input, { run, thread });
    const { expectedRoleRevision: _expectedRoleRevision, ...selection } = input;
    const result = {
      kind: "saved" as const,
      ...(await setCandidateShortlistInTransaction(
        tx,
        actor,
        { ...selection, threadId: run.threadId },
        { runId: run.id, botId: run.botId, effectId: effect.id },
        target,
      )),
    };
    const completed = await tx.externalEffect.updateMany({
      where: {
        id: effect.id,
        spaceId: actor.spaceId,
        runId: run.id,
        status: "executing",
        run: {
          status: "running",
        },
      },
      data: { status: "completed", result },
    });
    if (completed.count !== 1) throw new IsolationError();
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.recorded",
      payload: { effectId: effect.id, tool: "recruiting_shortlist", result },
    });
    return result;
  });
}

/**
 * The role's one saved person a key in another shape names: a list row's "sourced:<key>"
 * ("autumn:<key>" before the rename) or a LinkedIn handle without its prefix. A play 11-24: the
 * prefixed handle was refused, the agent fell back to the list's thin row and told the recruiter
 * the profile showed no evidence.
 */
async function candidateByOtherKeyShape(
  tx: Pick<Tx, "recruitingCandidate">,
  roleId: string,
  given: string,
) {
  const key = given.replace(/^(sourced|autumn):/, "");
  const handle = key.split("/").pop();
  if (!handle) return null;
  const near = await tx.recruitingCandidate.findMany({
    where: { roleId, OR: [{ candidateKey: key }, { candidateKey: { endsWith: `/${handle}` } }] },
    take: 2,
  });
  return near.length === 1 ? (near[0] ?? null) : null;
}

export async function listRecruitingCandidateSources(
  prisma: PrismaClient,
  actor: Actor,
  raw: CandidateSourcesInput,
): Promise<CandidateSourcesOutput> {
  const input = ListRecruitingCandidateSourcesInput.parse(raw);
  const result = await prisma.$transaction(
    async (tx) => {
      const role = await requireRole(tx, actor, input.roleId);
      const candidate =
        (await tx.recruitingCandidate.findUnique({
          where: { roleId_candidateKey: { roleId: role.id, candidateKey: input.candidateKey } },
        })) ?? (await candidateByOtherKeyShape(tx, role.id, input.candidateKey));
      if (!candidate) throw new IsolationError();
      const scope = candidateCursorScope({
        roleId: role.id,
        candidateKey: candidate.candidateKey,
        kind: "sources",
      });
      const cursor = readCandidateCursor(input.cursor, scope);
      const limit = input.limit ?? 25;
      if (cursor) {
        const rowIndex = Number(cursor.value);
        if (!Number.isSafeInteger(rowIndex) || rowIndex < 0) throw new RecruitingConflictError();
        const anchor = await tx.recruitingCandidateOccurrence.findUnique({
          where: { pageId_rowIndex: { pageId: cursor.key, rowIndex } },
        });
        if (anchor?.roleId !== role.id || anchor.candidateKey !== candidate.candidateKey)
          throw new RecruitingConflictError();
      }
      const where = { roleId: role.id, candidateKey: candidate.candidateKey };
      const total = await tx.recruitingCandidateOccurrence.count({ where });
      const rows = await tx.recruitingCandidateOccurrence.findMany({
        where,
        orderBy: [{ page: { observedAt: "desc" } }, { pageId: "desc" }, { rowIndex: "desc" }],
        ...(cursor
          ? {
              cursor: { pageId_rowIndex: { pageId: cursor.key, rowIndex: Number(cursor.value) } },
              skip: 1,
            }
          : {}),
        take: limit + 1,
        include: { page: { include: { effect: { select: { request: true } } } } },
      });
      const selected = rows.slice(0, limit);
      const pages = new Map<string, (typeof selected)[number]["page"]>();
      for (const { page } of selected) {
        if (page.roleId !== role.id) throw new IsolationError();
        pages.set(page.effectId, page);
      }
      await candidatePageArtifacts(tx, actor, [...pages.values()]);
      const last = selected.at(-1);
      const syncs = new Map<string, RecruitingCrmCandidateSync[]>(
        selected.map((row) => [`${row.pageId}:${row.rowIndex}`, []]),
      );
      const imports = selected.length
        ? await tx.recruitingCrmImport.findMany({
            where: {
              occurrence: where,
              OR: selected.map((row) => ({ pageId: row.pageId, rowIndex: row.rowIndex })),
            },
            include: { effect: true, occurrence: true },
            orderBy: [{ effect: { createdAt: "asc" } }, { effectId: "asc" }],
          })
        : [];
      for (const link of imports) {
        if (
          !syncs.has(`${link.pageId}:${link.rowIndex}`) ||
          link.occurrence.roleId !== role.id ||
          link.occurrence.candidateKey !== candidate.candidateKey
        )
          throw new IsolationError();
      }
      const projected = await crmSourceSync(tx, actor, imports, { pages, sources: selected });
      for (const link of imports)
        syncs.get(`${link.pageId}:${link.rowIndex}`)!.push(projected.get(link.effectId)!);
      const assessments = await readRecruitingAssessments(tx, role.id, [candidate.candidateKey]);
      const roleAssessment = recruitingAssessmentFields(assessments.get(candidate.candidateKey));
      const savedProfile = (await listRecruitingSavedProfiles(tx, actor, [candidate.candidateKey])).get(candidate.candidateKey);
      return ListRecruitingCandidateSourcesOutput.parse({
        ...(roleAssessment.length ? { roleAssessment } : {}),
        ...(savedProfile ? { savedProfile } : {}),
        roleId: role.id,
        roleRevisionId: role.currentRevisionId,
        candidateKey: candidate.candidateKey,
        items: selected.map(({ page, rowIndex }) => ({
          crmImports: syncs.get(`${page.effectId}:${rowIndex}`)!,
          ...candidateSourceReference(page, rowIndex),
        })),
        nextCursor:
          rows.length > limit && last
            ? writeCandidateCursor(scope, String(last.rowIndex), last.pageId)
            : null,
        total,
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return result;
}

// ---------------------------------------------------------------------------
// Calibration review rounds: which ten saved people each round showed the recruiter, and the
// recruiter's decision to move on to finding more people. The search owns matching; this only keeps
// identity, ordering and the human decision.
// ---------------------------------------------------------------------------

type CalibrationRoundInput = Extract<
  RecruitingResearchToolInput,
  { operation: "calibration_round" }
>;

const NAMED_PERSON_PREFIX = "person:";
const slug = (text: string) =>
  text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
/** The key of a person known only by name (and company). */
function namedPersonKey(name?: string, company?: string) {
  const who = name && slug(name);
  if (!who) return undefined;
  const where = company && slug(company);
  return `${NAMED_PERSON_PREFIX}${who}${where ? `@${where}` : ""}`;
}

export async function saveRecruiterSuppliedContact(
  prisma: PrismaClient,
  actor: Actor,
  runId: string,
  effectId: string,
  input: Extract<RecruitingResearchToolInput, { operation: "save_contact" }>,
) {
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, runId, false);
    await tx.$queryRaw`SELECT id FROM external_effects WHERE id=${effectId} FOR UPDATE`;
    const effect = await tx.externalEffect.findFirst({
      where: { id: effectId, runId, spaceId: actor.spaceId, kind: "recruiting_research" },
    });
    if (!effect || stableJsonValue(effect.request) !== stableJsonValue(input))
      throw new IsolationError();
    if (effect.status === "completed") return effect.result;
    requireLiveRun(run);
    if (effect.status !== "executing" || !thread.activeRecruitingRoleId) throw new IsolationError();
    const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, true, thread);
    if (role.archivedAt) throw new IsolationError();
    const id = input.sourceMessageId ?? run.sourceMessageId;
    const source =
      id &&
      (await tx.message.findFirst({
        where: {
          threadId: thread.id,
          role: "user",
          botId: null,
          OR: [{ id }, { clientNonce: roleSourceNonce(nativeRecruiterDeliveryKey(id)) }],
        },
        include: humanMessageInclude,
      }));
    // Which message gave the address, and which saved person it belongs to, are the agent's
    // reading of the recruiter's words; code only checks that both references exist (P9).
    if (!source || !isNativeHumanMessage(source))
      throw new Error(
        "sourceMessageId must be a recruiter message in this role conversation (or its local copy of a forwarded one).",
      );
    const email = input.email?.toLowerCase();
    // The LinkedIn profile is the person's identity across roles (P7), so a link alone saves them.
    const linkedin = input.linkedinUrl === undefined ? undefined : recruitingLinkedinPersonKey(input.linkedinUrl);
    if (linkedin === null) throw new Error("linkedinUrl must be a LinkedIn profile link (linkedin.com/in/...).");
    // A person can be saved from only their name (a screenshot, a file, the recruiter's words):
    // the key names them until a LinkedIn link or email is saved for them (user 12-20).
    const byName = !email && !linkedin ? namedPersonKey(input.name, input.company) : undefined;
    if (!email && !linkedin && !byName) throw new Error("Give the person's name, email or LinkedIn profile link.");
    const named =
      input.candidateKey &&
      (await tx.recruitingCandidate.findUnique({
        where: { roleId_candidateKey: { roleId: role.id, candidateKey: input.candidateKey } },
        select: { candidateKey: true },
      }));
    if (input.candidateKey && !named)
      throw new Error("candidateKey is not a saved person in this role.");
    const exact = { equals: email, mode: "insensitive" as const };
    const matches = await tx.recruitingCandidate.findMany({
      where: {
        roleId: role.id,
        OR: [
          ...(email ? [{ contactEmail: exact }, { occurrences: { some: { email: exact } } }] : []),
          ...(linkedin ? [{ candidateKey: linkedin }] : []),
        ],
      },
      select: { candidateKey: true },
      take: 3,
    });
    let candidateKey = named
      ? named.candidateKey
      : (matches.find((match) => match.candidateKey === linkedin) ?? matches[0])?.candidateKey ??
        linkedin ?? (email ? `contact:${email}` : byName!);
    // A person saved by name takes the identity found for them later, when no one holds it yet.
    const found = linkedin ?? (email ? `contact:${email}` : undefined);
    if (named && candidateKey.startsWith(NAMED_PERSON_PREFIX) && found && !matches.length) {
      await tx.recruitingCandidate.update({
        where: { roleId_candidateKey: { roleId: role.id, candidateKey } },
        data: { candidateKey: found },
      });
      candidateKey = found;
    }
    if (named) {
      // An address already filed under someone else in this role is an identity question.
      if (matches.some((match) => match.candidateKey !== named.candidateKey))
        throw new Error(
          "This address is already saved for another person in this role. Resolve their identity before saving.",
        );
    } else if (email && matches.length > 1) {
      const alias = (await readRoleMailContacts(tx, actor, role.id)).find(
        (item) => item.key === `contact:${email}` && item.sources.length === 1,
      );
      if (
        !alias ||
        !matches.every((match) => match.candidateKey === alias.key || match.candidateKey === alias.sources[0])
      )
        throw new Error(
          "Multiple role contacts share this address. Resolve their identity before saving.",
        );
      candidateKey = alias.sources[0]!;
    }
    await tx.recruitingCandidate.upsert({
      where: { roleId_candidateKey: { roleId: role.id, candidateKey } },
      create: { roleId: role.id, candidateKey, contactName: input.name, contactEmail: email },
      update: { removedAt: null, ...(input.name ? { contactName: input.name } : {}), ...(email ? { contactEmail: email } : {}) },
    });
    const result = {
      roleId: role.id, candidateKey, ...(email ? { email } : {}), sourceMessageId: source.id,
      ...(byName ? { savedByNameOnly: true } : {}),
      ...(linkedin ? { linkedinUrl: `https://www.linkedin.com${linkedin.slice("linkedin:".length)}` } : {}),
    };
    await tx.externalEffect.update({
      where: { id: effectId },
      data: { status: "completed", result },
    });
    await recordRecruitingChange(tx, actor, thread, role.id);
    return result;
  });
}

/** The target belongs to the recruiter's actual message, including its native Kruit copy.
 * Holding the role lock also serializes request changes with round publication. */
export async function saveRoleSearchTarget(
  prisma: PrismaClient,
  actor: Actor,
  runId: string,
  effectId: string,
  input: Extract<
    RecruitingResearchToolInput,
    {
      operation:
        | "set_search_target"
        | "resume_search"
        | "set_search_budget"
        | "propose_search_budget";
    }
  >,
) {
  return prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, runId, false);
    await tx.$queryRaw`SELECT id FROM external_effects WHERE id=${effectId} FOR UPDATE`;
    const effect = await tx.externalEffect.findFirst({
      where: { id: effectId, runId, spaceId: actor.spaceId, kind: "recruiting_research" },
    });
    if (!effect || stableJsonValue(effect.request) !== stableJsonValue(input))
      throw new IsolationError();
    if (effect.status === "completed") return effect.result;
    requireLiveRun(run);
    if (effect.status !== "executing") throw new IsolationError();
    const roleId =
      input.operation === "propose_search_budget"
        ? await budgetProposalRole(tx, actor, thread.activeRecruitingRoleId, run.botId, input)
        : thread.activeRecruitingRoleId;
    if (!roleId) throw new IsolationError("Save a search instruction in its role conversation.");
    const role = await requireRole(tx, actor, roleId, true, thread);
    const scope = { ...actor, roleId: role.id, threadId: thread.id, botId: run.botId };
    if (input.operation === "propose_search_budget")
      return proposeRecruitingSearchBudget(tx, scope, runId, effectId, input);
    const { message } = await citedRunSource(tx, actor, run, run.sourceMessageId);
    return applyRecruitingSearchInstruction(tx, scope, message, effectId, input);
  });
}

/**
 * Record the ten saved people a calibration round shows. After the first round every person must
 * be new: returned after the previous round and never shown before (the playbook's
 * "exclude everyone already seen").
 */
export async function saveRecruitingCalibrationRound<P>(
  prisma: PrismaClient,
  actor: Actor,
  trusted: LiveRunRef & {
    effectId: string;
    effectRequest: unknown;
  },
  raw: CalibrationRoundInput,
  /** Builds what the round posts (list text, file bytes) before any row is locked. */
  prepare: (round: PlannedCalibrationRound) => Promise<P>,
  publish: (
    tx: Tx,
    round: PlannedCalibrationRound,
    prepared: P,
  ) => Promise<{
    shownToRecruiter: { messageId: string; threadId: string; roleId: string; listed: number };
  }>,
) {
  const input = RecruitingResearchToolInputSchema.parse(raw);
  if (
    input.operation !== "calibration_round" ||
    stableJsonValue(input) !==
      stableJsonValue(RecruitingResearchToolInputSchema.parse(trusted.effectRequest))
  )
    throw new IsolationError();
  // Reads, list building and the file upload run before the conversation is locked; the locked
  // transaction re-checks only what a concurrent writer could change and writes (stage round K
  // 12-09: this transaction held the conversation and run rows through the role's reads and a
  // storage upload, 4–14 s, while the role's other writes and its replies queued behind it).
  const current = await prisma.externalEffect.findFirst({
    where: { id: trusted.effectId, spaceId: actor.spaceId, runId: trusted.runId, kind: "recruiting_research" },
    select: { status: true, result: true },
  });
  if (current?.status === "completed") return current.result;
  const planned = await planCalibrationRound(prisma, actor, trusted.runId, input);
  const prepared = planned.candidateKeys.length ? { value: await prepare(planned) } : null;
  let continuation: (Actor & { roleId: string; threadId: string; botId: string; round: number }) | undefined;
  const saved = await prisma.$transaction(async (tx) => {
    const { run, thread } = await lockLiveRecruitingRun(tx, actor, trusted.runId, false);
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "external_effects" WHERE "id" = ${trusted.effectId} FOR NO KEY UPDATE`,
    );
    const saving = await tx.externalEffect.findFirst({
      where: {
        id: trusted.effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_research",
      },
    });
    if (
      !saving ||
      stableJsonValue(RecruitingResearchToolInputSchema.parse(saving.request)) !==
        stableJsonValue(input)
    )
      throw new IsolationError();
    if (saving.status === "completed") return saving.result;
    if (!["running", "waiting_input", "waiting_takeover"].includes(run.status)) throw new IsolationError();
    if (saving.status !== "executing" || thread.activeRecruitingRoleId !== planned.roleId)
      throw new IsolationError();
    const role = await requireRole(tx, actor, planned.roleId, true, thread);
    if (role.revision !== input.expectedRoleRevision) throw new RecruitingConflictError();
    let result;
    if (!prepared) {
      result = { status: "results_only", roleId: role.id };
    } else {
      const keys = planned.candidateKeys;
      const alreadyShown = await tx.recruitingCalibrationRound.findFirst({
        where: { roleId: role.id, candidateKeys: { hasSome: [...keys] } },
        select: { round: true },
      });
      if (alreadyShown)
        throw new RecruitingCalibrationRoundError(
          `Candidates already published in round ${alreadyShown.round} cannot be shown in a new calibration round.`,
        );
      const previous = await tx.recruitingCalibrationRound.findFirst({
        where: { roleId: role.id },
        orderBy: { round: "desc" },
        select: { round: true, approvedAt: true },
      });
      // Another round landed while this one was built: its number and file name are stale.
      if ((previous?.round ?? 0) + 1 !== planned.round) throw new RecruitingConflictError();
      if (isAutomationRunTrigger(run.trigger) && previous?.approvedAt) throw new RecruitingConflictError();
      const round = await tx.recruitingCalibrationRound.create({
        data: {
          roleId: role.id,
          round: planned.round,
          candidateKeys: [...keys],
          effectId: saving.id,
          ownerBotId: run.botId,
        },
      });
      const recorded = {
        roleId: role.id,
        round: round.round,
        candidateKeys: round.candidateKeys,
      };
      result = {
        status: "saved",
        ...recorded,
        ...(await publish(tx, planned, prepared.value)),
      };
      if (input.requestId) {
        await settlePublishedTerminal(tx, {
          roleId: role.id,
          spaceId: actor.spaceId,
          requestId: input.requestId,
          threadId: thread.id,
          messageId: result.shownToRecruiter.messageId,
          effectId: saving.id,
          candidateKeys: keys,
        });
        continuation = { ...actor, roleId: role.id, threadId: thread.id, botId: run.botId, round: round.round };
      }
    }
    const completed = await tx.externalEffect.updateMany({
      where: {
        id: saving.id,
        spaceId: actor.spaceId,
        runId: run.id,
        status: "executing",
        run: {
          status: { in: ["running", "waiting_input", "waiting_takeover"] },
        },
      },
      data: { status: "completed", result },
    });
    if (completed.count !== 1) throw new IsolationError();
    await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "effect.recorded",
      payload: { effectId: saving.id, tool: "recruiting_research", ...result },
    });
    return result;
  });
  // The open request goes on after the list is posted, in its own transaction: it reads the
  // whole role twice, and inside the posting transaction it outran the 15 s limit on a busy stage
  // and the list was refused (round W 12-10: 12 posts refused). A failure here leaves the list
  // posted; the search's own follow-up continues the request.
  if (continuation && input.requestId) {
    const { round, ...key } = continuation;
    await prisma
      .$transaction((tx) => continueRoleDiscovery(tx, key, `round:${round}`, input.requestId))
      .catch((error) =>
        getLogger().warn("recruiting.round.continuation_failed", { roleId: key.roleId, error: String(error) }),
      );
  }
  return saved;
}


export type PlannedCalibrationRound = {
  roleId: string;
  round: number;
  candidateKeys: string[];
  roleTitle: string;
  calibrationSample: boolean;
  qualifications: RoleRequestFacts["candidates"];
};

/** The round's checks on the role's current request, read without locks. */
async function planCalibrationRound(
  tx: PrismaClient,
  actor: Actor,
  runId: string,
  input: Extract<RecruitingResearchToolInput, { operation: "calibration_round" }>,
): Promise<PlannedCalibrationRound> {
  const run = scoped(
    actor,
    await tx.run.findFirst({
      where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
      select: { spaceId: true, userId: true, threadId: true, trigger: true },
    }),
  );
  const thread = await requireThread(tx, actor, run.threadId);
  if (!thread.activeRecruitingRoleId) throw new IsolationError();
  const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, false, thread);
  if (role.revision !== input.expectedRoleRevision) throw new RecruitingConflictError();
  const previous = await tx.recruitingCalibrationRound.findFirst({
    where: { roleId: role.id },
    orderBy: { round: "desc" },
    select: { round: true },
  });
  const facts = (
    await roleRequestFacts(tx, actor, [role.id], input.candidateKeys)
  ).get(role.id);
  if (!facts) throw new IsolationError();
  const progress = facts.progress;
  if (progress.requestId !== (input.requestId ?? null))
    throw new RecruitingCalibrationRoundError(
      "This round must name the current requestId from the role's progress.",
    );
  const { keys, calibrating } = requestPresentationPeople(facts, input.candidateKeys);
  const saved = await tx.recruitingCandidate.findMany({
    where: { roleId: role.id, candidateKey: { in: [...keys] } },
    select: { candidateKey: true },
  });
  if (saved.length !== keys.length) {
    const known = new Set(saved.map((row) => row.candidateKey));
    const missing = keys.filter((key) => !known.has(key));
    // A key cut short that several saved people continue: name them so the retry picks one.
    const notes = await Promise.all(
      missing.map(async (key) => {
        const near = await tx.recruitingCandidate.findMany({
          where: { roleId: role.id, candidateKey: { startsWith: key } },
          select: { candidateKey: true },
          orderBy: { candidateKey: "asc" },
          take: 6,
        });
        if (near.length === 1) return `${key} (use ${near[0]?.candidateKey})`;
        if (near.length >= 2 && near.length <= 5)
          return `${key} (saved keys starting with it: ${near.map((row) => row.candidateKey).join(", ")})`;
        // A key spelled from a name several saved people share: choose by profile, never by name.
        const name = (key.split("/").pop() ?? "")
          .replace(/-[^-]*\d[^-]*$/, "")
          .replace(/-/g, " ");
        const namesakes = name.includes(" ")
          ? await tx.recruitingCandidateOccurrence.findMany({
              where: { roleId: role.id, name: { equals: name, mode: "insensitive" } },
              select: { candidateKey: true },
              distinct: ["candidateKey"],
              orderBy: { candidateKey: "asc" },
              take: 6,
            })
          : [];
        if (namesakes.length === 1) return `${key} (use ${namesakes[0]?.candidateKey})`;
        return namesakes.length >= 2
          ? `${key} (saved people with this name, choose by profile: ${namesakes.map((row) => row.candidateKey).join(", ")})`
          : key;
      }),
    );
    // The exact keys to pick from, so one retry is enough instead of guessing keys from names.
    const others = await tx.recruitingCandidateOccurrence.findMany({
      where: { roleId: role.id, candidateKey: { notIn: [...known] } },
      select: { candidateKey: true, name: true, company: true },
      distinct: ["candidateKey"],
      orderBy: { candidateKey: "asc" },
      take: 20,
    });
    const choices = others
      .map(
        (row) =>
          `${row.name ?? "?"}${row.company ? ` (${row.company})` : ""} = ${row.candidateKey}`,
      )
      .join("; ");
    throw new RecruitingCalibrationRoundError(
      `Every person in a calibration round must be a saved candidate of this role. Not saved: ${notes.join(", ")}. The people rows a search returned are already saved under their candidateKey.${choices ? ` Saved people not yet in this round, in key order: ${choices}.` : ""}`,
    );
  }
  const alreadyShown = await tx.recruitingCalibrationRound.findFirst({
    where: { roleId: role.id, candidateKeys: { hasSome: [...keys] } },
    select: { round: true },
  });
  if (alreadyShown)
    throw new RecruitingCalibrationRoundError(
      `Candidates already published in round ${alreadyShown.round} cannot be shown in a new calibration round.`,
    );
  // Automatic turns fill the review sample only. Subsequent batches are already in Results.
  const automatic = isAutomationRunTrigger(run.trigger);
  const room = automatic ? (calibrating ? listRoom(facts) : 0) : keys.length;
  return {
    roleId: role.id,
    round: (previous?.round ?? 0) + 1,
    candidateKeys: keys.slice(0, room),
    roleTitle: role.title,
    calibrationSample: calibrating,
    qualifications: facts.candidates,
  };
}

async function calibrationRoundView(
  tx: Pick<
    Tx,
    | "recruitingCalibrationRound"
    | "recruitingCandidateOccurrence"
    | "recruitingCandidate"
    | "$queryRaw"
  >,
  actor: Actor,
  roleId: string,
  number?: number,
  publicationId?: string,
): Promise<RecruitingCalibrationRound | null> {
  const round = await tx.recruitingCalibrationRound.findFirst({
    where: { roleId, ...(number ? { round: number } : {}) },
    orderBy: { round: "desc" },
  });
  if (!round) return null;
  const publications = publicationId ? await tx.$queryRaw<Array<{
    candidateKeys: string[]; createdAt: Date;
  }>>`
    SELECT sibling."candidateKeys", sibling."createdAt"
    FROM recruiting_calibration_rounds original
    JOIN external_effects effect ON effect.id = original."effectId"
    JOIN recruiting_search_requests request ON request."roleId" = original."roleId"
      AND request."sourceMessageId" = effect.request->>'requestId'
    JOIN recruiting_calibration_rounds sibling ON sibling."roleId" = original."roleId"
    JOIN external_effects other ON other.id = sibling."effectId"
      AND other.request->>'requestId' = request."sourceMessageId"
    WHERE original."roleId" = ${roleId} AND original."effectId" = ${publicationId} AND request.target > 10
    ORDER BY sibling.round` : [];
  const shownAt = new Map<string, Date>();
  for (const publication of publications.length ? publications : [round])
    for (const key of publication.candidateKeys)
      if (!shownAt.has(key)) shownAt.set(key, publication.createdAt);
  const candidateKeys = [...shownAt.keys()];
  // Each person as the round's list in chat showed them: the newest row saved by the time the
  // round was recorded. A later save (a grade's reading of the full profile) can name another
  // employer, and the page must not disagree with the chat. A person with no row by then falls
  // back to their newest row.
  const rows = await tx.recruitingCandidateOccurrence.findMany({
    where: { roleId, candidateKey: { in: candidateKeys } },
    select: {
      candidateKey: true,
      name: true,
      title: true,
      company: true,
      location: true,
      linkedinUrl: true,
      page: { select: { observedAt: true } },
    },
    orderBy: [{ page: { observedAt: "desc" } }, { rowIndex: "asc" }],
  });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows)
    if (row.page.observedAt <= shownAt.get(row.candidateKey)! && !latest.has(row.candidateKey))
      latest.set(row.candidateKey, row);
  for (const row of rows) if (!latest.has(row.candidateKey)) latest.set(row.candidateKey, row);
  const decisions = new Map(
    (
      await tx.recruitingCandidate.findMany({
        where: {
          roleId,
          candidateKey: { in: candidateKeys },
          consideration: { not: Prisma.DbNull },
        },
        select: { candidateKey: true, consideration: true },
      })
    ).map((candidate) => [
      candidate.candidateKey,
      candidateConsideration(actor, candidate.consideration)?.operation,
    ]),
  );
  const verdicts = await readRecruiterVerdicts(tx, actor, {
    roleId,
    candidateKeys: candidateKeys,
  });
  const [rejected, shortlistedCount] = await Promise.all([
    readCalibrationRejection(tx, round.effectId),
    tx.recruitingCandidate.count({ where: { roleId, shortlisted: true } }),
  ]);
  return {
    ...(publications.length ? { requestTable: true } : {}),
    shortlistedCount,
    round: round.round,
    ...(rejected ? { rejected: true } : {}),
    createdAt: round.createdAt.toISOString(),
    approvedAt: round.approvedAt?.toISOString() ?? null,
    candidates: candidateKeys.map((candidateKey, index) => {
      const row = latest.get(candidateKey);
      const decision = decisions.get(candidateKey);
      return {
        number: index + 1,
        candidateKey,
        name: row?.name ?? null,
        title: row?.title ?? null,
        company: row?.company ?? null,
        location: row?.location ?? null,
        linkedinUrl: row?.linkedinUrl ?? null,
        ...(decision === "hold" || decision === "pass" ? { decision } : {}),
        ...(verdicts.has(candidateKey) ? { recruiterVerdict: verdicts.get(candidateKey) } : {}),
      };
    }),
  };
}

/** The latest calibration round of the thread's active role, for the panel and the agent. */
export async function readRecruitingCalibrationRound(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; roleId?: string; round?: number; roundId?: string },
): Promise<{
  roleId: string | null;
  round: RecruitingCalibrationRound | null;
  progress?: RecruitingCalibrationRound["progress"];
  notShownInChat?: string[];
  runId: string | null;
}> {
  return prisma.$transaction(async (tx) => {
    const thread = await requireThread(tx, actor, input.threadId);
    // A role conversation reads its own role; the global conversation names one.
    const roleId = thread.activeRecruitingRoleId ?? input.roleId;
    if (!roleId) return { roleId: null, round: null, runId: null };
    const role = await requireRole(tx, actor, roleId, false, thread);
    const publication = input.roundId && await tx.recruitingCalibrationRound.findFirst({
      where: { effectId: input.roundId, roleId: role.id }, select: { round: true },
    });
    if (input.roundId && !publication) return { roleId: role.id, round: null, runId: null };
    const round = await calibrationRoundView(tx, actor, role.id, publication ? publication.round : input.round, input.roundId);
    const facts = await roleRequestFacts(
      tx,
      actor,
      [role.id],
      round?.candidates.map((person) => person.candidateKey),
    );
    const current = facts.get(role.id);
    if (round && current) {
      round.progress = current.progress;
      round.expansionAuthorized = current.calibrated;
      for (const person of round.candidates)
        person.qualification = current.candidates.get(person.candidateKey);
    }
    // The run whose recording call saved the round: the card that takes its votes is that run's.
    const recorded = round
      ? await tx.recruitingCalibrationRound.findFirst({
          where: { roleId: role.id, round: round.round },
          select: { effectId: true },
        })
      : null;
    const effect = recorded
      ? await tx.externalEffect.findUnique({
          where: { id: recorded.effectId },
          select: { runId: true },
        })
      : null;
    return {
      roleId: role.id,
      round,
      progress: current?.progress,
      ...(current ? { notShownInChat: requestPeople(current).notShown } : {}),
      runId: effect?.runId ?? null,
    };
  });
}

/** A direct human decision on the whole calibration profile is its own native feedback receipt.
 * Individual candidate feedback never enters this transition. Replaying the receipt does not
 * reject a later round or schedule a second replacement. */
export async function rejectRecruitingCalibrationRoundFromFeedback(
  prisma: PrismaClient,
  actor: Actor,
  trusted: NativeCandidateDecisionContext & { effectId: string; effectRequest: unknown },
  raw: unknown,
) {
  const feedback = RecruitingFeedbackInputSchema.parse(raw);
  if (
    feedback.target !== "round" ||
    feedback.operation !== "reject" ||
    !feedback.round ||
    feedback.intent.basis !== "direct" ||
    stableJsonValue(feedback) !== stableJsonValue(trusted.effectRequest)
  )
    throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    const { authorized, run, effect } = await lockNativeFeedbackEffect(
      tx,
      actor,
      trusted,
      feedback,
    );
    if (effect.status === "completed") return replayCalibrationRejection(feedback, effect.result);
    requireLiveRun(run);
    if (effect.status !== "executing") throw new IsolationError();
    const context = await feedbackContextInTransaction(
      tx,
      actor,
      {
        ...feedback,
        runId: run.id,
        sourceMessageId: trusted.sourceMessageId,
      },
      authorized,
    );
    return recordCalibrationRejection(tx, actor, feedback, effect.id, run, context);
  });
}

/** The signed-in recruiter accepts the round from the panel control. */
export async function approveRecruitingCalibrationRound(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; round: number },
) {
  return prisma.$transaction(async (tx) => {
    const thread = await requireThread(tx, actor, input.threadId);
    if (!thread.activeRecruitingRoleId) throw new IsolationError();
    const role = await requireRole(tx, actor, thread.activeRecruitingRoleId, true, thread);
    const { round, approvedAt } = await approveLatestCalibrationRound(
      tx,
      actor,
      role.id,
      input.round,
      { kind: "control" },
    );
    return { round, approvedAt };
  });
}

/** The recruiter accepted the round in their own words; it cites the run's current human message. */
export async function approveRecruitingCalibrationRoundFromMessage(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    runId: string;
    sourceMessageId: string | null;
    intent: RecruitingHumanIntent;
    roleId: string;
    expectedRoleRevision: number;
    round?: number;
  },
) {
  return prisma.$transaction(async (tx) => {
    const { message } = await feedbackContextInTransaction(tx, actor, {
      ...input,
      sourceRefs: [],
    });
    await requireRole(tx, actor, input.roleId, true);
    if (!isNativeHumanMessage(message))
      throw new IsolationError("Calibration requires the recruiter's own decision.");
    // The recruiter may decide before the round is shown ("find 50, no need to review"): their
    // own message is the decision whenever they wrote it (user 12-19 18:14).
    return approveLatestCalibrationRound(tx, actor, input.roleId, input.round ?? null, {
      kind: "message",
      messageId: message.id,
    });
  });
}

/** Validate the actual saved person before reading or recording any profile history. */
async function profileActivityTarget(tx: Tx, actor: Actor, input: ProfileActivityInput) {
  const role = await requireRole(tx, actor, input.roleId);
  let profileCrmSource: RecruitingCrmRoleReference | undefined;
  if (input.candidateKey.startsWith("sourced:")) {
    const candidate = await tx.recruitingCandidate.findUnique({
      where: {
        roleId_candidateKey: {
          roleId: role.id,
          candidateKey: input.candidateKey.slice("sourced:".length),
        },
      },
      select: { candidateKey: true },
    });
    if (
      !candidate &&
      (!input.candidateKey.startsWith("sourced:email:") ||
        !(await readRoleMailContactAliases(tx, actor, role.id, [input.candidateKey])).has(
          input.candidateKey,
        ))
    )
      throw new IsolationError();
  } else {
    const attached = await attachedCrmTarget(tx, actor, role.id, role.sourceThreadId);
    const target =
      attached ??
      (role.crmBindingEffectId
        ? (await crmBindingReceipt(tx, actor, role.id, role.crmBindingEffectId)).target
        : null);
    if (!target) throw new IsolationError();
    {
      const thread = await requireThread(tx, actor, role.sourceThreadId);
      const botId =
        thread.botId ??
        (thread.groupId
          ? (
              await tx.chatGroupMember.findFirst({
                where: { groupId: thread.groupId },
                orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
                select: { botId: true },
              })
            )?.botId
          : null);
      if (!botId) throw new IsolationError();
      const server = await tx.mcpServer.findFirst({
        where: {
          id: target.mcpServerId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          enabled: true,
          revision: target.serverRevision,
        },
      });
      if (!server) throw new IsolationError();
      const assignment = botId
        ? await tx.botMcpServer.findFirst({
            where: {
              botId,
              serverId: target.mcpServerId,
              userId: actor.userId,
              spaceId: actor.spaceId,
            },
          })
        : null;
      const allowedTools = assignment?.allowedTools;
      if (
        !assignment ||
        (!assignment.allowAllTools &&
          (!Array.isArray(allowedTools) ||
            !["get_crm_role", "list_crm_candidates"].every((tool) => allowedTools.includes(tool))))
      )
        throw new IsolationError();
      if (attached)
        profileCrmSource = {
          sourceId: target.mcpServerId,
          serverRevision: target.serverRevision,
          organizationId: target.organizationId,
          crmRoleId: target.crmRoleId,
        };
    }
    const scope = {
      userId: actor.userId,
      spaceId: actor.spaceId,
      mcpServerId: target.mcpServerId,
      organizationId: target.organizationId,
      archivedAt: null,
    };
    const contact = await tx.recruitingCrmRoleContact.findFirst({
      where: {
        archivedAt: null,
        role: { ...scope, crmRoleId: target.crmRoleId },
        contact: { ...scope, crmCandidateId: input.candidateKey.slice(4) },
      },
      select: { contactId: true },
    });
    if (!contact) throw new IsolationError();
  }
  return {
    ...role,
    profileCrmSource,
    profileBindingEffectId: profileCrmSource ? null : role.crmBindingEffectId,
  };
}

function profileEventWhere(
  actor: Actor,
  roleId: string,
  candidateKey: string,
  threadId: string,
  bindingEffectId: string | null,
  crmSource?: RecruitingCrmRoleReference,
) {
  return {
    spaceId: actor.spaceId,
    threadId,
    thread: { userId: actor.userId, spaceId: actor.spaceId },
    type: "recruiting.profile.viewed",
    AND: [
      ...(crmSource ? [{ payload: { path: ["crmSource"], equals: crmSource } }] : []),
      { payload: { path: ["roleId"], equals: roleId } },
      // Views recorded before the key rename keep their stored "autumn:<key>".
      {
        OR: [
          candidateKey,
          ...(candidateKey.startsWith("sourced:")
            ? [`autumn:${candidateKey.slice("sourced:".length)}`]
            : []),
        ].map((key) => ({ payload: { path: ["candidateKey"], equals: key } })),
      },
      { payload: { path: ["actorUserId"], equals: actor.userId } },
      {
        payload: {
          path: ["crmBindingEffectId"],
          equals: candidateKey.startsWith("crm:")
            ? (bindingEffectId ?? Prisma.JsonNull)
            : Prisma.JsonNull,
        },
      },
    ],
  };
}

function profileView(event: { id: string; createdAt: Date; payload: unknown }) {
  const payload = RecruitingProfileViewedPayloadSchema.parse(event.payload);
  return {
    id: event.id,
    at: event.createdAt.toISOString(),
    actorName: payload.actorName,
    roleTitle: payload.roleTitle,
  };
}

/** A bounded read of actual native view events; it never synthesizes historical activity. */
export async function listRecruitingProfileActivity(
  prisma: PrismaClient,
  actor: Actor,
  raw: ProfileActivityInput,
) {
  const input = RecruitingProfileActivityInput.parse(raw);
  return prisma.$transaction(async (tx) => {
    const role = await profileActivityTarget(tx, actor, input);
    const rows = await tx.event.findMany({
      where: profileEventWhere(
        actor,
        role.id,
        input.candidateKey,
        role.sourceThreadId,
        role.profileBindingEffectId,
        role.profileCrmSource,
      ),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
      select: { id: true, createdAt: true, payload: true },
    });
    return { items: rows.slice(0, 50).map(profileView), hasMore: rows.length > 50 };
  });
}

/**
 * One actual open, retried with the same viewId. The existing thread row serializes the
 * duplicate check and append across processes; neither the actor nor time comes from the UI.
 */
export async function recordRecruitingProfileView(
  prisma: PrismaClient,
  actor: Actor,
  raw: ProfileViewInput,
) {
  const input = RecordRecruitingProfileViewInput.parse(raw);
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const role = await profileActivityTarget(tx, actor, input);
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "threads"
        WHERE "id" = ${role.sourceThreadId} AND "spaceId" = ${actor.spaceId}
          AND "userId" = ${actor.userId} FOR NO KEY UPDATE
      `);
      // Recheck role, candidate and source ownership after waiting for the serialization lock.
      const currentRole = await profileActivityTarget(tx, actor, input);
      if (
        currentRole.sourceThreadId !== role.sourceThreadId ||
        currentRole.profileBindingEffectId !== role.profileBindingEffectId ||
        stableJsonValue(currentRole.profileCrmSource ?? null) !==
          stableJsonValue(role.profileCrmSource ?? null)
      )
        throw new IsolationError();
      const thread = await requireThread(tx, actor, role.sourceThreadId);
      const where = profileEventWhere(
        actor,
        role.id,
        input.candidateKey,
        thread.id,
        currentRole.profileBindingEffectId,
        currentRole.profileCrmSource,
      );
      const existing = await tx.event.findFirst({
        where: {
          ...where,
          AND: [...where.AND, { payload: { path: ["viewId"], equals: input.viewId } }],
        },
        select: { id: true, createdAt: true, payload: true },
      });
      if (existing) return profileView(existing);
      const actorName = await ownAccountDisplayName(tx, actor);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: thread.id,
        botId: thread.botId ?? thread.id,
        type: "recruiting.profile.viewed",
        payload: {
          roleId: role.id,
          candidateKey: input.candidateKey,
          roleTitle: currentRole.title,
          crmBindingEffectId: input.candidateKey.startsWith("crm:")
            ? currentRole.profileBindingEffectId
            : null,
          ...(currentRole.profileCrmSource ? { crmSource: currentRole.profileCrmSource } : {}),
          viewId: input.viewId,
          actorUserId: actor.userId,
          actorName: actorName || null,
        },
      });
      return profileView(event);
    }),
  );
}

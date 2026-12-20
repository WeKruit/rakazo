import type { AdapterContext, ArtifactStore, JobPublisher } from "@rakazo/adapter-kit";
import { recruitingCompaniesReadJob } from "@rakazo/adapter-kit";
import { ExaCompletedPeopleRun, ExaRunBinding } from "@rakazo/contracts";
import { boundDirectApprovalDetails, catalogApprovalDetails } from "@rakazo/core";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { IsolationError, isRetryableTransactionConflict } from "@rakazo/db"
import { continueRoleDiscovery, markRecruitingSearchCollected, releaseRecruitingDiscovery } from "@rakazo/domain/search"
import { RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX, RecruitingConflictError } from "@rakazo/domain/roles";
import { PEOPLE_SEARCH_AUTOSAVE_KEY, saveRecruitingPeopleSearch } from "../../recruiting-tools.js";
import { withPublicProfiles } from "../candidates/profile-contents.js";
import { linkedinPersonKey } from "../candidates/profiles.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import { keepProfileText, searchThatFoundNobody } from "./research.js";
import { roleExclusionSource } from "./source-exclusions.js";

type Deps = { prisma: PrismaClient; artifacts: ArtifactStore; jobs?: Pick<JobPublisher, "enqueue"> };
type Owner = {
  id: string;
  userId: string;
  spaceId: string;
  sourceMessageId: string | null;
  botId: string;
  threadId: string;
};
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** A settled provider receipt can release its slot and resume an unfinished human request.
 * A terminal input already delivered to this role also owns recovery if its model turn fails. */
export async function settleRecruitingSearchReceipt(
  tx: Prisma.TransactionClient,
  scope: Pick<Owner, "userId" | "spaceId" | "threadId" | "botId">,
  binding: ExaRunBinding,
  sourceId: string,
  completed: boolean,
) {
  await tx.$queryRaw`SELECT id FROM threads WHERE id=${scope.threadId} AND "spaceId"=${scope.spaceId} AND "userId"=${scope.userId} FOR NO KEY UPDATE`;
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
}

/** The saved page for one native receipt, shared by the connector return and background observation. */
export async function saveReturnedPeopleReceipt(
  deps: Deps,
  run: Owner,
  roleId: string,
  sourceId: string,
  context: AdapterContext,
  binding?: ExaRunBinding,
  excludedCandidateKeys?: ReadonlySet<string>,
) {
  const { prisma } = deps;
  const actor = { spaceId: run.spaceId, userId: run.userId, email: "", isDeploymentOwner: false };
  for (const attempt of ["", ":2"]) {
    const role = await prisma.recruitingRole.findFirst({
      where: { id: roleId, spaceId: run.spaceId, userId: run.userId, archivedAt: null },
      select: { revision: true },
    });
    if (!role) return null;
    const request = { operation: "save_search" as const, expectedRoleRevision: role.revision };
    const key = PEOPLE_SEARCH_AUTOSAVE_KEY + sourceId + attempt;
    const effect = await prisma.externalEffect.upsert({
      where: { idempotencyKey: key },
      update: {},
      create: {
        idempotencyKey: key,
        spaceId: run.spaceId,
        runId: run.id,
        kind: "recruiting_research",
        status: "executing",
        request,
      },
      select: {
        id: true,
        spaceId: true,
        runId: true,
        kind: true,
        status: true,
        result: true,
        request: true,
      },
    });
    if (
      effect.spaceId !== run.spaceId ||
      effect.runId !== run.id ||
      effect.kind !== "recruiting_research"
    )
      throw new IsolationError();
    if (effect.status === "completed") return { output: effect.result, revision: role.revision };
    if (
      effect.status !== "executing" ||
      stableJsonValue(effect.request) !== stableJsonValue(request)
    )
      continue;
    try {
      const output = await saveRecruitingPeopleSearch(
        deps,
        {
          actor,
          runId: run.id,
          sourceMessageId: run.sourceMessageId,
          effectId: effect.id,
          effectRequest: request,
          ...(binding
            ? {
                observedTerminal: {
                  requestId: binding.requestId,
                  creationKey: binding.creationKey,
                  recheck: binding.candidateKeys.length > 0,
                  excludedCandidateKeys,
                },
              }
            : {}),
        },
        request,
        context,
        sourceId,
        async (rows) => {
          await keepProfileText(prisma, { ...actor, runId: run.id }, rows);
          await withPublicProfiles(prisma, { ...actor, runId: run.id }, sourceId, rows);
        },
      );
      if (!output) return null;
      // Companies on the saved people's jobs that no one has read yet are read in the background.
      await deps.jobs?.enqueue(recruitingCompaniesReadJob()).catch(() => undefined);
      return { output, revision: role.revision };
    } catch (error) {
      if (!(error instanceof RecruitingConflictError) && !isRetryableTransactionConflict(error))
        throw error;
    }
  }
  throw new RecruitingConflictError();
}

async function terminalSource(prisma: PrismaClient, id: string) {
  const effect = await prisma.externalEffect.findFirstOrThrow({
    where: { id, status: "completed", recruitingExaSource: true },
    select: {
      id: true,
      spaceId: true,
      result: true,
      run: {
        select: {
          id: true,
          spaceId: true,
          userId: true,
          sourceMessageId: true,
          botId: true,
          threadId: true,
          thread: { select: { activeRecruitingRoleId: true } },
        },
      },
    },
  });
  const envelope = record(record(effect.result)?.providerResult ?? effect.result);
  const binding = ExaRunBinding.parse(envelope?.recruitingSearchBinding);
  const body = ExaCompletedPeopleRun.parse(mcpObject(envelope));
  if (
    effect.spaceId !== effect.run.spaceId ||
    body.id !== binding.runId ||
    effect.run.thread.activeRecruitingRoleId !== binding.roleId
  )
    throw new IsolationError();
  return { effect, binding, envelope };
}

/** The first bound terminal read owns the page even when the agent and the wait job return together. */
export async function observedRecruitingResults(
  deps: Deps,
  id: string,
  expected?: Pick<Owner, "userId" | "spaceId" | "threadId">,
) {
  const { prisma } = deps;
  let terminal = await terminalSource(prisma, id);
  const { binding } = terminal;
  const run = terminal.effect.run;
  if (
    expected &&
    (run.spaceId !== expected.spaceId ||
      run.userId !== expected.userId ||
      run.threadId !== expected.threadId)
  )
    throw new IsolationError();
  const origin = await prisma.externalEffect.findFirstOrThrow({
    where: {
      idempotencyKey: binding.creationKey,
      spaceId: run.spaceId,
      recruitingExaSource: true,
      status: "completed",
      run: { userId: run.userId, threadId: run.threadId },
    },
    select: { id: true, request: true, result: true },
  });
  const original = record(origin.result);
  if (
    stableJsonValue(ExaRunBinding.parse(original?.recruitingSearchBinding)) !==
    stableJsonValue(binding)
  )
    throw new IsolationError();
  if (!original?.recruitingTerminalEffectId) {
    await prisma.$executeRaw`UPDATE external_effects SET result = result || jsonb_build_object('recruitingTerminalEffectId', ${id}::text)
      WHERE id=${origin.id} AND NOT result ? 'recruitingTerminalEffectId'`;
  }
  const winner = record(
    (
      await prisma.externalEffect.findUniqueOrThrow({
        where: { id: origin.id },
        select: { result: true },
      })
    ).result,
  )?.recruitingTerminalEffectId;
  if (typeof winner !== "string") throw new IsolationError();
  if (winner !== id) {
    terminal = await terminalSource(prisma, winner);
    if (
      terminal.effect.run.spaceId !== run.spaceId ||
      terminal.effect.run.userId !== run.userId ||
      terminal.effect.run.threadId !== run.threadId ||
      stableJsonValue(terminal.binding) !== stableJsonValue(binding)
    )
      throw new IsolationError();
  }
  // The original create owns these exclusions even when a later GET or a worker collects it.
  // An explicit recheck targets saved people and sends input.data instead of exclusions.
  const marker = "__rakazoCatalogTool";
  const args =
    boundDirectApprovalDetails(origin.request, marker)?.args ??
    record(catalogApprovalDetails(origin.request, marker)?.args.arguments);
  const exclusions = binding.candidateKeys.length ? undefined : record(args?.input)?.exclusion;
  const historical = binding.sourceExclusionEffectId
    ? await roleExclusionSource(prisma, run, binding.roleId, binding.sourceExclusionEffectId)
    : undefined;
  const excludedCandidateKeys = new Set<string>(historical?.keys);
  if (Array.isArray(exclusions)) {
    for (const entry of exclusions) {
      const key = linkedinPersonKey(record(entry)?.linkedin_url);
      if (key) excludedCandidateKeys.add(key);
    }
  }
  const empty = searchThatFoundNobody(
    terminal.envelope,
    PLATFORM_PEOPLE_SEARCH_ENDPOINT,
    excludedCandidateKeys,
  );
  if (empty) return { state: "empty" as const, empty };
  const owner = terminal.effect.run;
  const context = {
    spaceId: owner.spaceId,
    userId: owner.userId,
    botId: owner.botId,
    runId: owner.id,
    operationId: owner.id,
    traceId: owner.id,
    signal: new AbortController().signal,
  };
  const saved = await saveReturnedPeopleReceipt(
    deps,
    owner,
    binding.roleId,
    winner,
    context,
    binding,
    excludedCandidateKeys,
  );
  return saved ? { state: "saved" as const, ...saved } : { state: "obsolete" as const };
}

export async function collectRecruitingTerminalPeople(deps: Deps, id: string) {
  return (await observedRecruitingResults(deps, id)).state;
}

import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock, ThreadBackgroundTask } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  AUTOMATION_RUN_TRIGGERS,
  screenIsChinese,
  screenLanguage,
} from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import { conversationWork, createThreadMessageInTransaction, expireComputerExecutionLeases, IsolationError, type Prisma, type PrismaClient } from "@rakazo/db"
import { appendEventInTransaction, closeRunAsksInTransaction, type ThreadEvents } from "@rakazo/domain/conversations"
import { endThreadWorkInTransaction, STOPPED_TURN, stopRunsInTransaction, threadStopRunWhere } from "@rakazo/domain/jobs"
import { RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX } from "@rakazo/domain/roles"
import { stopRoleDiscovery } from "@rakazo/domain/search";
import { getLogger } from "@rakazo/logging";
import { stopApprovalVerifications } from "./approval-verification.js";
import { cancelComputerRunWork } from "./computer-idle.js";
import { screenLeaseIdForRun } from "./computer-lifecycle.js";
import { toComputerRef } from "./computer-support.js";
import { observeRecruitingTerminal } from "./recruiting/search/observed-terminal.js";
import { cancelPeopleSearchRuns } from "@rakazo/providers/exa";
import { callPeopleSearchRun, peopleSearchRunEnded } from "@rakazo/providers/exa";

function backgroundRunWhere(scope: {
  spaceId: string;
  userId: string;
  threadId: string;
}): Prisma.RunWhereInput {
  return {
    ...scope,
    status: { in: [...ACTIVE_RUN_STATUSES] },
    OR: [
      { trigger: { in: [...AUTOMATION_RUN_TRIGGERS] } },
      { sourceMessage: { is: { blocks: { array_contains: [{ kind: "handoff" }] } } } },
    ],
  };
}

/** The target is already authorized; every joined record must still share its thread owner. */
export async function listThreadBackgroundTasks(
  prisma: Pick<PrismaClient, "$queryRaw" | "run">,
  target: { threadId: string },
): Promise<ThreadBackgroundTask[]> {
  return (await conversationWork(prisma, target.threadId)).background;
}

export async function cancelThreadBackgroundTask(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  target: { threadId: string },
  task: { kind: "cloud_agent" | "agent_run"; id: string },
) {
  const scope = { spaceId: actor.spaceId, userId: actor.userId, threadId: target.threadId };
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} AND "userId"=${actor.userId} AND "spaceId"=${actor.spaceId} FOR NO KEY UPDATE`;
    if (task.kind === "agent_run") {
      const owned = await tx.externalEffect.findFirst({
        where: {
          id: task.id,
          kind: "work_estimate",
          status: "running",
          idempotencyKey: { startsWith: "work_estimate:agent_run_" },
          spaceId: actor.spaceId,
          run: scope,
        },
        select: { id: true, idempotencyKey: true },
      });
      if (!owned) throw new IsolationError();
      const updated = await tx.externalEffect.updateMany({
        where: {
          id: task.id,
          kind: "work_estimate",
          status: "running",
          idempotencyKey: { startsWith: "work_estimate:agent_run_" },
          spaceId: actor.spaceId,
          run: scope,
        },
        data: { status: "cancelled" },
      });
      if (!updated.count) throw new IsolationError();
      const ref = owned.idempotencyKey.slice("work_estimate:".length);
      await stopRoleDiscovery(tx, scope, ref);
      const wakes = await tx.run.findMany({
        where: {
          ...scope,
          status: { in: [...ACTIVE_RUN_STATUSES] },
          clientNonce: { startsWith: `${RECRUITING_AGENT_RUN_WAIT_NONCE_PREFIX}${ref}:` },
        },
        select: { id: true },
      });
      return { runIds: wakes.map((wake) => wake.id), searchId: ref };
    }
    const owned = await tx.cloudAgent.findFirst({
      where: { id: task.id, ...scope, status: "running" },
      select: { id: true, cancelRequested: true },
    });
    if (!owned) throw new IsolationError();
    // Reuse the cloud-agent outbox: its reconciler asks the provider to cancel and only
    // records cancellation once the provider confirms it.
    if (owned.cancelRequested) return { runIds: [] };
    const updated = await tx.cloudAgent.updateMany({
      where: { id: task.id, ...scope, status: "running" },
      data: { cancelRequested: true, version: { increment: 1 }, nextPollAt: new Date() },
    });
    if (!updated.count) throw new IsolationError();
    return { runIds: [] };
  });
}

/** Both SDK and web select exactly one live task before invoking its normal cancellation path. */
export async function stopBackgroundTask(
  deps: Parameters<typeof stopThreadRuns>[0],
  scope: Pick<Actor, "spaceId" | "userId"> & { threadId: string },
  task: Pick<ThreadBackgroundTask, "kind" | "id">,
) {
  if (task.kind === "run") {
    await stopThreadRuns(deps, scope, scope, task.id, "background");
    return { ...task, cancellationRequested: true };
  }
  const selected = await cancelThreadBackgroundTask(deps.prisma, scope, scope, {
    kind: task.kind,
    id: task.id,
  });
  for (const id of selected.runIds) await stopThreadRuns(deps, scope, scope, id);
  if (selected.searchId) {
    const ref = selected.searchId;
    const receipt = await deps.prisma.externalEffect.findFirst({
      where: {
        spaceId: scope.spaceId,
        run: { spaceId: scope.spaceId, userId: scope.userId, threadId: scope.threadId },
        recruitingExaSource: true,
        status: "completed",
        OR: [
          { result: { path: ["recruitingSearchBinding", "runId"], equals: ref } },
          { result: { path: ["providerResult", "recruitingSearchBinding", "runId"], equals: ref } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { result: true, createdAt: true },
    });
    const value = receipt?.result;
    const body = mcpObject(
      value && typeof value === "object" && "providerResult" in value
        ? value.providerResult
        : value,
    );
    const lastObservation =
      receipt && body?.id === ref && typeof body.status === "string"
        ? { status: body.status, receiptCreatedAt: receipt.createdAt.toISOString() }
        : null;
    return {
      ...task,
      trackingStopped: true,
      provider: {
        currentStatus:
          lastObservation && peopleSearchRunEnded(lastObservation.status)
            ? lastObservation.status
            : "unconfirmed",
        cancellationRequested: false,
        lastObservation,
      },
      refundConfirmed: false,
    };
  }
  return { ...task, cancellationRequested: true };
}

/**
 * The stop line, in the language the recruiter last wrote in, like the rest of the chat: who
 * stopped, then the facts of what the stop ended and what still runs (M8).
 */
export function stoppedNotice(
  name: string | null | undefined,
  chinese = false,
  facts?: {
    searchStopped: boolean;
    savedPeople?: number;
    stillRunning: number;
    provider?: "unconfirmed" | "ended" | "cancelled";
  },
): string {
  const who = name?.trim();
  const line = chinese
    ? who
      ? `${who} 停下了助手`
      : "助手已停止"
    : who
      ? `${who} stopped the assistant`
      : "The assistant was stopped";
  if (!facts) return line;
  const saved = facts.savedPeople === undefined
    ? (chinese ? "已保存的人选都保留着。" : " People already saved have been kept.")
    : (chinese ? `停止时本岗位保留了 ${facts.savedPeople} 位人选。` : ` At the time of the stop, ${facts.savedPeople} saved ${facts.savedPeople === 1 ? "person was" : "people were"} retained for this role.`);
  const search = facts.searchStopped
    ? chinese
      ? "已停止本岗位的后续搜索。" + saved
      : " Further searches for this role were stopped." + saved
    : "";
  const provider =
    facts.provider === "unconfirmed"
      ? chinese
        ? "外部搜索尚未确认结束。"
        : " The external search has not confirmed it ended."
      : facts.provider === "cancelled"
        ? chinese
          ? "外部搜索已确认取消。"
          : " The external search confirmed cancellation."
        : facts.provider === "ended"
          ? chinese
            ? "外部搜索已确认结束。"
            : " The external search confirmed it ended."
          : "";
  const running = chinese
    ? facts.stillRunning
      ? `后台还有 ${facts.stillRunning} 项在进行。`
      : facts.provider === "unconfirmed"
        ? ""
        : "后台没有别的在进行。"
    : facts.stillRunning === 1
      ? " 1 other task is still running in the background."
      : facts.stillRunning
        ? ` ${facts.stillRunning} other tasks are still running in the background.`
        : facts.provider === "unconfirmed"
          ? ""
          : " Nothing else is running.";
  return chinese
    ? `${line}。${search}${provider}${running}`
    : `${line}.${search}${provider}${running}`;
}

export async function stopThreadRuns(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    events: ThreadEvents;
  },
  actor: Pick<Actor, "spaceId" | "userId">,
  target: { threadId: string },
  runId?: string,
  scope: "turn" | "all" | "background" = "turn",
  announce = false,
  uiLocale?: string,
) {
  const stopped = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} AND "userId"=${actor.userId} AND "spaceId"=${actor.spaceId} FOR NO KEY UPDATE`;
    // A session's run is stopped by its owner; only a run no session owns ends here. With
    // nothing running, Stop changes nothing.
    const owned = { spaceId: actor.spaceId, userId: actor.userId, threadId: target.threadId };
    const stoppedApprovals = await stopApprovalVerifications(tx, owned, runId);
    if (scope === "background" && !runId) throw new IsolationError();
    const where =
      scope === "background"
        ? { ...backgroundRunWhere(owned), id: runId }
        : { ...threadStopRunWhere(target.threadId, runId, scope), ...owned };
    const stops = await stopRunsInTransaction(tx, where, {
      spaceId: actor.spaceId,
      stoppedByUserId: actor.userId,
      error: runId === undefined && scope === "turn" ? STOPPED_TURN : null,
    });
    if (scope === "background") {
      const [run] = stops.live;
      if (!run)
        throw new IsolationError(
          "This background task is no longer available in this conversation.",
        );
      await closeRunAsksInTransaction(tx, {
        ...owned,
        botId: run.botId,
        runId: run.id,
        cancelIntendedApprovals: true,
      });
    }
    const searches = [...stops.searches];
    const discovery =
      announce && !runId && scope === "turn" ? await stopRoleDiscovery(tx, owned) : null;
    if (discovery?.searches.length) {
      searches.push(...discovery.searches);
      await tx.externalEffect.updateMany({
        where: {
          spaceId: actor.spaceId,
          kind: "work_estimate",
          status: "running",
          idempotencyKey: { in: discovery.searches.map((id) => `work_estimate:${id}`) },
          run: { is: owned },
        },
        data: { status: "cancelled" },
      });
    }
    const { cancelled } = stops;
    let { eventSeq } = stops;
    const ids = cancelled.map((run) => run.id);
    if (runId === undefined && scope === "all")
      searches.push(
        ...(
          await endThreadWorkInTransaction(tx, {
            spaceId: actor.spaceId,
            userId: actor.userId,
            threadId: target.threadId,
          })
        ).searches,
      );
    // Snapshot teardown coordinates before commit. Once cancellation becomes
    // visible, a worker can release its lease / execution columns immediately; a
    // later lookup would then miss the sandbox work this request must stop.
    // Team ownership lives on ComputerExecutionLease; Computer.executionRunId is
    // only a legacy secondary path and is not written by current acquisition.
    const leases = ids.length
      ? await tx.computerExecutionLease.findMany({
          where: { runId: { in: ids } },
          select: { computerId: true, botId: true, runId: true, fence: true },
        })
      : [];
    const leaseComputerIds = [...new Set(leases.map((lease) => lease.computerId))];
    const computers = ids.length
      ? await tx.computer.findMany({
          where:
            leaseComputerIds.length > 0
              ? {
                  OR: [{ id: { in: leaseComputerIds } }, { executionRunId: { in: ids } }],
                }
              : { executionRunId: { in: ids } },
          select: {
            id: true,
            homeKey: true,
            kind: true,
            providerRef: true,
            executionBotId: true,
            executionRunId: true,
          },
        })
      : [];
    const stoppedBotId =
      cancelled[0]?.botId ??
      stops.owned[0]?.botId ??
      stoppedApprovals?.[0]?.botId ??
      (announce && discovery?.stopped
        ? (
            await tx.run.findFirst({
              where: owned,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              select: { botId: true },
            })
          )?.botId
        : undefined);
    let stopNotice: {
      botId: string;
      messageId: string;
      name?: string | null;
      chinese: boolean;
      stillRunning: number;
      savedPeople?: number;
    } | null = null;
    if (announce && stoppedBotId) {
      // Everyone in the conversation sees who stopped the work, as a line in the transcript.
      const user = await tx.user.findUnique({
        where: { id: actor.userId },
        select: { name: true },
      });
      const latest = uiLocale
        ? null
        : await tx.message.findFirst({
            where: { threadId: target.threadId, role: "user" },
            orderBy: { seq: "desc" },
            select: { blocks: true },
          });
      // What still runs once this stop lands: the runs it just stopped are ending.
      const stoppedRuns = new Set(stops.live.map((run) => run.id));
      const work = await conversationWork(tx, target.threadId);
      const stillRunning = work.running.filter(
        (item) => !(item.kind === "run" && stoppedRuns.has(item.id)),
      ).length;
      const chinese = uiLocale
        ? screenLanguage(uiLocale) === "zh"
        : screenIsChinese(
            latest && Array.isArray(latest.blocks)
              ? [{ role: "user", blocks: latest.blocks as MessageBlock[] }]
              : [],
          );
      const blocks: MessageBlock[] = [
        {
          kind: "meta",
          resume: true,
          ...(discovery?.savedPeople === undefined ? {} : { savedPeopleAtStop: discovery.savedPeople }),
          text: stoppedNotice(user?.name, chinese, {
            savedPeople: discovery?.savedPeople,
            searchStopped: Boolean(discovery?.stopped || searches.length),
            stillRunning,
            provider: searches.length || discovery?.awaitingReceipt ? "unconfirmed" : undefined,
          }),
        },
      ];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "system",
        botId: stoppedBotId,
        blocks,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: stoppedBotId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "system", blocks },
      });
      eventSeq = event.seq;
      if (searches.length && !discovery?.awaitingReceipt)
        stopNotice = {
          botId: stoppedBotId,
          messageId: message.id,
          name: user?.name,
          savedPeople: discovery?.savedPeople,
          chinese,
          stillRunning,
        };
    }
    return {
      stopNotice,
      bindings: discovery?.bindings ?? [],
      runIds: ids,
      computers,
      leases,
      eventSeq,
      sessionIds: stops.sessionIds,
      searches,
    };
  });
  const { runIds, computers, leases, eventSeq, sessionIds, searches } = stopped;
  if (eventSeq !== null) {
    // The events are durable; subscribers refetch from their persisted cursor.
    await deps.events.notify(target.threadId, eventSeq).catch((error) => {
      getLogger().error("thread stop realtime notification", error);
    });
  }
  await deps.events.wakeSessions(sessionIds);
  // Ask the provider to end each active search after the local stop commits.
  const outcome = await cancelPeopleSearchRuns(searches);
  for (const binding of stopped.bindings) {
    if (
      !outcome.ended.some((end) => end.id === binding.providerRunId && end.status === "cancelled")
    )
      continue;
    // Read the native terminal object, including incurred cost, through the original route.
    // A failed verification keeps the reservation for the worker to reconcile after resume.
    try {
      const receipt = await callPeopleSearchRun({ runId: binding.providerRunId });
      await observeRecruitingTerminal(
        deps.prisma,
        { kind: "stop" },
        { ...actor, ...target, botId: binding.botId },
        binding.creationKey,
        binding.providerRunId,
        receipt,
      );
    } catch (error) {
      getLogger().warn("people_search.stop_receipt", {
        id: binding.providerRunId,
        error: String(error),
      });
    }
  }
  const notice = stopped.stopNotice;
  if (notice && outcome.ended.length && !outcome.failed.length) {
    const provider = outcome.ended.every(({ status }) => status === "cancelled")
      ? "cancelled"
      : "ended";
    const blocks: MessageBlock[] = [
      {
        kind: "meta",
        resume: true,
        ...(notice.savedPeople === undefined ? {} : { savedPeopleAtStop: notice.savedPeople }),
        text: stoppedNotice(notice.name, notice.chinese, {
          savedPeople: notice.savedPeople,
          searchStopped: true,
          stillRunning: notice.stillRunning,
          provider,
        }),
      },
    ];
    const event = await deps.prisma.$transaction(async (tx) => {
      await tx.message.update({ where: { id: notice.messageId }, data: { blocks } });
      return appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: notice.botId,
        type: "thread.message.updated",
        payload: { messageId: notice.messageId, role: "system", blocks },
      });
    });
    await deps.events.notify(target.threadId, event.seq).catch((error) => {
      getLogger().error("thread stop realtime notification", error);
    });
  }
  // Keep the DB lease until after teardown so a replacement run cannot claim the
  // screen while we still need the cancelled run's screenLeaseId to release it.
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const teardownTargets: Array<{
    computer: (typeof computers)[number];
    botId: string;
    runId: string;
    lease: (typeof leases)[number] | null;
  }> = [];
  const seenTargets = new Set<string>();
  for (const lease of leases) {
    const computer = computerById.get(lease.computerId);
    if (!computer) continue;
    const key = `${computer.id}:${lease.runId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: lease.botId,
      runId: lease.runId,
      lease,
    });
  }
  const cancelledRunIds = new Set(runIds);
  for (const computer of computers) {
    if (!computer.executionBotId || !computer.executionRunId) continue;
    // Computers may enter the snapshot via a cancelled lease while
    // Computer.executionRunId still points at an unrelated live run. Only treat
    // the legacy columns as a teardown target when they belong to a run we
    // cancelled in this transaction.
    if (!cancelledRunIds.has(computer.executionRunId)) continue;
    const key = `${computer.id}:${computer.executionRunId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: computer.executionBotId,
      runId: computer.executionRunId,
      lease: null,
    });
  }
  await Promise.all(
    teardownTargets.map(async ({ computer, botId, runId, lease }) => {
      if (!computer.providerRef) return;
      const context = {
        operationId: "stop",
        traceId: "stop",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        runId,
        screenLeaseId: screenLeaseIdForRun(lease, runId),
        cancelRunWork: true,
        signal: new AbortController().signal,
      };
      const ref = toComputerRef(computer);
      await cancelComputerRunWork(deps.sandbox, ref, computer.id, runId, context);
      await deps.sandbox.releaseScreen?.(ref, context).catch(() => undefined);
    }),
  );
  await expireComputerExecutionLeases(deps.prisma, { runId: { in: runIds } });
  await deps.prisma.computer.updateMany({
    where: { executionRunId: { in: runIds } },
    data: {
      executionRunId: null,
      executionBotId: null,
      executionLeaseExpiresAt: null,
    },
  });
}

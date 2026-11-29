import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import {
  evaluateRoutineCondition,
  nextRoutineWakeAt,
  scheduleConditionVariables,
} from "@rakazo/core";
import type { PrismaClient, Routine, ThreadEvents } from "@rakazo/db";
import { accountSpend, createThreadMessage, remainingUsageCredits } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * A routine opts into a native precondition with one line in its prompt, for example
 * `precondition: new_activity`. The line costs nothing to the model and needs no new column.
 * `new_activity`: a person wrote in the routine's thread, an inbound external message arrived
 * for the bot, or a recruiting role changed since the routine last actually ran.
 * `bot_memory`: the bot has saved memory that changed since the last run, or was last reviewed a
 * week or more ago. `memory`: the same, counting the user's shared memory too.
 */
export type RoutinePrecondition = "new_activity" | "memory" | "bot_memory";

const DIRECTIVE = /^[ \t]*precondition:[ \t]*(new_activity|memory|bot_memory)[ \t]*$/im;
const MEMORY_REVIEW_MS = 7 * 24 * 60 * 60 * 1000;

export function parseRoutinePrecondition(prompt: string): RoutinePrecondition | undefined {
  return DIRECTIVE.exec(prompt)?.[1]?.toLowerCase() as RoutinePrecondition | undefined;
}

type RoutineScope = Pick<
  Routine,
  "spaceId" | "userId" | "botId" | "threadId" | "lastRunAt" | "createdAt"
>;

/** Cheap existence checks over existing tables; never a shell probe or a model call. */
export async function routinePreconditionMet(
  prisma: PrismaClient,
  routine: RoutineScope,
  precondition: RoutinePrecondition,
  threadId: string | undefined,
): Promise<boolean> {
  const since = routine.lastRunAt;
  const { spaceId, userId, botId } = routine;
  if (precondition !== "new_activity") {
    const latest = await prisma.memoryDocument.findFirst({
      where: {
        spaceId,
        userId,
        content: { not: "" },
        OR: [{ scope: "bot", botId }, ...(precondition === "memory" ? [{ scope: "user" }] : [])],
      },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true },
    });
    if (!latest) return false;
    // A routine that never ran compares with its creation: a new bot's first night has nothing
    // to tidy unless memory changed since it was set up.
    const base = since ?? routine.createdAt;
    return latest.updatedAt > base || Date.now() - base.getTime() >= MEMORY_REVIEW_MS;
  }
  if (!since) return true;
  const [messages, inbound, recruiting] = await Promise.all([
    threadId
      ? prisma.message.count({ where: { threadId, role: "user", createdAt: { gt: since } } })
      : 0,
    prisma.externalMessage.count({
      where: {
        senderIsBot: false,
        createdAt: { gt: since },
        externalConversation: { spaceId, userId, botId },
      },
    }),
    prisma.recruitingRoleRevision.count({
      where: { createdAt: { gt: since }, role: { spaceId, userId } },
    }),
  ]);
  return messages + inbound + recruiting > 0;
}

/**
 * Before `routine.wakeup` opens a run: when the account is out of credits, or the routine names a
 * precondition and nothing changed,
 * claim this due occurrence, advance the schedule without touching `lastRunAt`, record the skipped
 * trigger on the thread, and report true so the caller does not wake the model. Anything the
 * executor's own wake would reject (inactive, stale, future) is left to it.
 */
export async function skipRoutineWithoutNewActivity(
  deps: { prisma: PrismaClient; jobs: JobPublisher; events: Pick<ThreadEvents, "append"> },
  payload: { routineId: string; scheduledFor: string },
): Promise<boolean> {
  const scheduledAt = new Date(payload.scheduledFor);
  if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() > Date.now() + 1_000)
    return false;
  const routine = await deps.prisma.routine.findUnique({ where: { id: payload.routineId } });
  if (!routine?.active || routine.nextRunAt?.getTime() !== scheduledAt.getTime()) return false;
  const precondition = parseRoutinePrecondition(routine.prompt);
  // An account out of credits, or at its monthly spend cap, starts no scheduled work; the
  // schedule keeps advancing.
  const outOfCredits = (await remainingUsageCredits(deps.prisma, routine.userId)) === 0;
  const capReached =
    !outOfCredits && (await accountSpend(deps.prisma, routine.userId))?.reached === true;
  const outOfSpend = outOfCredits || capReached;
  if (!outOfSpend && !precondition && !routine.condition && !routine.recordTrigger) return false;
  const bot = await deps.prisma.bot.findUnique({
    where: { id: routine.botId },
    select: { archivedAt: true, thread: { select: { id: true } } },
  });
  if (!bot || bot.archivedAt) return false;
  const threadId = routine.threadId ?? bot.thread?.id;
  // An invalid saved condition wakes the model so the routine's failure is visible, not silent.
  const conditionHolds = routine.condition
    ? evaluateRoutineCondition(
        routine.condition,
        scheduleConditionVariables(scheduledAt, routine.timezone),
      )
    : { ok: true as const, value: true };
  // A record check with no change is routine polling, not a skipped occurrence worth noting.
  const recordUnchanged = routine.recordTrigger
    ? !(await routineRecordChanged(deps.prisma, routine))
    : false;
  const reason = outOfCredits
    ? "credits_exhausted"
    : capReached
      ? "spend_cap_reached"
      : recordUnchanged
        ? "no_record_change"
        : !conditionHolds.ok || conditionHolds.value
          ? null
          : "condition_false";
  if (
    !reason &&
    (!precondition || (await routinePreconditionMet(deps.prisma, routine, precondition, threadId)))
  )
    return false;
  const nextRunAt = nextRoutineWakeAt(
    routine,
    new Date(Math.max(Date.now(), scheduledAt.getTime())),
  );
  const keepsActive = Boolean(nextRunAt) || routine.crons.length === 0;
  const claimed = await deps.prisma.routine.updateMany({
    where: { id: routine.id, active: true, nextRunAt: scheduledAt },
    data: { nextRunAt, ...(keepsActive ? {} : { active: false }) },
  });
  // A lost claim means another worker took this occurrence; it decides, not us.
  if (claimed.count !== 1) return true;
  if (threadId && (outOfSpend || !recordUnchanged)) {
    try {
      await deps.events.append({
        spaceId: routine.spaceId,
        threadId,
        botId: routine.botId,
        type: "routine.fired",
        payload: {
          routineId: routine.id,
          scheduledFor: payload.scheduledFor,
          skipped: true,
          reason: reason ?? "no_new_activity",
          ...(precondition ? { precondition } : {}),
        },
      });
    } catch (error) {
      getLogger().warn("routine skip event not recorded", { error: String(error) });
    }
  }
  if (nextRunAt) await deps.jobs.enqueue(routineWakeupJob(routine.id, nextRunAt));
  else await deps.jobs.cancel(routineJobKey(routine.id)).catch(() => undefined);
  return true;
}

/**
 * Whether the record a routine watches changed since it last ran (or since it was created): a
 * role edit for "recruiting_role", newly saved people for "recruiting_candidate".
 */
export async function routineRecordChanged(
  prisma: PrismaClient,
  routine: Pick<Routine, "spaceId" | "userId" | "recordTrigger" | "lastRunAt" | "createdAt">,
): Promise<boolean> {
  const since = routine.lastRunAt ?? routine.createdAt;
  const role = { spaceId: routine.spaceId, userId: routine.userId };
  if (routine.recordTrigger === "recruiting_role")
    return (
      (await prisma.recruitingRoleRevision.count({
        where: { createdAt: { gt: since }, role },
        take: 1,
      })) > 0
    );
  if (routine.recordTrigger === "recruiting_candidate")
    return (
      (await prisma.recruitingCandidatePage.count({
        where: { observedAt: { gt: since }, role, rowCount: { gt: 0 } },
        take: 1,
      })) > 0
    );
  return false;
}

export const ROUTINE_FAILURE_PAUSE_THRESHOLD = 5;

/**
 * After a routine run fails: when its last five runs all failed, pause the routine and say so
 * once in the thread the run used. The streak is read from the routine's own runs, so a success
 * resets it without any counter column. Returns true when this call paused the routine.
 */
export async function pauseRoutineAfterRepeatedFailures(
  deps: { prisma: PrismaClient; jobs: JobPublisher; events: Pick<ThreadEvents, "notify"> },
  runId: string,
): Promise<boolean> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { routineId: true, status: true, threadId: true },
  });
  if (!run?.routineId || run.status !== "failed") return false;
  const recent = await deps.prisma.run.findMany({
    where: { routineId: run.routineId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: ROUTINE_FAILURE_PAUSE_THRESHOLD,
    select: { status: true },
  });
  if (
    recent.length < ROUTINE_FAILURE_PAUSE_THRESHOLD ||
    recent.some((entry) => entry.status !== "failed")
  )
    return false;
  const routine = await deps.prisma.routine.findUnique({
    where: { id: run.routineId },
    select: { name: true },
  });
  const paused = await deps.prisma.routine.updateMany({
    where: { id: run.routineId, active: true },
    data: { active: false, nextRunAt: null },
  });
  // Only the call that flipped it posts the notice, so a replayed job never repeats it.
  if (paused.count !== 1) return false;
  await deps.jobs.cancel(routineJobKey(run.routineId)).catch(() => undefined);
  const note = await createThreadMessage(deps.prisma, {
    threadId: run.threadId,
    role: "system",
    blocks: [
      {
        kind: "meta",
        text: `Routine "${routine?.name ?? run.routineId}" was paused after ${ROUTINE_FAILURE_PAUSE_THRESHOLD} consecutive failed runs. Fix the cause, then resume it.`,
      },
    ],
  });
  await deps.events.notify(run.threadId, note.seq).catch(() => undefined);
  return true;
}

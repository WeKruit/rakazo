import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import type { Actor, CreateRoutineInput, UpdateRoutineInput } from "@rakazo/contracts";
import {
  hasMixedOneShotSchedule,
  isOneShotRoutineCrons,
  nextCronDateAcrossStrict,
  nextRoutineWakeAt,
  routineConditionError,
  routineIntervalError,
} from "@rakazo/core";
import type { PrismaClient, Routine } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { IsolationError } from "@rakazo/db"
import { lockOwnedGroup } from "@rakazo/domain/conversations";
import type { z } from "zod";
import { submitRoutineInput } from "@rakazo/agent/input/routine-input";

// Routine writes. The routine editor (`routines.*`) and the agent's schedule tools
// (schedule-tools.ts) both create, update, remove and run routines now through these, so a reminder set in
// chat and one set on the page pass the same checks and write the same row and job.
// Update checks every setting against the routine's current row and writes only if it is unchanged.

export interface RoutineDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
}

export class RoutineUpdateError extends Error {
  constructor(
    readonly code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT" | "SERVICE_UNAVAILABLE",
    options?: { message: string },
  ) {
    super(options?.message);
  }
}

type ModelCheck = (model: {
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
}) => Promise<void>;

/**
 * Create a routine for one of the actor's bots, optionally in one of its conversations. A one-shot
 * (`@once`) that starts active needs `runAt`, a future time; recurring crons get their next date.
 */
export async function createRoutine(
  deps: RoutineDeps,
  actor: Actor,
  input: z.output<typeof CreateRoutineInput> & { runAt?: Date },
  options: { assertModel?: ModelCheck } = {},
): Promise<Routine> {
  if (hasMixedOneShotSchedule(input.crons))
    throw new RoutineUpdateError("BAD_REQUEST", {
      message: "A one-time schedule can't be combined with other schedules.",
    });
  const oneShot = isOneShotRoutineCrons(input.crons);
  if (input.runAt !== undefined && !oneShot)
    throw new RoutineUpdateError("BAD_REQUEST", {
      message: "A run time is only for one-shots that have not run yet.",
    });
  if (oneShot && input.active) {
    if (!input.runAt)
      throw new RoutineUpdateError("BAD_REQUEST", { message: "Add a run time for this one-shot." });
    if (!Number.isFinite(input.runAt.getTime()) || input.runAt.getTime() <= Date.now())
      throw new RoutineUpdateError("BAD_REQUEST", { message: "Run time must be in the future." });
  }
  const intervalError = routineIntervalError(input.crons, input.timezone);
  if (intervalError) throw new RoutineUpdateError("BAD_REQUEST", { message: intervalError });
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    include: { thread: true },
  });
  if (!bot) throw new RoutineUpdateError("NOT_FOUND");
  if (input.threadId) {
    // The bot's own chat, or a live conversation the bot is a member of.
    const target = await deps.prisma.thread.findFirst({
      where: {
        id: input.threadId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        OR: [
          { botId: bot.id },
          {
            group: {
              userId: actor.userId,
              archivedAt: null,
              members: { some: { botId: bot.id } },
            },
          },
        ],
      },
      select: { id: true },
    });
    if (!target) throw new RoutineUpdateError("NOT_FOUND");
  }
  if (input.modelProvider && input.modelId) {
    if (!options.assertModel)
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "Model edits require model validation.",
      });
    await options.assertModel({
      modelProvider: input.modelProvider,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
    });
  }
  const optionError = routineOptionError(input);
  if (optionError) throw new RoutineUpdateError("BAD_REQUEST", { message: optionError });
  // Validate every recurring cron even when inactive; webhook-only has no next date.
  let nextRunAt: Date | null =
    input.active && input.recordTrigger
      ? nextRoutineWakeAt({ ...input, recordTrigger: input.recordTrigger }, new Date())
      : null;
  if (oneShot) nextRunAt = input.active ? (input.runAt ?? null) : null;
  else if (input.crons.length > 0) {
    const computed = nextRoutineDate(input.crons, input.timezone);
    nextRunAt = input.active ? computed : null;
  }
  const row = await deps.prisma.routine.create({
    data: {
      spaceId: actor.spaceId,
      botId: bot.id,
      userId: actor.userId,
      threadId: input.threadId ?? null,
      name: input.name,
      prompt: input.prompt,
      crons: input.crons,
      timezone: input.timezone,
      notify: input.notify,
      active: input.active,
      webhookEnabled: input.webhookEnabled,
      githubEnabled: input.githubEnabled,
      messageProvider: input.messageProvider,
      modelProvider: input.modelProvider,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      sessionMode: input.sessionMode,
      condition: input.condition || null,
      probeCommand: input.probeCommand || null,
      recordTrigger: input.recordTrigger ?? null,
      shared: input.shared ?? false,
      nextRunAt,
    },
  });
  if (input.active && nextRunAt) {
    try {
      await deps.jobs.enqueue(routineWakeupJob(row.id, nextRunAt));
    } catch {
      // Never leave an active row without its job; if even that fails, the error propagates.
      await deps.prisma.routine.delete({ where: { id: row.id } }).catch(() =>
        deps.prisma.routine.update({
          where: { id: row.id },
          data: { active: false, nextRunAt: null },
        }),
      );
      throw new RoutineUpdateError("SERVICE_UNAVAILABLE", {
        message: "Could not schedule the reminder. Try again.",
      });
    }
  }
  const signalThreadId = row.threadId ?? bot.thread?.id;
  if (signalThreadId) {
    try {
      await deps.events.append({
        spaceId: actor.spaceId,
        threadId: signalThreadId,
        botId: bot.id,
        type: "routine.created",
        payload: { name: row.name },
      });
    } catch {
      // The routine is live even if the thread signal fails.
    }
  }
  return row;
}

/** Remove one of the actor's routines and its queued wake. */
export async function removeRoutine(deps: RoutineDeps, actor: Actor, routineId: string) {
  const existing = await deps.prisma.routine.findFirst({
    where: { id: routineId, spaceId: actor.spaceId, userId: actor.userId },
  });
  if (!existing) throw new RoutineUpdateError("NOT_FOUND");
  await deps.prisma.routine.delete({ where: { id: existing.id } });
  await deps.jobs.cancel(routineJobKey(existing.id));
  return existing;
}

async function readScopedRoutine(client: PrismaClient, actor: Actor, routineId: string) {
  // Archived bots keep their routines paused, so resolve an active parent before any write.
  const existing = await client.routine.findFirst({
    where: {
      id: routineId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      bot: { archivedAt: null },
    },
  });
  if (!existing) throw new RoutineUpdateError("NOT_FOUND");
  return existing;
}

export async function updateRoutine(
  deps: RoutineDeps,
  actor: Actor,
  input: UpdateRoutineInput,
  options: {
    assertModel?: (model: {
      modelProvider: string | null;
      modelId: string | null;
      thinkingLevel: string | null;
    }) => Promise<void>;
  } = {},
) {
  const executeUpdate = async (client: PrismaClient) => {
    const existing = await readScopedRoutine(client, actor, input.routineId);
    const bot = await client.bot.findFirst({
      where: { id: existing.botId, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
      include: { thread: true },
    });
    if (!bot) throw new RoutineUpdateError("NOT_FOUND");
    const active = input.active ?? existing.active;
    const crons = input.crons ?? existing.crons;
    const timezone = input.timezone ?? existing.timezone;
    const webhookEnabled = input.webhookEnabled ?? existing.webhookEnabled;
    const githubEnabled = input.githubEnabled ?? existing.githubEnabled;
    const messageProvider =
      input.messageProvider === undefined ? existing.messageProvider : input.messageProvider;
    const modelProvider =
      input.modelProvider === undefined ? existing.modelProvider : input.modelProvider;
    const modelId = input.modelId === undefined ? existing.modelId : input.modelId;
    const hasModel = Boolean(modelProvider && modelId);
    const modelChanged = modelProvider !== existing.modelProvider || modelId !== existing.modelId;
    const touchesModel =
      input.modelProvider !== undefined ||
      input.modelId !== undefined ||
      input.thinkingLevel !== undefined;
    if (Boolean(modelProvider) !== Boolean(modelId)) {
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "Model provider and model id must both be set or both cleared",
      });
    }
    if (input.thinkingLevel && !hasModel) {
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "Pick a model for this routine first",
      });
    }
    // A thinking level belongs to a model, so changing the model resets it.
    const thinkingLevel = !hasModel
      ? null
      : input.thinkingLevel === undefined
        ? modelChanged
          ? null
          : existing.thinkingLevel
        : input.thinkingLevel;
    if (modelChanged || input.thinkingLevel) {
      if (!options.assertModel)
        throw new RoutineUpdateError("BAD_REQUEST", {
          message: "Model edits require model validation.",
        });
      await options.assertModel({ modelProvider, modelId, thinkingLevel });
    }
    const recordTrigger =
      input.recordTrigger === undefined ? existing.recordTrigger : input.recordTrigger;
    if (
      crons.length === 0 &&
      !webhookEnabled &&
      !githubEnabled &&
      !messageProvider &&
      !recordTrigger
    ) {
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "Add a schedule, webhook, GitHub, message or record trigger",
      });
    }
    const optionError = routineOptionError({ ...input, crons, recordTrigger });
    if (optionError) throw new RoutineUpdateError("BAD_REQUEST", { message: optionError });
    if (input.shared !== undefined && existing.sharedFromId)
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "A copy of a shared routine can't be shared again.",
      });
    const intervalError =
      input.crons !== undefined
        ? routineIntervalError(crons, input.timezone ?? existing.timezone)
        : null;
    if (intervalError) throw new RoutineUpdateError("BAD_REQUEST", { message: intervalError });
    if (hasMixedOneShotSchedule(crons)) {
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "A one-time schedule can't be combined with other schedules.",
      });
    }
    if (active && isOneShotRoutineCrons(crons)) {
      if (!isOneShotRoutineCrons(existing.crons)) {
        throw new RoutineUpdateError("BAD_REQUEST", {
          message: "One-shot schedules must be created from chat.",
        });
      }
      if (existing.lastRunAt) {
        throw new RoutineUpdateError("BAD_REQUEST", {
          message: "This one-shot already ran.",
        });
      }
    }
    const activeChanged = active !== existing.active;
    const cronsChanged =
      input.crons !== undefined && JSON.stringify(input.crons) !== JSON.stringify(existing.crons);
    const timezoneChanged = input.timezone !== undefined && input.timezone !== existing.timezone;
    const scheduleChanged = (!existing.active && active) || cronsChanged || timezoneChanged;
    const recalculatedNextRunAt =
      crons.length > 0 &&
      !isOneShotRoutineCrons(crons) &&
      (scheduleChanged || (active && !existing.nextRunAt))
        ? nextRoutineDate(crons, timezone)
        : null;
    let armedOneShotAt: Date | null = null;
    if (active && isOneShotRoutineCrons(crons) && !existing.nextRunAt && !existing.lastRunAt) {
      if (!input.runAt) {
        throw new RoutineUpdateError("BAD_REQUEST", {
          message: "Add a run time for this one-shot.",
        });
      }
      const parsed = new Date(input.runAt);
      if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        throw new RoutineUpdateError("BAD_REQUEST", {
          message: "Run time must be in the future.",
        });
      }
      armedOneShotAt = parsed;
    } else if (input.runAt !== undefined) {
      throw new RoutineUpdateError("BAD_REQUEST", {
        message: "A run time is only for one-shots that have not run yet.",
      });
    }
    const recordTriggerChanged = recordTrigger !== existing.recordTrigger;
    const nextRunAt = !active
      ? null
      : recordTrigger
        ? recordTriggerChanged || !existing.nextRunAt
          ? nextRoutineWakeAt({ crons, timezone, recordTrigger }, new Date())
          : existing.nextRunAt
        : crons.length === 0
          ? null
          : isOneShotRoutineCrons(crons)
            ? (armedOneShotAt ?? existing.nextRunAt)
            : (recalculatedNextRunAt ?? existing.nextRunAt);
    const changesSchedule =
      activeChanged || scheduleChanged || armedOneShotAt !== null || recordTriggerChanged;
    // Re-check the parent in the write itself so an archive that lands after the read wins.
    // Model patches must also match the snapshot used to resolve omitted model fields.
    const row = await client.routine
      .update({
        where: {
          id: existing.id,
          bot: { archivedAt: null },
          ...(changesSchedule
            ? {
                active: existing.active,
                crons: { equals: existing.crons },
                timezone: existing.timezone,
                nextRunAt: existing.nextRunAt,
                lastRunAt: existing.lastRunAt,
              }
            : {}),
          ...(touchesModel
            ? {
                modelProvider: existing.modelProvider,
                modelId: existing.modelId,
                thinkingLevel: existing.thinkingLevel,
              }
            : {}),
        },
        data: {
          name: input.name,
          prompt: input.prompt,
          ...(cronsChanged ? { crons } : {}),
          ...(timezoneChanged ? { timezone } : {}),
          ...(activeChanged ? { active } : {}),
          notify: input.notify,
          webhookEnabled: input.webhookEnabled,
          githubEnabled: input.githubEnabled,
          messageProvider: input.messageProvider,
          sessionMode: input.sessionMode,
          condition: input.condition === undefined ? undefined : input.condition || null,
          probeCommand: input.probeCommand === undefined ? undefined : input.probeCommand || null,
          recordTrigger: input.recordTrigger,
          shared: input.shared,
          ...(touchesModel ? { modelProvider, modelId, thinkingLevel } : {}),
          ...(changesSchedule ? { nextRunAt } : {}),
        },
      })
      .catch(async (error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "P2025") {
          if (
            (touchesModel || changesSchedule) &&
            (await client.routine.findFirst({
              where: {
                id: existing.id,
                spaceId: actor.spaceId,
                userId: actor.userId,
                bot: { archivedAt: null },
              },
              select: { id: true },
            }))
          ) {
            throw new RoutineUpdateError("CONFLICT", { message: "Routine changed; retry." });
          }
          throw new RoutineUpdateError("NOT_FOUND");
        }
        throw error;
      });

    return { row, existing, bot, scheduleChanged };
  };
  const { row, existing, bot, scheduleChanged } = await executeUpdate(deps.prisma);
  const signalThreadId = row.threadId ?? bot.thread?.id;
  if (signalThreadId) {
    await deps.events.append({
      spaceId: actor.spaceId,
      threadId: signalThreadId,
      botId: bot.id,
      type: "routine.updated",
      payload: { routineId: row.id, active: row.active },
    });
  }
  const scheduleNeedsSync =
    existing.active !== row.active || scheduleChanged || (!existing.nextRunAt && !!row.nextRunAt);
  if (scheduleNeedsSync) {
    if (row.active && row.nextRunAt) {
      await deps.jobs.enqueue(routineWakeupJob(row.id, row.nextRunAt));
    } else {
      await deps.jobs.cancel(routineJobKey(row.id));
    }
  }

  if (row.shared) await syncSharedRoutineCopies(deps, row);
  return row;
}

/** Checks for the optional routine settings shared by create and update. */
export function routineOptionError(input: {
  condition?: string | null;
  crons?: string[];
  recordTrigger?: string | null;
}): string | undefined {
  if (input.recordTrigger && input.crons?.length)
    return "A record trigger can't be combined with a schedule.";
  if (input.condition) {
    const error = routineConditionError(input.condition);
    if (error) return `Condition: ${error}`;
  }
  return undefined;
}

/**
 * A shared routine's copies follow its instructions, schedule and options; each copy keeps its
 * own owner, bot, thread, model, notify and active state, and runs as that member.
 */
export async function syncSharedRoutineCopies(
  deps: Pick<RoutineDeps, "prisma" | "jobs">,
  original: Routine,
) {
  const copies = await deps.prisma.routine.findMany({
    where: { sharedFromId: original.id, spaceId: original.spaceId },
  });
  for (const copy of copies) {
    const scheduleChanged =
      JSON.stringify(copy.crons) !== JSON.stringify(original.crons) ||
      copy.timezone !== original.timezone;
    const nextRunAt =
      copy.active && original.crons.length > 0 && !isOneShotRoutineCrons(original.crons)
        ? scheduleChanged || !copy.nextRunAt
          ? nextRoutineDate(original.crons, original.timezone)
          : copy.nextRunAt
        : null;
    const updated = await deps.prisma.routine.update({
      where: { id: copy.id },
      data: {
        name: original.name,
        prompt: original.prompt,
        crons: original.crons,
        timezone: original.timezone,
        sessionMode: original.sessionMode,
        condition: original.condition,
        probeCommand: original.probeCommand,
        recordTrigger: original.recordTrigger,
        nextRunAt,
      },
    });
    if (updated.active && updated.nextRunAt)
      await deps.jobs.enqueue(routineWakeupJob(updated.id, updated.nextRunAt));
    else await deps.jobs.cancel(routineJobKey(updated.id));
  }
}

export function nextRoutineDate(crons: string[], timezone: string): Date {
  let next: Date | null;
  try {
    next = nextCronDateAcrossStrict(crons, new Date(), timezone);
  } catch {
    throw new RoutineUpdateError("BAD_REQUEST", { message: "Enter a valid cron expression." });
  }
  if (!next)
    throw new RoutineUpdateError("BAD_REQUEST", { message: "Enter a valid cron expression." });
  return next;
}

/**
 * Run one of the actor's routines once, now: its prompt goes into its agent's session in its
 * conversation, the same input a scheduled wake submits. A repeated `clientNonce` submits nothing.
 */
export async function runRoutineNow(
  deps: RoutineDeps,
  actor: Actor,
  input: { routineId: string; clientNonce?: string | undefined },
): Promise<void> {
  const routine = await deps.prisma.routine.findFirst({
    where: { id: input.routineId, spaceId: actor.spaceId, userId: actor.userId },
  });
  if (!routine) throw new IsolationError();
  const bot = await deps.prisma.bot.findFirst({
    where: { id: routine.botId, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    include: { thread: true },
  });
  if (!bot?.thread) throw new IsolationError();
  const targetThread = routine.threadId
    ? await deps.prisma.thread.findFirst({
        where: {
          id: routine.threadId,
          spaceId: actor.spaceId,
          OR: [
            { botId: bot.id },
            { group: { archivedAt: null, members: { some: { botId: bot.id } } } },
          ],
        },
        select: { id: true, groupId: true },
      })
    : bot.thread;
  if (!targetThread) throw new RoutineUpdateError("NOT_FOUND");
  const threadId = targetThread.id;
  const submitted = await deps.prisma.$transaction(async (tx) => {
    if (targetThread.groupId) {
      await lockOwnedGroup(tx, actor, targetThread.groupId);
      const group = await tx.chatGroup.findFirst({
        where: {
          id: targetThread.groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
          thread: { id: threadId },
          members: { some: { botId: bot.id, bot: { archivedAt: null } } },
        },
        select: { id: true },
      });
      if (!group) throw new IsolationError();
    }
    const model = await tx.routine.findUnique({
      where: { id: routine.id },
      select: { modelProvider: true, modelId: true, thinkingLevel: true },
    });
    if (!model) throw new IsolationError();
    return submitRoutineInput(tx, {
      routineId: routine.id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      threadId,
      botId: bot.id,
      prompt: routine.prompt,
      model,
      runNow: true,
      ...(input.clientNonce ? { wakeKey: `routine-test:${input.clientNonce}` } : {}),
    });
  });
  if (submitted) await deps.events.wakeSessions([submitted.sessionId]);
}

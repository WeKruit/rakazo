import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import type { Actor, UpdateRoutineInput } from "@rakazo/contracts";
import {
  hasMixedOneShotSchedule,
  isOneShotRoutineCrons,
  nextCronDateAcrossStrict,
  nextRoutineWakeAt,
  routineConditionError,
  routineIntervalError,
} from "@rakazo/core";
import type { PrismaClient, Routine, ThreadEvents } from "@rakazo/db";

// The routine editor's update (`routines.update`): every routine setting, checked against the
// routine's current row and written only if that row is unchanged.

export interface RoutineDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
}

export class RoutineUpdateError extends Error {
  constructor(
    readonly code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT",
    options?: { message: string },
  ) {
    super(options?.message);
  }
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

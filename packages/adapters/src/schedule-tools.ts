import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ScheduleUpdateToolInputSchema } from "@rakazo/contracts";
import {
  isOneShotRoutineCron,
  isOneShotRoutineCrons,
  nextCronDate,
  ONCE_ROUTINE_CRON,
  routineIntervalError,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { RoutineUpdateError, updateRoutine } from "./routine-update.js";

// The agent's schedule tools, after Claude Code's scheduled tasks (CronCreate / CronList /
// CronDelete): a prompt plus a 5-field cron in the routine's timezone, or one future time for a
// one-shot. A routine is a row and a Graphile job (`routineWakeupJob`); when it fires, its
// condition and check command run before the model is woken (routine-precondition.ts,
// routine-probe.ts). Each tool sees only this bot's routines, and in a group only the group's.

export { isOneShotRoutineCron, ONCE_ROUTINE_CRON };

/** A routine's own run can manage schedules but not start new ones. */
export function filterBuiltinToolsForRun<T extends { name: string }>(
  tools: T[],
  runTrigger: string,
): T[] {
  return runTrigger === "routine" ? tools.filter((tool) => tool.name !== "schedule_create") : tools;
}

export type ResolvedSchedule =
  | { ok: true; cron: string; nextRunAt: Date; oneShot: boolean }
  | { ok: false; error: string };

/** Providers send omitted optional fields as null or ""; treat those as absent. */
export function compactScheduleInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        (typeof value !== "string" || value.trim().length > 0),
    ),
  );
}

/** Exactly one of `cron` (repeats), `runAt` (ISO time) or `delayMinutes` (one-shot). */
export function resolveScheduleTiming(
  raw: { cron?: unknown; runAt?: unknown; delayMinutes?: unknown },
  timezone = "UTC",
): ResolvedSchedule {
  const input = compactScheduleInput(raw);
  const given = (["cron", "runAt", "delayMinutes"] as const).filter(
    (key) => input[key] !== undefined,
  );
  if (given.length !== 1)
    return { ok: false, error: "Provide exactly one of cron, runAt or delayMinutes." };
  if (input.cron !== undefined) {
    const cron = String(input.cron).trim();
    if (isOneShotRoutineCron(cron) || cron.split(/\s+/).length !== 5)
      return { ok: false, error: "cron must be a 5-field cron expression." };
    try {
      const intervalError = routineIntervalError([cron], timezone);
      if (intervalError) return { ok: false, error: intervalError };
      return {
        ok: true,
        cron,
        nextRunAt: nextCronDate(cron, new Date(), timezone),
        oneShot: false,
      };
    } catch {
      return { ok: false, error: "cron must be a valid 5-field cron expression." };
    }
  }
  const delay = Number(input.delayMinutes);
  const nextRunAt =
    input.runAt !== undefined
      ? new Date(String(input.runAt))
      : new Date(Date.now() + (Number.isFinite(delay) ? delay : Number.NaN) * 60_000);
  if (!Number.isFinite(nextRunAt.getTime()))
    return { ok: false, error: "runAt must be an ISO time; delayMinutes a number." };
  if (nextRunAt.getTime() <= Date.now())
    return { ok: false, error: "A one-shot schedule must run in the future." };
  return { ok: true, cron: ONCE_ROUTINE_CRON, nextRunAt, oneShot: true };
}

export interface ScheduleToolDeps {
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
}

type ToolScope = { spaceId: string; botId: string; userId: string; threadId?: string };

/** Persist and enqueue a bot routine that wakes in the originating thread. */
export async function createScheduleFromTool(
  deps: ScheduleToolDeps,
  input: ToolScope & {
    threadId: string;
    name: string;
    prompt: string;
    timezone?: string;
    schedule: Record<string, unknown>;
  },
) {
  const name = input.name.trim();
  const prompt = input.prompt.trim();
  if (!name) return { error: "name is required." };
  if (!prompt) return { error: "prompt is required." };
  const timezone = String(input.timezone ?? "UTC");
  const resolved = resolveScheduleTiming(input.schedule, timezone);
  if (!resolved.ok) return { error: resolved.error };

  const row = await deps.prisma.routine.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      threadId: input.threadId,
      name,
      prompt,
      crons: [resolved.cron],
      timezone,
      notify: true,
      active: true,
      nextRunAt: resolved.nextRunAt,
    },
  });
  try {
    await deps.jobs.enqueue(routineWakeupJob(row.id, resolved.nextRunAt));
  } catch {
    try {
      await deps.prisma.routine.delete({ where: { id: row.id } });
    } catch {
      // Never leave an active row without its job.
      await deps.prisma.routine.update({
        where: { id: row.id },
        data: { active: false, nextRunAt: null },
      });
    }
    return { error: "Could not schedule the reminder. Try again." };
  }
  try {
    await deps.events.append({
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "routine.created",
      payload: { name: row.name },
    });
  } catch {
    // The routine is live even if the thread signal fails.
  }
  return {
    ok: true as const,
    routineId: row.id,
    name: row.name,
    cron: row.crons[0],
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    oneShot: resolved.oneShot,
  };
}

const scopeWhere = (input: ToolScope) => ({
  spaceId: input.spaceId,
  botId: input.botId,
  userId: input.userId,
  ...(input.threadId ? { threadId: input.threadId } : {}),
});

/** List bot routines, optionally restricted to the current group thread. */
export async function listSchedulesFromTool(
  deps: Pick<ScheduleToolDeps, "prisma">,
  input: ToolScope,
) {
  const rows = await deps.prisma.routine.findMany({
    where: scopeWhere(input),
    orderBy: { createdAt: "desc" },
  });
  return {
    routines: rows.map((row) => ({
      routineId: row.id,
      name: row.name,
      prompt: row.prompt,
      crons: row.crons,
      active: row.active,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      oneShot: isOneShotRoutineCrons(row.crons),
    })),
  };
}

/** Cancel a bot routine, optionally restricted to the current group thread. */
export async function cancelScheduleFromTool(
  deps: ScheduleToolDeps,
  input: ToolScope & { routineId?: string; name?: string },
) {
  const routineId = input.routineId?.trim();
  const name = input.name?.trim();
  if (!routineId && !name) return { error: "Provide routineId or the exact schedule name." };
  const existing = await deps.prisma.routine.findFirst({
    where: { ...scopeWhere(input), ...(routineId ? { id: routineId } : { name: name! }) },
  });
  if (!existing) return { error: "Schedule not found." };
  await deps.prisma.routine.delete({ where: { id: existing.id } });
  await deps.jobs.cancel(routineJobKey(existing.id));
  return { ok: true as const, routineId: existing.id, name: existing.name };
}

type UpdateScope = { actor: Actor; botId: string; threadId: string; groupId: string | null };

async function routineInScope(prisma: PrismaClient, scope: UpdateScope, routineId: string) {
  return prisma.routine.findFirst({
    where: {
      id: routineId,
      ...scopeWhere({
        spaceId: scope.actor.spaceId,
        userId: scope.actor.userId,
        botId: scope.botId,
        threadId: scope.groupId ? scope.threadId : undefined,
      }),
    },
  });
}

/** The approval card's view of an update: the routine's name and the fields that change. */
export async function prepareScheduleUpdateFromTool(
  deps: Pick<ScheduleToolDeps, "prisma">,
  scope: UpdateScope,
  raw: unknown,
) {
  const { routineId, ...changes } = ScheduleUpdateToolInputSchema.parse(raw);
  const existing = await routineInScope(deps.prisma, scope, routineId);
  if (!existing) throw new RoutineUpdateError("NOT_FOUND");
  if (!existing.name?.trim())
    throw new RoutineUpdateError("BAD_REQUEST", { message: "Routine name is unavailable." });
  return { routineName: existing.name, ...changes };
}

/** Edit, pause or resume one of this bot's routines through the editor's own update. */
export async function updateScheduleFromTool(
  deps: ScheduleToolDeps,
  scope: UpdateScope,
  raw: unknown,
) {
  const parsed = ScheduleUpdateToolInputSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.message };
  if (!(await routineInScope(deps.prisma, scope, parsed.data.routineId)))
    return { error: "Schedule not found.", code: "NOT_FOUND" };
  try {
    const row = await updateRoutine(deps, scope.actor, parsed.data);
    return {
      ok: true as const,
      routineId: row.id,
      name: row.name,
      prompt: row.prompt,
      crons: row.crons,
      timezone: row.timezone,
      active: row.active,
      notify: row.notify,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      oneShot: isOneShotRoutineCrons(row.crons),
    };
  } catch (error) {
    if (error instanceof RoutineUpdateError)
      return { error: error.message || "Schedule not found.", code: error.code };
    throw error;
  }
}

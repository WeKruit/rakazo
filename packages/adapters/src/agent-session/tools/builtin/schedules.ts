import { builtinAgentTools } from "../../../builtin-tools.js";
import {
  cancelScheduleFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  listSchedulesFromTool,
  updateScheduleFromTool,
} from "../../../schedule-tools.js";
import type { ToolDefinition } from "../contract.js";
import { actorOf, defineBuiltin, orThrow, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// Schedules (moved from the executor closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);

export function scheduleTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("schedule_create"), "internal", async (args, call) => {
      const { run, bot, thread } = await services.operation(call);
      return orThrow(
        await createScheduleFromTool(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          threadId: thread.id,
          name: String(args.name ?? ""),
          prompt: String(args.prompt ?? ""),
          timezone: args.timezone ? String(args.timezone) : undefined,
          schedule: compactScheduleInput({
            cron: args.cron,
            runAt: args.runAt,
            delayMinutes: args.delayMinutes,
          }),
        }),
      );
    }),
    defineBuiltin(tool("schedule_list"), "read", async (_args, call) => {
      const { run, bot, thread } = await services.operation(call);
      return orThrow(
        await listSchedulesFromTool(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          ...(thread.groupId ? { threadId: thread.id } : {}),
        }),
      );
    }),
    defineBuiltin(tool("schedule_update"), "internal", async (args, call) => {
      const { run, bot, thread } = await services.operation(call);
      return orThrow(
        await updateScheduleFromTool(
          services.deps,
          {
            actor: actorOf(run),
            botId: bot.id,
            threadId: thread.id,
            groupId: thread.groupId,
          },
          args,
        ),
      );
    }),
    defineBuiltin(tool("schedule_cancel"), "internal", async (args, call) => {
      const { run, bot, thread } = await services.operation(call);
      return orThrow(
        await cancelScheduleFromTool(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          ...(thread.groupId ? { threadId: thread.id } : {}),
          routineId: args.routineId ? String(args.routineId) : undefined,
          name: args.name ? String(args.name) : undefined,
        }),
      );
    }),
  ];
}

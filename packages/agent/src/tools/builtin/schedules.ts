import { builtinAgentTools } from "@rakazo/adapters/modules/builtin-tools";
import {
  cancelScheduleFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  listSchedulesFromTool,
  updateScheduleFromTool,
} from "@rakazo/adapters/modules/schedule-tools";
import {
  commentTicket,
  createTicket,
  getTicket,
  listBoardTickets,
  updateTicket,
} from "@rakazo/adapters/modules/tickets/ticket-tools";
import type { ToolDefinition } from "../../../tools/_kit/contract.js";
import { actorOf, defineBuiltin, orThrow, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

// Schedules and the ticket board (moved from the executor closure, `applyToolNow`).

const tool = (name: string) => sourceTool(builtinAgentTools, name);
const optional = (value: unknown) => (value !== undefined ? String(value) : undefined);

export function scheduleTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(tool("schedule_create"), "internal", async (args, call) => {
      const { run, bot, thread } = await services.operation(call);
      return orThrow(
        await createScheduleFromTool(services.deps, {
          actor: actorOf(run),
          botId: bot.id,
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
          actor: actorOf(run),
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          ...(thread.groupId ? { threadId: thread.id } : {}),
          routineId: args.routineId ? String(args.routineId) : undefined,
          name: args.name ? String(args.name) : undefined,
        }),
      );
    }),
    defineBuiltin(tool("board_tickets"), "read", async (args, call) => {
      const { run } = await services.operation(call);
      return orThrow(
        await listBoardTickets(services.deps, {
          spaceId: run.spaceId,
          status: optional(args.status),
          assigneeBotId: optional(args.ownerBotId),
          cursor: optional(args.cursor),
        }),
      );
    }),
    defineBuiltin(tool("ticket_get"), "read", async (args, call) => {
      const { run } = await services.operation(call);
      return orThrow(
        await getTicket(services.deps, {
          spaceId: run.spaceId,
          ref: String(args.ref ?? ""),
        }),
      );
    }),
    defineBuiltin(tool("ticket_create"), "internal", async (args, call) => {
      const { run, bot } = await services.operation(call);
      return orThrow(
        await createTicket(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          title: String(args.title ?? ""),
          description: optional(args.description),
          priority: optional(args.priority),
          ownerBotId: optional(args.ownerBotId),
        }),
      );
    }),
    defineBuiltin(tool("ticket_update"), "internal", async (args, call) => {
      const { run, bot } = await services.operation(call);
      return orThrow(
        await updateTicket(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          id: String(args.id ?? ""),
          title: optional(args.title),
          description: optional(args.description),
          priority: optional(args.priority),
          status: optional(args.status),
          ownerBotId: optional(args.ownerBotId),
        }),
      );
    }),
    defineBuiltin(tool("ticket_comment"), "internal", async (args, call) => {
      const { run, bot } = await services.operation(call);
      return orThrow(
        await commentTicket(services.deps, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          id: String(args.id ?? ""),
          body: String(args.body ?? ""),
        }),
      );
    }),
  ];
}

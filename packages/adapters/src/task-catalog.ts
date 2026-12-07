import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { listScratchpadItems } from "./memory/scratchpad-tools.js";
import { listSchedulesFromTool } from "./schedule-tools.js";
import { listAgentSkillRecords } from "./skill-tools.js";

export type TaskCatalogToolDeps = {
  prisma: PrismaClient;
};

type TaskCatalogInput = {
  spaceId: string;
  botId: string;
  userId: string;
  threadId?: string;
  tools: readonly Pick<ConnectorTool, "name" | "description" | "readOnly" | "route">[];
};

/**
 * Guidance injected alongside the catalog tool. Keep this short: the live
 * records returned by task_catalog are the source of truth for names and ids.
 */
export const TASK_CATALOG_GUIDANCE = [
  "Task execution: task_catalog is the source of truth for this bot's open work, routines, skills, and exposed tools; conversation or memory text is not proof that a task exists.",
  "When a request refers to an existing task, routine, skill, or capability, call task_catalog first and use the exact returned id/name.",
  "For an open task, perform the work with the exposed tools, verify the result, then mark it done with scratchpad. Never mark work done before verification.",
  "For a schedule, provide exactly one timing mode to schedule_create (cron, runAt or delayMinutes), then call schedule_list and only report success when the routine is present.",
  "If a tool returns an error, do not repeat the same tool call with the same arguments. Correct the specific field once as a separate attempt; if that attempt fails, stop and explain the blocker instead of narrating more retries. A different command is not a retry.",
].join("\n");

export async function taskCatalogFromTool(deps: TaskCatalogToolDeps, input: TaskCatalogInput) {
  const [tasks, schedules, skills] = await Promise.all([
    listScratchpadItems(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      includeDone: false,
    }),
    listSchedulesFromTool(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    }),
    listAgentSkillRecords(deps.prisma, {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      threadId: input.threadId,
    }),
  ]);

  const seenTools = new Set<string>();
  const exposedTools = input.tools.flatMap((tool) => {
    if (seenTools.has(tool.name)) return [];
    seenTools.add(tool.name);
    return [
      {
        name: tool.name,
        readOnly: tool.readOnly ?? false,
        ...(tool.route?.resourceId ? { resourceId: tool.route.resourceId } : {}),
      },
    ];
  });

  return {
    guidance: TASK_CATALOG_GUIDANCE,
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      notes: task.notes,
      source: "scratchpad",
    })),
    routines: schedules.routines,
    skills: skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      readOnly: skill.readOnly,
    })),
    tools: exposedTools,
  };
}

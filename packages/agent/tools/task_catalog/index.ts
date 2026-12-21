import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "task_catalog",
  description:
    "Read-only inventory and source of truth for this bot's real open tasks, saved routines, skills, and currently exposed tools. Call it before claiming a task or skill exists. Use the returned ids and exact names; do not infer capabilities from memory or conversation text.",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
};

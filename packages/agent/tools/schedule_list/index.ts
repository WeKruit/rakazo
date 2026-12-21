import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "schedule_list",
  description: "List this bot's active and inactive schedules (routines).",
  inputSchema: { type: "object", properties: {} },
};

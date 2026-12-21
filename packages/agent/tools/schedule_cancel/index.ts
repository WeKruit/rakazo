import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "schedule_cancel",
  description:
    "Cancel a schedule by routineId (any of the recruiter's, from schedule_list or standing_choices) or by this bot's exact schedule name.",
  inputSchema: {
    type: "object",
    properties: {
      routineId: { type: "string" },
      name: { type: "string" },
    },
  },
};

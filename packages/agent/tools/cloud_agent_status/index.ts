import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "cloud_agent_status",
  description: "Get status, branch, and PR url for a cloud coding agent.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Cloud agent id from launch." },
    },
    required: ["id"],
  },
  readOnly: true,
};

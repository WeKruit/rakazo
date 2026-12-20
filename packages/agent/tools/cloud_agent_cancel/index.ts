import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "cloud_agent_cancel",
  description: "Cancel the active run on a cloud coding agent.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Cloud agent id." },
    },
    required: ["id"],
  },
};

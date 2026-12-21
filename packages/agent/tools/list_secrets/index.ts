import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "list_secrets",
  description:
    "List saved credential names and destinations available to this bot and user, and the environment variable of each command variable. Values are never returned.",
  inputSchema: { type: "object", properties: {} },
};

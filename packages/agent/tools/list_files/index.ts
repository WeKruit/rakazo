import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "list_files",
  description:
    "List files and directories in this bot's home. On a Team Computer, relative paths use the bot folder; use shared/... for shared work or bots/... to inspect the Team root.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
  },
};

import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "open_path",
  description:
    "Open a workspace file or an http(s) URL in its default graphical application on this bot's computer and return the resulting screen.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

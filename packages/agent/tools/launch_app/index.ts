import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "launch_app",
  description:
    "Launch an installed graphical application on this bot's computer, or raise its window if already open; optionally with a URI. Returns the resulting screen.",
  inputSchema: {
    type: "object",
    properties: {
      application: { type: "string" },
      uri: { type: "string" },
    },
    required: ["application"],
  },
};

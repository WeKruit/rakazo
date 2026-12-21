import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "canvas_read",
  description:
    "Read a canvas in this conversation: its title, revision and the data its app saved.",
  inputSchema: {
    type: "object",
    properties: { canvasId: { type: "string", minLength: 1 } },
    required: ["canvasId"],
    additionalProperties: false,
  },
};

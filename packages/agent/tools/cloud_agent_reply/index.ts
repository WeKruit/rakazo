import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "cloud_agent_reply",
  description: "Send a follow-up prompt to an existing cloud coding agent.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Cloud agent id." },
      prompt: { type: "string", description: "Follow-up instruction." },
      images: {
        type: "array",
        description: "Optional images (data+mimeType or url).",
        items: { type: "object" },
      },
    },
    required: ["id", "prompt"],
  },
};

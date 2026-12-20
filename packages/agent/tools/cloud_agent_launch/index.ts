import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "cloud_agent_launch",
  description:
    "Launch a remote cloud coding agent on a connected repository. Returns immediately with a tracking id and status; the agent link appears when launched. Opens a PR when openPr is true. Not the bot computer.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Task for the remote agent." },
      repository: {
        type: "string",
        description: "Git repository URL (optional for no-repo agents).",
      },
      openPr: {
        type: "boolean",
        description: "Open a pull request when the run finishes.",
      },
      images: {
        type: "array",
        description: "Optional images (data+mimeType or url).",
        items: { type: "object" },
      },
    },
    required: ["prompt"],
  },
};

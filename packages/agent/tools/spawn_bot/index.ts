import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "spawn_bot",
  description:
    "Create a full, regular bot — the same kind the user creates from the + button. It gets its own thread, computer, and memory, and appears as a peer in the bot list. Creating the bot is the whole action. Only set prompt if the user asked that new bot to start work immediately.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      title: { type: "string" },
      instructions: { type: "string" },
      prompt: {
        type: "string",
        description: "Optional first task to run in the new bot's thread.",
      },
      computer_mode: {
        type: "string",
        enum: ["team", "dedicated"],
        description:
          "Optional. team shares one screen with other Team bots; dedicated (Private) gets its own. Defaults to team.",
      },
    },
    required: ["name"],
  },
};

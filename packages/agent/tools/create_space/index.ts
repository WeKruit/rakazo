import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "create_space",
  description:
    "Create a new space in the current organization when the user asks for a separate data boundary. A space can contain many bots and groups, but its chats, files, memory, tools, and integrations stay isolated from other spaces. The space is created when the call succeeds, without a confirmation card. Creating the space is the whole action; do not create bots in it unless the user asks later.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 1,
        maxLength: 60,
        description: 'Short display name, e.g. "Customer support".',
      },
    },
    required: ["name"],
  },
};

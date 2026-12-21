import type { ConnectorTool } from "@rakazo/adapter-kit";
import { USER_CONNECTIONS } from "@rakazo/core";

export const tool: ConnectorTool = {
  name: "request_connection",
  description: `When a task needs a service the user connects themselves (${USER_CONNECTIONS.map((item) => item.name).join(", ")}) and it is not connected to you, show a Connect card and wait; the task resumes after the user connects. These are the only services a user connects. Pass serverId for a known server, or the provider when there is none. Use instead of asking the user to open settings.`,
  inputSchema: {
    type: "object",
    properties: {
      serverId: { type: "string", minLength: 1 },
      provider: {
        type: "string",
        enum: USER_CONNECTIONS.map((item) => item.slug),
      },
      reason: {
        type: "string",
        minLength: 1,
        maxLength: 240,
        description:
          "One sentence, in the language the user writes in, on what connecting lets you do for them.",
      },
    },
    required: ["reason"],
    additionalProperties: false,
  },
};

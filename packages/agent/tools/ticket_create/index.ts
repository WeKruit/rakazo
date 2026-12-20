import type { ConnectorTool } from "@rakazo/adapter-kit";
import { TICKET_PRIORITIES } from "@rakazo/contracts";

export const tool: ConnectorTool = {
  name: "ticket_create",
  description: "Create a ticket. Owner defaults to you.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short ticket title." },
      description: { type: "string", description: "Optional detail." },
      priority: {
        type: "string",
        enum: TICKET_PRIORITIES,
        description: "Priority. Defaults to normal.",
      },
      ownerBotId: {
        type: "string",
        description: "Bot in this space to own it. Defaults to you.",
      },
    },
    required: ["title"],
  },
};

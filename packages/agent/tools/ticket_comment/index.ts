import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "ticket_comment",
  description: "Add a ticket comment.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Ticket id." },
      body: { type: "string", description: "Comment text." },
    },
    required: ["id", "body"],
  },
};

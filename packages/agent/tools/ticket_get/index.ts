import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "ticket_get",
  description: "Read a ticket by reference or id, with comments.",
  inputSchema: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Ticket reference such as RAK-42, or the ticket id." },
    },
    required: ["ref"],
  },
  readOnly: true,
};

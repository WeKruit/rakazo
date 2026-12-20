import type { ConnectorTool } from "@rakazo/adapter-kit";
import { TICKET_PRIORITIES, TICKET_STATUSES } from "@rakazo/contracts";

export const tool: ConnectorTool = {
  name: "ticket_update",
  description: "Update a ticket, including status and owner.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Ticket id." },
      title: { type: "string" },
      description: { type: "string" },
      priority: { type: "string", enum: TICKET_PRIORITIES },
      status: { type: "string", enum: TICKET_STATUSES },
      ownerBotId: { type: "string" },
    },
    required: ["id"],
  },
};

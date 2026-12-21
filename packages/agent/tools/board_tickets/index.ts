import type { ConnectorTool } from "@rakazo/adapter-kit";
import { TICKET_STATUSES } from "@rakazo/contracts";

export const tool: ConnectorTool = {
  name: "board_tickets",
  description: "List tickets. Continue with nextCursor when returned.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: TICKET_STATUSES, description: "Filter by status." },
      ownerBotId: { type: "string", description: "Filter by owner bot id." },
      cursor: {
        type: "string",
        description: "nextCursor from the previous page. Omit for the first page.",
      },
    },
  },
  readOnly: true,
};

import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "vote_poll",
  description:
    "Vote on an open poll another assistant posted in this conversation. Pass the poll id from its message and the option labels you choose. Returns the current count.",
  inputSchema: {
    type: "object",
    properties: {
      pollId: { type: "string", minLength: 1 },
      options: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
    },
    required: ["pollId", "options"],
    additionalProperties: false,
  },
};

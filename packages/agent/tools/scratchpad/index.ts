import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "scratchpad",
  description:
    "Write this bot's whole scratchpad: the open work (todos and parked work) that should outlive this turn. Not a reminder or schedule. Send every item that stays, with its id, plus new ones without an id. An open or parked item left out is removed; mark finished work done (only after verifying it) instead of dropping it. Returns the saved list.",
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "The item's id; leave out for a new item." },
            title: { type: "string", description: "Short title." },
            status: { type: "string", enum: ["open", "parked", "done"] },
            notes: { type: "string", description: "Optional notes." },
          },
          required: ["title", "status"],
        },
      },
    },
    required: ["items"],
  },
};

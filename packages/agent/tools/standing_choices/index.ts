import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "standing_choices",
  description:
    "The recruiter's standing choices by role (null: all): don't-ask-again sends, routines, preferences. remove any by id; edit preferences via memory.",
  inputSchema: {
    type: "object",
    properties: { action: { enum: ["list", "remove"] }, id: { type: "string" } },
    required: ["action"],
  },
  readOnly: false,
};

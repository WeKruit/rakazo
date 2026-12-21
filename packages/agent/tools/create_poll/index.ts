import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "create_poll",
  description:
    "Put a quick question or vote to the conversation without stopping your work. The card shows the options, a live count and a countdown; you keep working, and when it closes (at the deadline, or as soon as everyone it waits for has voted) you are woken in this conversation with the result. Use it for a preference you can proceed without, or to let the person and the other assistants here vote; use ask_user instead when you cannot continue without the answer or the person asks you to ask them a question. Ask in ordinary business language with two to six short options. To have teammates vote, set includeTeam.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", minLength: 1, maxLength: 300 },
      options: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: 80 },
        minItems: 2,
        maxItems: 6,
      },
      multiple: { type: "boolean", description: "Allow more than one choice per voter." },
      closesInMinutes: {
        type: "integer",
        minimum: 1,
        maximum: 1440,
        description: "How long voting stays open. Default 5.",
      },
      includeTeam: {
        type: "boolean",
        description:
          "Also wait for the other assistants in this group conversation before closing early.",
      },
    },
    required: ["question", "options"],
    additionalProperties: false,
  },
};

import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "computer_act",
  description:
    "Perform up to 24 ordered desktop actions on this bot's computer and return the resulting screen. Batch only predictable actions; stop before an outcome you need to inspect. Action kinds: click, move, down, up, type, key, scroll, wait, focus (raises the application's window, launching it if absent).",
  inputSchema: {
    type: "object",
    properties: {
      actions: {
        type: "array",
        items: {
          oneOf: [
            {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["focus"] },
                application: { type: "string", minLength: 1, pattern: "\\S" },
                uri: { type: "string" },
              },
              required: ["kind", "application"],
            },
            {
              type: "object",
              properties: {
                kind: {
                  type: "string",
                  enum: ["click", "move", "down", "up", "type", "key", "scroll", "wait"],
                },
                x: { type: "number" },
                y: { type: "number" },
                button: { type: "string", enum: ["left", "right"] },
                double: { type: "boolean" },
                text: { type: "string" },
                key: { type: "string" },
                modifiers: { type: "array", items: { type: "string" } },
                direction: { type: "string", enum: ["up", "down"] },
                amount: { type: "number" },
                ms: { type: "number" },
                application: { type: "string" },
                uri: { type: "string" },
              },
              required: ["kind"],
            },
          ],
        },
      },
      observe: { type: "boolean" },
      settle_ms: { type: "number" },
    },
    required: ["actions"],
  },
};

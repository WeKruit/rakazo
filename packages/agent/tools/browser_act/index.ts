import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "browser_act",
  description:
    'Click or fill page elements by ref from browser_snapshot (kinds: click, fill, type, fill_secret). fill_secret types the username or password of a login saved with request_secret, only on the site it was saved for; you never see the value. Prefer this over computer_act for web pages. If the result includes fallback:"computer_act", use computer_act instead.',
  inputSchema: {
    type: "object",
    properties: {
      actions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["click", "fill", "type", "fill_secret"] },
            ref: { type: "string", description: "Element ref from browser_snapshot." },
            text: { type: "string", description: "Text for fill or type." },
            secret: { type: "string", description: "Saved login name for fill_secret." },
            field: {
              type: "string",
              enum: ["username", "password"],
              description: "Login field for fill_secret.",
            },
          },
          required: ["kind", "ref"],
        },
      },
    },
    required: ["actions"],
  },
};

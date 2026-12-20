import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "canvas_write",
  description:
    "Create or rewrite a small interactive app (a canvas) in this conversation: one self-contained HTML document with inline CSS and JavaScript. It runs in a sandbox with no network and no access to the product, so put the data it needs inline. The app can keep its own data: window.rakazo.state holds what it saved last and window.rakazo.save(data) saves JSON (up to 64 KB), which you read back with canvas_read. Pass canvasId to rewrite an existing canvas in place; omit it to create one. Use it when the person asks for a tool, tracker, checklist, calculator or other interactive page, not for plain answers.",
  inputSchema: {
    type: "object",
    properties: {
      canvasId: { type: "string" },
      title: { type: "string", minLength: 1, maxLength: 120 },
      html: { type: "string", minLength: 1 },
    },
    required: ["title", "html"],
    additionalProperties: false,
  },
};

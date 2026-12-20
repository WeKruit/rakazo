import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "web_fetch",
  description:
    "Read a public page, PDF or Word (.docx) file and return its text. Only at an address this conversation contains (a message, file or result), exactly as written.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string" },
      maxChars: { type: "number", description: "Default 8000, max 50000." },
      startIndex: { type: "number", description: "Default 0." },
    },
    required: ["url"],
  },
  readOnly: true,
};

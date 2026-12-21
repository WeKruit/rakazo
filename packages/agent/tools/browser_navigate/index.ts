import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "browser_navigate",
  description:
    'Open a URL in the page browser on this bot\'s computer and return the document title. Opens only an address that appears in this conversation (a message, file or earlier result), exactly as written there. Prefer this over pixel clicks for web pages. If the result includes fallback:"computer_act", use computer_act on the desktop browser instead.',
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "http(s) URL to open." },
    },
    required: ["url"],
  },
};

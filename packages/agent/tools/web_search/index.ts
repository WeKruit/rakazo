import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "web_search",
  description:
    "Search the public web. Returns titles, URLs, and snippets. Use when you need current information or links; follow with web_fetch to read a page. Does not need a computer.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query." },
      maxResults: {
        type: "number",
        description: "Max results to return (default 5, max 10).",
      },
    },
    required: ["query"],
  },
  readOnly: true,
};

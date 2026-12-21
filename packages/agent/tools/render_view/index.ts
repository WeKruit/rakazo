import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "render_view",
  description:
    "Show records in the chat as a native view the person can read at a glance: a table, a board grouped into lanes by one column (e.g. candidates by stage), or a row of metric cards. Pass the rows you already have; this does not save or change any record. Use render_plot for charts and ask_user for forms.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", maxLength: 120 },
      layout: { type: "string", enum: ["table", "board", "metrics"] },
      columns: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          properties: { key: { type: "string" }, label: { type: "string" } },
          required: ["key", "label"],
        },
        description: "Table and board: the fields to show, in order.",
      },
      rows: {
        type: "array",
        maxItems: 500,
        items: { type: "object" },
        description: "Table and board: one object per record, keyed by column key.",
      },
      groupBy: {
        type: "string",
        description: "Board: the column key whose values are the lanes.",
      },
      metrics: {
        type: "array",
        maxItems: 8,
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: "string" },
            detail: { type: "string" },
          },
          required: ["label", "value"],
        },
      },
    },
    required: ["layout"],
    additionalProperties: false,
  },
};

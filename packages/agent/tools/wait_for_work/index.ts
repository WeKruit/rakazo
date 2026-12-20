import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "wait_for_work",
  description:
    'Wait, without spending tokens, for what is running for this conversation: teammates\' turns, the jobs it gave with delegate_work (by jobId), cloud agents and automations. A running people search already has a worker that collects it and notifies the role automatically. mode "all" (default) returns when all of it is done, "any" when the first finishes. Returns done and still running, with ids, kinds and seconds waited. Use it instead of checking again and again. On a long job, wait up to 30 minutes, tell the user the progress, and wait again. A new message from the user ends the wait early so you can answer it.',
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["all", "any"] },
      timeout_seconds: {
        type: "integer",
        minimum: 1,
        maximum: 1800,
        description: "Default 600 (10 minutes), at most 1800 (30 minutes).",
      },
      ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Wait only for these ids from an earlier result (job ids from delegate_work too); default all.",
      },
    },
  },
  readOnly: true,
};

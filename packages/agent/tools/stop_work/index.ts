import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "stop_work",
  description:
    "Read live background tasks in this conversation with list; in a role it also returns the role's current request, which keeps searching and reporting until its target is met unless progress.stopped. Use the saved instruction and original message to identify the work the person means. To stop one, pass its exact listed kind and id with stop. For one people search this stops tracking. Use the returned currentStatus and last saved provider observation to explain what is known. Report cancellation, charges, refunds or savings only with their own supporting receipt. If the scope is unclear, ask which task. Use stop_all only when the person wants all of this conversation's work stopped, including the role's current request, delegated jobs and their follow-ups. Existing reminders stay.",
  inputSchema: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["list", "stop", "stop_all"] },
      kind: {
        type: "string",
        enum: ["cloud_agent", "run", "agent_run"],
        description: "Listed kind of the selected task, only with stop.",
      },
      id: { type: "string", description: "Exact ID of the listed task, only with stop." },
    },
    required: ["operation"],
    additionalProperties: false,
  },
};

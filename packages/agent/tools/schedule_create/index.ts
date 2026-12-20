import type { ConnectorTool } from "@rakazo/adapter-kit";
import { scheduleCreateInputSchema } from "@rakazo/adapters/modules/builtin-schema";

export const tool: ConnectorTool = {
  name: "schedule_create",
  description:
    "Create a reminder or recurring job for this bot. Each run of a recurring job sees the replies of its previous runs and reports what changed since them. Repeats: cron. One-shot: runAt or delayMinutes.",
  inputSchema: scheduleCreateInputSchema,
};

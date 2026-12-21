import type { ConnectorTool } from "@rakazo/adapter-kit";
import { ScheduleUpdateToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "schedule_update",
  description:
    "Edit, pause or resume one of the recruiter's existing routines using its exact routineId from schedule_list or standing_choices. Editing a paused routine leaves it paused unless active:true is explicit. Resume an unarmed, never-run one-shot with active:true and a future ISO runAt; a completed one-shot cannot run again. runNow:true runs it once now (the routines page Run now). This updates a bot routine, not a calendar event.",
  inputSchema: z.toJSONSchema(ScheduleUpdateToolInputSchema, { io: "input" }),
  readOnly: false,
};

import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingRemindersToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_reminders",
  description:
    'Internal reminders, stars and contact logs (no approval, nothing is sent). Use list, create, update or delete. Give due dates as ISO timestamps with offsets. For a no-reply reminder use create {roleId,noReply {threadKey, waitBusinessDays+timeZone or dueAt}} (a reply or opt-out ends it, a bounce makes it due); today {roleId?, replyCursor?} (current role by default, nextReplyCursor means a partial count. Pass it as replyCursor in the same scope for more replies only), mark_handled, clear_failed_send; star {scope: role|account} and starred; log_contact (a call, meeting or LinkedIn chat; closesReminderIds) and contact_log. candidateKey is "sourced:<key>" or "crm:<id>".',
  inputSchema: z.toJSONSchema(RecruitingRemindersToolInputSchema, { io: "input" }),
};

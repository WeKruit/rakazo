import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingRemindersToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_reminders",
  description:
    'Internal reminders, stars and contact logs (no approval, nothing is sent). Operations: list {candidateKey?,roleId?,status?,dueBefore?}; create {title,dueAt (ISO with offset),note?,roleId?,candidateKey?,party?: client|candidate}; update {id,title?,note?,dueAt?,status?: open|done|dismissed}; delete {id}; no-reply reminder: create {roleId,noReply {threadKey, waitBusinessDays+timeZone or dueAt}} (a reply or opt-out ends it, a bounce makes it due); today, mark_handled {threadKey,throughIncomingAt}, clear_failed_send {effectId}; star {scope: role|account} and starred; log_contact (a call, meeting or LinkedIn chat; closesReminderIds) and contact_log. candidateKey is "sourced:<key>" or "crm:<id>".',
  inputSchema: z.toJSONSchema(RecruitingRemindersToolInputSchema, { io: "input" }),
};

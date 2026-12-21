import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingSchedulingToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_scheduling",
  description:
    "Book, move and confirm interviews on the connected Google Calendar (the only way to book). Operations:\n- prepare: candidate {name,timeZone,candidateKey?,email?} (include email when there is no original message), interviewer {name,email,timeZone}, guests, start (with the UTC offset at that date in the agreed zone), startTimeZone (defaults to the interviewer’s IANA zone), lengthInMinutes, invitationBody, optional addGoogleMeetUrl and interviewerIsOrganizer; mailSourceId and emailId point at the candidate's email when it answers one. Returns a planId and its invitationApproval.\n- book: opens the recruiter's approval card for the invitation; the calendar event is created after they confirm.\n- confirm: the confirmation reply in the candidate's thread, also on an approval card.\n- read: this conversation's plans, free times found and interview outcomes.\nFor a change to an existing booking, read the event and update it through the connected calendar. Use IANA time zones for each person.",
  inputSchema: z.toJSONSchema(RecruitingSchedulingToolInputSchema, { io: "input" }),
};

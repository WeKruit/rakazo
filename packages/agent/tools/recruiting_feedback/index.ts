import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingFeedbackToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_feedback",
  description:
    "Record the recruiter's feedback and decisions on people, a round or an interview. Requirements themselves are saved with recruiting_role. Targets and operations:\n- candidate hold | pass | resume with candidateRevisions {candidateKey: expectedRevision}: pause, stop or resume considering people in this role only (sends nothing, changes no grade or CRM restriction). pass with removeFromRole:true also takes them off the role (its lists, counts and sends; they stay out of its searches); resume puts them back.\n- candidate review: feedback on any one or more people, by candidateKey or LinkedIn URL (fit: good_example, not_fit or withdrawn).\n- role revise: feedback on the role's general direction.\n- round approve (the recruiter accepts the round or asks to find more), reject (with the round number; a fresh sample follows), scope (guidance for the next round only).\n- interview record: the outcome of one of this role's interviews.\nQuote the recruiter's words. roleId, expectedRoleRevision and sourceRefs are filled from the conversation's role when left out. recorded, already_recorded or saved means it was saved; an error saved nothing.",
  inputSchema: z.toJSONSchema(RecruitingFeedbackToolInputSchema, { io: "input" }),
};

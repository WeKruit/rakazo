import type { ConnectorTool } from "@rakazo/adapter-kit";
import { PersonalSkillsToolInput } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_personal_skills",
  description:
    "Save, list, update or remove the reusable procedures (skills) for this recruiter's roles. When you work out how to do a kind of request by combining your tools, save that procedure with author, so you load it from the skill catalog next time, and tell the recruiter in one line; they see and remove skills in Settings. Use publish to save steps the recruiter wrote, quoting their complete wording in procedureQuote from currentRequest, or from approvedProposal for a visible offer they accepted. sourceQuote is the recruiter's words the procedure serves. roleScope is all current and future roles or selected role IDs. List for IDs and revisions, then update content, scope or enabled status, restore a revision, or remove one. Keep the description a short discovery label. Store simple preferences in memory.",
  inputSchema: z.toJSONSchema(PersonalSkillsToolInput, { io: "input" }),
};

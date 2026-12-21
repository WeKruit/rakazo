import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingRoleAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

/**
 * The text of recruiting_role, in the order the agent reads it. The account-wide conversation never
 * holds a role and is not offered this tool (recruitingAgentScope, core recruiting-defaults.ts).
 */
const ROLE_TOOL_TEXT: readonly string[] = [
  " This conversation's role was saved when the conversation opened, with its title and the recruiter's message as its source; there is no create. Its requirements are saved with update on that role.",
  ' A criterion is {id:<short stable ID>,priority:"hard"|"preferred",statement:<the requirement word for word>}; the runtime cites the recruiter\'s message this call acts for; a hard one the recruiter stressed adds sourceRefs:[{kind:"recruiter_verified",anchor:{kind:"message"}}], else it is saved as preferred; and each change requires your intent with its basis (direct or inferred) and supporting quote. Write the full form (expression with all/any/not, sourceRefs, definitionQuestions) only for a requirement built from parts or one taken from a file or page.',
  " Read an attached JD with artifact_read or a JD URL with web_fetch. Use the returned sourceMaterial.artifact, never an invented one, in role-level sourceRefs and in each criterion supported by that material. Keep the recruiter’s own words as a separate source.",
  ' A file the recruiter attached or a page that was read is cited by its artifact reference: {id:<stable local source ID>,kind:"original_material",anchor:{kind:"artifact",artifact:sourceMaterial.artifact,locator:"text"},readState:"read",quote:<the passage as you copied it>}. The quote is your own copy of the passage and is not checked against the file; the runtime fills the file\'s fingerprint, url and read time. A missing detail about a file never stops a save. Role and criterion sourceRefs contain full objects, never ID strings. One source ID identifies the same full unchanged object across the definition.',
  " For a pasted description, role-level sourceRefs can be left out; the runtime adds the message this call acts for as the role's provenance.",
  ' To change the role, use update with only what changes: {operation:"update",roleId,expectedRevision:<loaded revision>,intent,...changed fields}. criteria:{upsert:[complete changed or new criteria],remove:[criterion IDs]}; title, brief, preferences, ideals and definitionQuestions replace the saved value when supplied; omitted fields keep the saved values. sourceRefs adds or replaces role sources by ID. A save is done when its result returns, which carries the new revision, the request’s progress under the saved requirements and needingRecheck for outdated hard findings. Use recruiting_candidates recheck_outdated to refresh the role without listing people. A CONFLICT result states the role\'s current revision and saved nothing: read the role again and resend the change at that revision. Revise is for a full rewrite. Archive hides a duplicate or abandoned role; its people and research stay: {operation:"archive",roleId,expectedRevision,intent}. Unarchive restores it: {operation:"unarchive",roleId,expectedRevision,intent}.',
  ' Bind uses {operation:"bind",roleId:<returned ID or null>,intent}.',
  ' Read returns the role\'s client company context as client (null: no company); client saves it: {operation:"client",roleId,change,intent}, null clears a field; company:<name> files the role under it; missing:[what emails need that no record or web search gave] tells the team.',
  " The optional top-level brief's known facts need exact read sourceRefIds. Use summary for the role overview and salary_range, location, visa_sponsorship and skills_needed for those facts. Every criterion needs a brief.rules entry with criterionId, origin, effect and sourceRefIds.",
  " Current role results replace earlier snapshots; reading or selecting a role never starts a search.",
];

export const tool: ConnectorTool = {
  name: "recruiting_role",
  description: `Read or change this conversation's recruiting role.${ROLE_TOOL_TEXT.join("")}`,
  inputSchema: z.toJSONSchema(RecruitingRoleAgentInputSchema, { io: "input", reused: "ref" }),
};

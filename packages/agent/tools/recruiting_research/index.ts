import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingResearchAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";
import { ROLE_CAPABILITIES } from "../role-capabilities.js";

const recovery = ROLE_CAPABILITIES.find((item) => item.id === "long_running_tasks");

export const tool: ConnectorTool = {
  name: "recruiting_research",
  description:
    "Save recruiter-supplied people directly in this role or manage searches. Start discovery with people_search__agent_run, passing searchTarget. asked is the number the recruiter wants (ten by default for a new role); initialBudget quotes a ceiling the recruiter stated, else null; total:true when they name a role total (\"get me to 25\"). roundAccepted records that the recruiter accepted the current round. The receipt gives activeSearchRunId; people the search returns are saved to the role and graded as they arrive.\nFor save_contact and import_csv, set enrichProfiles:false to save supplied data without profile lookup or grading. Otherwise supplied LinkedIn links are read and graded in the background.\nOperations here:\n- resume_search: continue the same stopped or limited request.\n- set_search_budget: record the recruiter's decision on a request's ceiling; propose_search_budget offers an increase on a card ({{totalCredits}} stands for the credits).\n- calibration_round: show an ordered sample of saved people with optional headings. Automatic turns fill the remaining sample, then keep further results in Results (results_only). For requested lists or breakdowns use recruiting_candidates list or subset with show:true.\n- save_search: save profiles this run fetched one by one.\n- import_csv: save the supplied CSV using the exact name header in mapping.name and the email header in mapping.email when present. Names alone suffice. Match candidateRows by csvRowIndex and use each candidateKey for the requested action, including recruiting_shortlist. Check skipped and truncated before claiming full coverage.\n- save_contact: save one supplied person (name, email or LinkedIn link) in this role, or add an address to a saved person; returns their candidateKey. Several people: one call each, in parallel.\n- set_exclusion_sources: people the recruiter says to leave out (a roster file).\nKeep internal costs private. " +
    recovery?.failures.map((failure) => failure.nextStep).join(" "),
  inputSchema: z.toJSONSchema(RecruitingResearchAgentInputSchema, { io: "input" }),
};

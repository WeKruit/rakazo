import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingResearchAgentInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_research",
  description:
    "Manage the role's searches. Start discovery with people_search__agent_run, passing searchTarget. asked is the number the recruiter wants (ten by default for a new role); initialBudget quotes a ceiling the recruiter stated, else null; total:true when they name a role total (\"get me to 25\"). roundAccepted records that the recruiter accepted the current round. The receipt gives activeSearchRunId; people the search returns are saved to the role and graded as they arrive.\nOperations here:\n- resume_search: continue the same stopped or limited request.\n- set_search_budget: record the recruiter's decision on a request's ceiling; propose_search_budget offers an increase on a card ({{totalCredits}} stands for the credits).\n- calibration_round: show an ordered sample of saved people with optional headings. Automatic turns fill the remaining sample, then keep further results in Results (results_only). For requested lists or breakdowns use recruiting_candidates list or subset with show:true.\n- save_search: save profiles this run fetched one by one.\n- import_csv: import a recruiter's list (exact header names; map email when present); rows with a LinkedIn link are read and graded in the background.\n- save_contact: save one person the recruiter names (an email, a LinkedIn link or both) in this role, or add an address to a saved person; returns their candidateKey. Several people: one call each, in parallel.\n- set_exclusion_sources: people the recruiter says to leave out (a roster file).\nKeep internal costs private.",
  inputSchema: z.toJSONSchema(RecruitingResearchAgentInputSchema, { io: "input" }),
};

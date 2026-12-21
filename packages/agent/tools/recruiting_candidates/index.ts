import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RECHECK_SEARCH_GUIDANCE, RecruitingCandidatesToolInputSchema, RECRUITING_PERSON_TABS, RECRUITING_ROLE_PAGES } from "@rakazo/contracts";
import { z } from "zod";

const roleOperations = {
  recheck_outdated: "Refresh all outdated findings in this role. Saved profiles first, search only for missing hard evidence. Check failures and request_state for progress.",
  recheck: "In the role, reread saved profiles. preferencesOnly:true uses saved profiles only. New evidence or missing profiles require search. " + RECHECK_SEARCH_GUIDANCE,
  mail_history: "Stored correspondence with one person in this role.",
};

const reports = z.union(
  RecruitingCandidatesToolInputSchema.options.filter((entry) => !Object.hasOwn(roleOperations, entry.shape.operation.value)),
);

function candidatesContract(accountWide: boolean): ConnectorTool {
  const route = accountWide
    ? "For reassessment, original correspondence or saving people, forward the request to the selected role with open_recruiting_chat."
    : "For supplied people missing from the role, the role lead can save them directly with recruiting_research (import_csv for a CSV, save_contact for an individual). A name and email suffice without LinkedIn or a new search.";
  return {
    name: "recruiting_candidates",
    description:
      "Read the role's and the account's saved people and records, and open pages for the recruiter. " + route + " Operations:\n- list: saved people best-ranked first, with email and its source; brief:true gives everyone one line each; in Kruit, show:true posts an unfiltered role page, leaving out people already shown or turned down.\n- request_state: the role's one live count of found people, who it covers and whether a search is running.\n- resolve: find a named person among CRM contacts and saved people (partial name or exact email) in this role, or across the account's roles (roleIds to narrow); ambiguous lists every match.\n- sources: each person's saved judgment on every requirement with passages and citations, their saved profile and the original rows.\n- subset: post or read a breakdown of people against one criterion.\n- round: the latest or a numbered calibration round, the people it showed and their marks." +
      (accountWide ? "" : Object.entries(roleOperations).map(([name, help]) => `\n- ${name}: ${help}`).join("")) +
      "\n- contacts: the Contacts page's people with personKey, tags and last emailed/replied.\n- directory: the role directory Results and its CRM share.\n- interviews | shortlist | replies | sequences: account reads per role.\n- roles: read role status, filter by title or job URL with query. In Kruit, pass an array of role IDs in show to post their cards.\n- activity: what changed in a window: new people, shortlisted, emailed, replied, per role.\n- today {roleId?, replyCursor?}: what waits in this role, or across roles in Kruit. With nextReplyCursor the count is partial. Pass it as replyCursor in the same scope for more replies only.\n- latest_report: the role's latest published report.\n- open {items:[{roleId,candidateKey,name,tab}]}: posts a card that opens a person at " + RECRUITING_PERSON_TABS.join(", ") + ".\n- open_page {items:[{roleId,page}]}: posts a card that opens a role at " + RECRUITING_ROLE_PAGES.join(", ") + " (candidates opens Results).\nOther paged results carry nextCursor when there are more pages. Totals are only for complete reads.",
    inputSchema: z.toJSONSchema(accountWide ? reports : RecruitingCandidatesToolInputSchema, { io: "input" }),
    readOnly: true,
  };
}

export const tool = candidatesContract(false);
export const accountCandidates = candidatesContract(true);

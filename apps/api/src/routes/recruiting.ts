// @ts-nocheck
import { recruitingRolesRoutes } from "./roles.js";
import { recruitingCandidatesRoutes } from "./candidates.js";
import { recruitingSearchRoutes } from "./search.js";
import { recruitingOutreachRoutes } from "./outreach.js";
import { recruitingMailRoutes } from "./mail.js";
import { recruitingInterviewsRoutes } from "./interviews.js";
import { recruitingCrmRoutes } from "./crm.js";

export function recruitingRoutes(host: any) {
  const parts = {
    ...recruitingRolesRoutes(host),
    ...recruitingCandidatesRoutes(host),
    ...recruitingSearchRoutes(host),
    ...recruitingOutreachRoutes(host),
    ...recruitingMailRoutes(host),
    ...recruitingInterviewsRoutes(host),
    ...recruitingCrmRoutes(host)
  };
  const recruiting = {};
  for (const key of ["globalInboxSummary","globalInbox","inboxReadState","markInboxThread","analyticsPeople","analytics","sequenceDraft","candidateContact","findEmails","accountView","sentPeople","contacts","crmData","crmSyncedRoles","schedulingPlans","saveSchedulingPlan","correspondence","roleCampaign","readSource","readView","listCandidates","workEstimate","chooseLongSearch","overview","roleCandidates","crmSync","fillRoleProfiles","listCandidateSources","setCandidateShortlist","editCriteria","editRequirements","editIdeals","editRoleFacts","idealProfiles","newRole","clientCompany","editClientCompany","restorePreviousCriteria","createRole","bindRole","getWorkspace","reviseRole","archiveRole","interviewOutcomes","today","reminders","focus","clientHandoff","touches","notes","profileActivity","calibrationRound","roundCsv","approveCalibrationRound","listFeedback","searchQuality","listResearch"]) {
    if (parts[key] === undefined) throw new Error(`Missing recruiting procedure: ${key}`);
    recruiting[key] = parts[key];
  }
  return { recruiting };
}

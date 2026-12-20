/**
 * What the recruiter can do on a page, the agent can do in chat, through the same operation
 * (gap board K14, "接口式": one operation that the UI and the agent share). Every procedure in the
 * namespaces below is classified here; `agent-parity.test.ts` fails when a new one is not, or when
 * an entry names an agent tool or operation that does not exist.
 *
 * - `read`: shows stored state; the agent reads the same records through its own read tools.
 * - `{ tool, operation? }`: a write the agent makes with that tool (and operation).
 * - `{ pageOnly }`: a write only a page makes, with the reason it has no chat counterpart.
 * - `{ gap }`: a write the agent cannot make yet, or makes through a second writer. Debt: the
 *   list only shrinks, and closing one replaces it with its tool.
 */
export type AgentParity =
  | "read"
  | { tool: string; operation?: string }
  | { pageOnly: string }
  | { gap: string };

export const PARITY_NAMESPACES = ["recruiting", "routines", "standingChoices"] as const;

export const AGENT_PARITY: Record<string, AgentParity> = {
  "recruiting.inboxReadState": "read",
  "recruiting.markInboxThread": { pageOnly: "the page's own read/unread view state" },
  "recruiting.analytics": "read",
  "recruiting.globalInbox": "read",
  "recruiting.globalInboxSummary": "read",
  "recruiting.analyticsPeople": "read",
  // The page saves the role's one set of emails through the same writes (change_role_emails
  // once sending has started, after the page's confirm).
  "recruiting.sequenceDraft": { tool: "ensure_role_campaign" },
  "recruiting.candidateContact": { tool: "pause_campaign" },
  "recruiting.findEmails": { tool: "find_emails" },
  "recruiting.accountView": "read",
  "recruiting.sentPeople": "read",
  "recruiting.contacts.list": "read",
  "recruiting.contacts.facets": "read",
  "recruiting.contacts.updateTags": { tool: "recruiting_notes", operation: "tag_contacts" },
  "recruiting.profileActivity.list": "read",
  "recruiting.profileActivity.recordView": {
    pageOnly: "records that the recruiter opened a profile",
  },
  "recruiting.crmData": "read",
  "recruiting.crmSyncedRoles": "read",
  "recruiting.schedulingPlans": "read",
  "recruiting.saveSchedulingPlan": { tool: "recruiting_scheduling", operation: "prepare" },
  "recruiting.correspondence": "read",
  "recruiting.roleCampaign": "read",
  "recruiting.calibrationRound": "read",
  "recruiting.roundCsv": "read",
  "recruiting.approveCalibrationRound": { tool: "recruiting_feedback", operation: "approve" },
  "recruiting.listFeedback": "read",
  "recruiting.searchQuality": "read",
  "recruiting.readSource": "read",
  "recruiting.listCandidates": "read",
  "recruiting.readView": "read",
  "recruiting.workEstimate": "read",
  "recruiting.chooseLongSearch": { tool: "email_when_done" },
  "recruiting.overview": "read",
  "recruiting.roleCandidates": "read",
  "recruiting.crmSync": {
    pageOnly: "no page calls it; the CRM pull runs on its own (recruiting-crm-autosync.ts)",
  },
  "recruiting.fillRoleProfiles": { pageOnly: "maintenance backfill with no page caller" },
  "recruiting.listCandidateSources": "read",
  "recruiting.setCandidateShortlist": { tool: "recruiting_shortlist" },
  "recruiting.createRole": { tool: "new_role" },
  // New role button: an empty role chat; Kruit opens the same kind of role with new_role.
  "recruiting.newRole": { tool: "new_role" },
  "recruiting.bindRole": { tool: "recruiting_role", operation: "bind" },
  "recruiting.getWorkspace": "read",
  "recruiting.reviseRole": { tool: "recruiting_role", operation: "revise" },
  "recruiting.archiveRole": { tool: "recruiting_role", operation: "archive" },
  "recruiting.interviewOutcomes.list": "read",
  "recruiting.interviewOutcomes.record": { tool: "recruiting_feedback", operation: "record" },
  "recruiting.today.read": "read",
  "recruiting.today.markHandled": { tool: "recruiting_reminders", operation: "mark_handled" },
  "recruiting.today.clearFailedSend": {
    tool: "recruiting_reminders",
    operation: "clear_failed_send",
  },
  "recruiting.reminders.list": "read",
  "recruiting.reminders.create": { tool: "recruiting_reminders", operation: "create" },
  "recruiting.reminders.update": { tool: "recruiting_reminders", operation: "update" },
  "recruiting.reminders.delete": { tool: "recruiting_reminders", operation: "delete" },
  "recruiting.focus.list": "read",
  "recruiting.focus.set": { tool: "recruiting_reminders", operation: "star" },
  "recruiting.clientHandoff": "read",
  "recruiting.touches.list": "read",
  "recruiting.touches.log": { tool: "recruiting_reminders", operation: "log_contact" },
  "recruiting.touches.summary": "read",
  "recruiting.notes.materials": "read",
  "recruiting.notes.resumeHolders": "read",
  "recruiting.notes.list": "read",
  "recruiting.notes.create": { tool: "recruiting_notes", operation: "create" },
  "recruiting.notes.update": { tool: "recruiting_notes", operation: "update" },
  "recruiting.notes.delete": { tool: "recruiting_notes", operation: "delete" },
  "recruiting.editCriteria": { tool: "recruiting_role", operation: "revise" },
  "recruiting.editIdeals": { tool: "recruiting_role", operation: "revise" },
  "recruiting.editRoleFacts": { tool: "recruiting_role", operation: "revise" },
  "recruiting.clientCompany": "read",
  "recruiting.idealProfiles": "read",
  "recruiting.editClientCompany": { tool: "recruiting_role", operation: "client" },
  "recruiting.editRequirements": { tool: "recruiting_role", operation: "revise" },
  "recruiting.restorePreviousCriteria": { tool: "recruiting_role", operation: "revise" },
  "recruiting.listResearch": "read",
  "routines.list": "read",
  "routines.history": "read",
  "routines.create": { tool: "schedule_create" },
  "routines.update": { tool: "schedule_update" },
  "routines.remove": { tool: "schedule_cancel" },
  "routines.shared": "read",
  "routines.addShared": {
    pageOnly: "adds a routine another member shared; chat has no share list",
  },
  "routines.testRun": { tool: "schedule_update", operation: "runNow" },
  "standingChoices.list": "read",
  "standingChoices.remove": { tool: "standing_choices", operation: "remove" },
  "standingChoices.savePreferences": { tool: "memory" },
};

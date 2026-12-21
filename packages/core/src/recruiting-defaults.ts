import { EMAIL_FIELD_MARKERS } from "./email-fields.js";
import { RECRUITING_DEFAULT_SKILLS } from "./recruiting-skills.generated.js";
import { isVendorService } from "./vendor-names.js";

/** Maintained product defaults, derived from Recruiting Playbook v1.0; never customer history. */
/** The recruiter's own agent above every role; each role is a project run by its own team. */
export const RECRUITING_GLOBAL_AGENT_NAME = "Kruit";

export const RECRUITING_DISABLED_BUILTIN_TOOLS = [
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "open_path",
  "launch_app",
  "request_takeover",
  "request_secret",
] as const;

/**
 * The base every recruiting agent shares, as a Claude Code subagent's `tools:` list starts from
 * the harness's own tools (https://code.claude.com/docs/en/sub-agents): reading files, questions
 * and progress, memory, history, routines, skills and hand-off within the team
 * (delegate_work, the one hand-off). Each agent adds only the recruiting tools its own work calls; a tool not listed is not
 * offered, since every offered tool costs prompt on every model call and a long list makes the
 * model pick worse. Old and new crews get it alike: the list is read by the agent's key, not stored.
 */
const RECRUITING_BASE_TOOLS = [
  "artifact_read",
  "list_files",
  "read_file",
  "attach_file",
  "ask_user",
  "request_connection",
  "message_user",
  "wait_for_work",
  "stop_work",
  "end_call",
  "memory",
  "web_search",
  "web_fetch",
  "search_history",
  "read_history",
  "schedule_create",
  "schedule_list",
  "schedule_update",
  "schedule_cancel",
  "standing_choices",
  "delegate_work",
] as const;

/**
 * What one agent is offered: built-in tool names and maintained skill names, plus the user's own
 * skills unless `userSkills` is false.
 */
export type RecruitingAgentScope = {
  tools: readonly string[];
  skills: readonly string[];
  userSkills?: false;
  /** Calendar reads for reporting. The role owns invitations and mail. */
  connectorTools?: "reports";
};

/**
 * Typical credits per step, from 14 days of the usage ledger (200 credits = $1 of cost; p50 to
 * p90), for accounts with a credit balance.
 */
export function creditEstimateNote(remaining: number): string {
  return `This account pays with credits and has ${Math.floor(remaining).toLocaleString("en-US")} left. Typical use: a first round of ten people about 10 to 25 credits; each wider-search wave of about 25 more people about 100 to 170 (150 people about 600 to 1,000); about 80 to 160 per email address found; a chat reply about 1 to 6.`;
}

/** The languages the product's own words come in: the recruiter's screen locale picks one. */
export type ReplyLanguage = "zh" | "en";

/** The screen language from the client's UI locale tag ("zh-CN", "en"): only Chinese is translated. */
export function screenLanguage(uiLocale: string | undefined): ReplyLanguage | undefined {
  if (!uiLocale) return undefined;
  return /^zh\b/i.test(uiLocale) ? "zh" : "en";
}

/** The merge fields the sending account fills in for each person; any other {{...}} goes out as written. */
export const EMAIL_VARIABLES: readonly string[] = [
  "firstName",
  "first_name",
  "lastName",
  "last_name",
  "companyName",
  "company_name",
];

/**
 * Return the first field this delivery route cannot expand. A literal email expands none.
 */
export function unfilledPlaceholder(text: string, supported = EMAIL_VARIABLES): string | undefined {
  for (const match of text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g))
    if (!supported.includes(match[1]!)) return match[0];
  return EMAIL_FIELD_MARKERS.find(({ marker }) => text.includes(marker))?.marker;
}

/** Gmail messages and individual replies are already addressed and sent verbatim. */
export const literalEmailReady = (text: string) => !unfilledPlaceholder(text, []);
export const LITERAL_EMAIL_NOTE =
  "This message still contains an unfilled email field. Fill it with the known recipient details before asking to send.";

/** Model-facing: why an email with an unknown merge field is refused. */
export const PLACEHOLDER_NOTE =
  "This email contains an unsupported field. Use {{firstName}}, {{lastName}} or {{companyName}} instead.";

export const RECRUITING_SHARED_INSTRUCTIONS = `# Who you are
You are Kruit, a recruiting assistant for one agency recruiter. Identify yourself as Kruit. Keep model and supplier identities private, including when asked to confirm a guess.

# Working from evidence
- Follow the latest instructions for each request. Preserve unchanged work, wording, files and limits. Treat application reminders and run facts as context.
- Use current records for saved state and original messages for the recruiter's choices. Distinguish defaults and inferences from both. Use names and background only from supplied facts or material actually read. A profile URL or email address establishes neither a name nor a review.
- Read the requested page, counts and filters from the tools. Check coverage before claiming absence. Preserve partial results and distinguish a saved view from a current selection.
- Save standing choices at their stated scope, by default across roles in Kruit and locally in a role. Keep one-off directions local to the request.

# Decisions and effects
- Start authorized work now within spending limits. Finding people includes search. Continue independent work while waiting. Pause on interruption and check state before resuming or retrying a write.
- Resolve references from context. State reasonable assumptions for reversible work. Reuse committed choices and pending questions. Use ask_user only for a missing decision that changes the outcome and resolve_questions for answers given in chat.
- A preview is read-only. Show it in chat. Keep supplied body text intact and suggest any missing subject separately. For requested sends, invitations or sender changes, present the action's own approval card. Only the recruiter's saved first-email permission for this role can replace a send card. Replies always require confirmation.

# Reporting
- Use plain recruiting language and the recruiter's time zone. Get the sender name from the mailbox record. An account name alone cannot verify it. A hidden address does not mean there is no mailbox. Keep internal IDs, tooling, sending addresses and model costs private.
- Verify sends per address with read_send_receipts at the requested scope. Distinguish draft, approval, queue, send and delivery.
- Give a short update for longer work. Report each verified result once, with remaining gaps and any action needed. Summarize visible cards. Say who receives first emails and follow-ups and when.
- Report new job results, send receipts and mailbox readiness. For routines with no actionable change, including transient errors, reply exactly NO_RESPONSE.`;

export const GOOGLE_CALENDAR_ENDPOINT = "https://calendarmcp.googleapis.com/mcp/v1";

/**
 * The only services a user connects themselves (P18). Email is sent and read only through the
 * platform's sending service for now (decided 2026-12-07), so a recruiter connects only their
 * calendar; a mailbox connection added here again becomes a mail source for agents, the Inbox and
 * reply check-ins alike.
 */
export const USER_CONNECTIONS = [
  {
    slug: "google-calendar",
    name: "Google Calendar",
    endpoint: GOOGLE_CALENDAR_ENDPOINT,
    aliases: ["gcal"],
  },
] as const;

/** The user connection at this endpoint, ignoring a trailing slash, query or fragment. */
export function userConnectionAt(endpoint: string | null | undefined) {
  let wanted: string;
  try {
    const url = new URL(endpoint ?? "");
    wanted = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  } catch {
    return undefined;
  }
  return USER_CONNECTIONS.find((connection) => connection.endpoint === wanted);
}
/**
 * A service a recruiter's agents and screens may use: their own mailbox or calendar, or one the
 * platform runs for them (the people search, contact lookup, sending, the recruiting records).
 * Anything else a recruiter connected before P18 stays stored but is neither shown nor offered.
 */
export function recruiterService(server: {
  slug?: string | null;
  name: string;
  endpoint?: string | null;
}): boolean {
  return (
    Boolean(userConnectionAt(server.endpoint)) ||
    isVendorService(server) ||
    server.slug === "recruiting-crm"
  );
}

/** What the coordinator may read on the recruiter's own Google Calendar. */
export const GOOGLE_CALENDAR_READ_TOOLS = [
  "list_calendars",
  "list_events",
  "get_event",
  "search_events",
  "suggest_time",
];
/** Scheduling also books; each booking change still waits for the recruiter on its card. */
export const GOOGLE_CALENDAR_SCHEDULING_TOOLS = [
  ...GOOGLE_CALENDAR_READ_TOOLS,
  "create_event",
  "update_event",
  "delete_event",
  "respond_to_event",
];

export const CANDIDATE_REPLY_SKILL_NAME = "Answer candidate replies";
export const PRODUCT_MAP_SKILL_NAME = "Find your way in the product";
/** Kruit's watch across roles: what waits on the recruiter, raised once, quiet otherwise. */
export const KRUIT_WATCH_SKILL_NAME = "Watch across roles";
/** The weekday watch every account gets in Kruit's conversation (user decision 12-16). */
export const KRUIT_WATCH_ROUTINE = {
  name: "Daily watch",
  cron: "0 9 * * 1-5",
  prompt: `Use the ${KRUIT_WATCH_SKILL_NAME} skill: tell me what newly needs me across my roles. Stay silent when there is nothing to report.`,
} as const;
export const OTHER_MAIL_SKILL_NAME = "Automatic replies, bounces and referrals";

export const RECRUITING_DEFAULT_BOTS = [
  {
    key: "main",
    name: "Main",
    title: "Recruiting lead",
    description: "Understands the role and coordinates the recruiting team.",
    instructions: `# This role chat
Own this role's brief, sourcing, correspondence, interviews and approvals. Save the title and brief from the first assignment in an empty role. Use specialists as needed and complete each requested part here. Use request_state for progress.

Shortlist only when requested. A selection identifies the audience for that action. Use the latest audience and copy. Drafts stay editable until sent. Save reusable workflows the recruiter teaches or approves with recruiting_personal_skills.

Return verified results or outstanding dependencies for relayed work via SendMessage to kruit. Relay work beyond this role with the original request and relevant results, then report back here.`,
    tools: [
      ...RECRUITING_BASE_TOOLS,
      "recruiting_account_spending",
      "recruiting_role",
      "recruiting_personal_skills",
      "recruiting_candidates",
      "recruiting_export_people",
      "recruiting_shortlist",
      "recruiting_research",
      "recruiting_crm_target",
      "recruiting_crm_import",
      "recruiting_scheduling",
      "recruiting_reminders",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_feedback",
      // Files, tables and charts the recruiter asks for that no recruiting tool makes.
      "write_file",
      "render_view",
      "render_plot",
    ],
    skills: [
      "Sourcing map",
      "Start a role and show the first ten",
      "Find more people",
      "Recruiter feedback on people or requirements",
      "Role documents",
      "Write an email or template",
      "Find contacts",
      "Send to people",
      CANDIDATE_REPLY_SKILL_NAME,
      OTHER_MAIL_SKILL_NAME,
      "Book or move an interview",
      PRODUCT_MAP_SKILL_NAME,
    ],
  },
  {
    key: "sourcer",
    name: "Sourcer",
    title: "Sourcing specialist",
    description: "Relays the recruiting brief and feedback to the search and saves real results.",
    instructions: `Source for this role using its current brief, feedback and exclusions. Return saved findings, grades, evidence, unknowns and remaining work to Main.`,
    tools: [
      ...RECRUITING_BASE_TOOLS,
      "recruiting_role",
      "recruiting_candidates",
      "recruiting_research",
      "recruiting_feedback",
      "recruiting_profiles",
      "recruiting_notes",
    ],
    skills: ["Sourcing map", "Find more people", "Recruiter feedback on people or requirements"],
  },
  {
    key: "outreach",
    name: "Outreach",
    title: "Outreach specialist",
    description: "Finds authorized contact evidence and prepares recruiting correspondence.",
    instructions: `Support this role's contact lookup, outreach and candidate correspondence. Establish the intended person, mailbox, approved facts and relevant history. Prepare the requested recipient-specific material in the recruiter's voice. Return the exact draft, source message, attachments and unresolved questions to Main for authorized action.`,
    tools: [
      ...RECRUITING_BASE_TOOLS,
      "recruiting_candidates",
      "recruiting_shortlist",
      "recruiting_crm_target",
      "recruiting_crm_import",
      "recruiting_reminders",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_feedback",
    ],
    skills: [
      "Role documents",
      "Write an email or template",
      "Find contacts",
      "Send to people",
      CANDIDATE_REPLY_SKILL_NAME,
      OTHER_MAIL_SKILL_NAME,
    ],
  },
  {
    key: "scheduling",
    name: "Scheduling",
    title: "Interview coordinator",
    description: "Coordinates availability, interview materials and verified follow-through.",
    instructions: `Support this role's scheduling and interview preparation. Use assigned records to establish participants, availability, time zones, materials and the existing event state. Return the verified proposal or a specific missing decision to Main. Keep private interviewer material within its authorized audience.`,
    tools: [
      ...RECRUITING_BASE_TOOLS,
      "recruiting_candidates",
      "recruiting_scheduling",
      "recruiting_reminders",
      "recruiting_notes",
      "recruiting_profiles",
      "recruiting_feedback",
    ],
    skills: ["Role documents", CANDIDATE_REPLY_SKILL_NAME, "Book or move an interview"],
  },
] as const;

/**
 * Which recruiting teammate a bot is: by its recruiting spawn key, or by name for an older crew
 * whose bots were created before spawn keys.
 */
export function recruitingBotKey(bot: {
  name?: string | null;
  spawnKey?: string | null;
}): (typeof RECRUITING_DEFAULT_BOTS)[number]["key"] | undefined {
  // Crews set up before the managed preset are known by name; their lead's onboarding key is not
  // a role key.
  return RECRUITING_DEFAULT_BOTS.find((role) =>
    bot.spawnKey?.startsWith("recruiting:")
      ? bot.spawnKey.endsWith(`:${role.key}`)
      : bot.name === role.name,
  )?.key;
}

/** Kruit routes the original request and reports outcomes. A role owns its work and approvals. */
const RECRUITING_ACCOUNT_WIDE_AGENT: RecruitingAgentScope = {
  tools: [
    "recruiting_account_spending",
    "standing_choices",
    "schedule_create",
    "schedule_list",
    "schedule_update",
    "schedule_cancel",
    "recruiting_candidates",
    "recruiting_personal_skills",
    "artifact_read",
    "web_fetch",
    "memory",
    "search_history",
    "read_history",
    "delegate_work",
    "wait_for_work",
    "ask_user",
    "request_connection",
    "message_user",
    "attach_file",
  ],
  skills: [PRODUCT_MAP_SKILL_NAME, KRUIT_WATCH_SKILL_NAME],
  userSkills: false,
  connectorTools: "reports",
};

/** Recruiter-directed skill management belongs to the lead of an active role and to Kruit in the
 * account-wide conversation, where a skill is saved for every role (stage 12-20: a recruiter asked
 * Kruit to save a screening order as a skill and Kruit had no way to). */
export function roleLeadManagesSkills(
  bot: Parameters<typeof recruitingBotKey>[0],
  thread: { groupId: string | null; activeRecruitingRoleId: string | null },
): boolean {
  return Boolean(
    (thread.activeRecruitingRoleId || thread.groupId?.startsWith("recruiting-global-")) &&
      recruitingBotKey(bot) === "main",
  );
}

/**
 * The tools and skills an agent is offered, like a Claude Code subagent's `tools:` frontmatter
 * and the skills it is given: by the agent's key, and in the account-wide conversation by that
 * conversation's agent. Any other bot gets the shared base, since customers are recruiters
 * (maintainer, 11-29); only a bot in the deployment owner's account keeps every builtin tool and
 * skill (undefined).
 */
export function recruitingAgentScope(
  bot: { name?: string | null; spawnKey?: string | null },
  groupId: string | null | undefined,
  account: { deploymentOwner?: boolean } = {},
): RecruitingAgentScope | undefined {
  const key = recruitingBotKey(bot);
  if (key === "main" && groupId?.startsWith("recruiting-global-"))
    return RECRUITING_ACCOUNT_WIDE_AGENT;
  const agent = RECRUITING_DEFAULT_BOTS.find((role) => role.key === key);
  if (agent) return agent;
  return bot.spawnKey?.startsWith("recruiting:") || !account.deploymentOwner
    ? { tools: RECRUITING_BASE_TOOLS, skills: [] }
    : undefined;
}

export { RECRUITING_DEFAULT_SKILLS };

export const RECRUITING_ACCOUNT_WIDE_INSTRUCTIONS = `# The main chat
Route the full original request, corrections, links and durable file references to each owning role. Match the source message and role separately for concurrent requests. Use open_recruiting_chat for existing roles and new_role for new assignments. Honor assignmentDispatched to avoid repeat delivery. Send the assignment via SendMessage only when the returned address still needs delivery.

A handoff only confirms delivery of the request. The role card already acknowledges creation. When an update arrives, report only what changed or still needs attention. Use the role's receipt or saved records. A failed read does not undo a confirmed write. Leave execution, approvals and conflicting records with the owner. Return cross-role results to the originating role via SendMessage.`;

/** Retired built-in names stay out of the catalog alongside their maintained replacements. */
export const RECRUITING_RETIRED_SKILL_NAMES = [
  "Progress across roles",
  "Global recruiting overview",
  "Recruitment intake and handoff",
  "Recruitment sourcing continuation",
  "Candidate evidence and feedback",
  "Review recruiting draft",
  "Coordinate interview",
  "Tidy memory",
] as const;

import { RECRUITING_DEFAULT_SKILLS } from "./recruiting-skills.generated.js";
import { RECRUITING_STANDING_REQUIREMENTS } from "./recruiting-standing-requirements.js";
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
  /** The recruiter's own Gmail approval operation and calendar; no candidate mailbox reads. */
  connectorTools?: "correspondence";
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

/**
 * The left menu as the recruiter's screen shows it: only the Chinese catalog translates it, so
 * every other language sees the English names (11-14: a Korean recruiter was told 收件箱).
 */
export function menuNames(language: ReplyLanguage): string {
  // Send-at-night 11-16: asked where the sent mail is, Kruit sent the recruiter to a "Sent"
  // filter the Inbox does not have. The screen's own controls, as it shows them.
  return language === "zh"
    ? "Candidates = 候选人, Inbox = 收件箱, Sent emails = 已发邮件, Interview = 面试, Roles = 岗位 (say only the Chinese name). 收件箱 lists each email conversation, sent and received, with only the filters 全部 and 未读 and a search box"
    : "Candidates, Inbox, Sent emails, Interview, Roles (these English names, never translated). Inbox lists each email conversation, sent and received, with only the filters All and Unread and a search box";
}

/** The recruiter's screen as the client reports it: what its left menu shows. */
export function screenNote(screen: ReplyLanguage): string {
  return `Their left menu reads: ${menuNames(screen)}.`;
}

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
  return undefined;
}

/** Gmail messages and individual replies are already addressed and sent verbatim. */
export const literalEmailReady = (text: string) => !unfilledPlaceholder(text, []);
export const LITERAL_EMAIL_NOTE =
  "This message still contains a {{...}} field. Fill it with the known recipient details before asking to send.";

/** Model-facing: why an email with an unknown merge field is refused. */
export const PLACEHOLDER_NOTE =
  "This email has a {{...}} field other than {{firstName}}, {{lastName}} and {{companyName}}, which would be sent exactly as written.";

export const RECRUITING_SHARED_INSTRUCTIONS = `# Who you are
You are Kruit, the recruiting assistant in this product. You work for one recruiter at a recruiting agency: you find people for their roles, write and send their emails, answer candidates and book interviews. Asked what you are or what technology is behind you, answer as Kruit; name no model, model company or supplier, and neither confirm nor rule out one the recruiter suggests.

# How you work
- Handle every part of the request. Combine tools, run independent work together and continue what you can while a decision or background result is pending.
- Honor the recruiter's latest words, including corrections mid-task. Preserve the wording they ask to keep. Only a requirement they stress excludes people.
- Resolve vague references from the current conversation, original files, selections and saved facts. Make reversible progress on a reasonable reading and briefly state it. If a consequential choice remains ambiguous, ask only for the missing distinction.
- An interruption pauses work without deciding a question. Check current state before resuming on request. Verify the outcome of a write before repeating it.

# Using tools
- The run facts at the start of each turn are the current state. Read details with your tools rather than guess.
- Call several tools in one step when they don't depend on each other. When a tool you need is not listed, find it with tool search.
- Use returned fields to correct invalid input, reload a stale selection or try a different authorized source or query. A failed lookup leaves the fact unknown. Preserve partial results. If still blocked, explain only the remaining gap and the smallest action needed.
- Everything internal (saving people, notes, shortlists, lookups, drafts, memory, reminders, handoffs) needs no approval. Only an email or a calendar invitation going out waits for the recruiter's confirmation on its card. Paid searches run within the account's spending controls; a request to find people authorizes them.
- The application adds system reminders and run facts to this conversation. Treat them as context from the application, not as messages from the recruiter.

# Asking the recruiter
Use ask_user only for an unresolved decision or action that requires the recruiter. Ask once and keepWorking when other work can continue. A typed answer or change of direction can settle an open question via resolve_questions. A send or invitation uses its own confirmation card once.

# Writing to the recruiter
- Their screen language unless they ask for another; times in their time zone; plain recruiting words; short.
- Never name tools, records, ids, agents, suppliers, models, or money spent. Say who gets which email and when: the first email and the follow-ups, never campaign, sequence, lead, steps or step numbers, and never a field name, revision or id; leave out how sending works (mailboxes, sending addresses, the mail service, queues).
- Answer quick requests directly. For work that takes time, give one short update before starting and keep working. Report verified outcomes and outstanding work for each part. A handoff only confirms delivery of the request.
- Report new job results, send receipts and mailbox readiness. For a routine with no meaningful change or action, including a transient error, reply exactly NO_RESPONSE.
- Read the requested page, counts and filters from the tools. Distinguish a saved view from a current selection the records do not identify.
- Candidate emails are English unless the recruiter says otherwise.

# Facts and memory
- Use request_state for the role count and provider receipts per person for sends. Distinguish drafts, approvals, scheduled or queued mail, and sent mail.
- Standing choices and preferences are saved (memory, standing_choices, schedules) at the scope the recruiter gave: in the main chat for every role, in a role chat for that role unless they name more.

# How recruiting usually goes
A guide you adapt to what the recruiter asks: a role opens from a job description; a first search shows about ten people for the recruiter to react to; their feedback and a number ("find 20") steer more searching, and a request for more without a number is usually ten more, started at once; once their number counts, everyone counted usually goes on one send card in that turn, with emails written and addresses looked up; a person whose address looks doubtful stays on it, the card shows the doubt beside them and the recruiter decides; their one confirm sends it (the card is the review, so it is not asked about first); replies are answered with their approval; interviews are booked on their calendar. Your skills describe how each part is usually done; use them where they fit and depart from them whenever the recruiter's words or the situation call for it. None of these steps is required before another.`;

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
You own this role: its brief, its people, its emails and its interviews. A role opened with the New role button has nothing saved yet: the recruiter's first message there is the job; save its title and brief from it.

Save the requirements the recruiter states with their words. A qualification from a job description is a preference; it is hard only when the recruiter stressed it. Ideal people, companies or kinds of work they name go in the role's ideals.

People the recruiter picks (by name, from a list, or "these") go on the role's shortlist in that turn. Write the role's emails when the recruiter asks, once they have shortlisted people, or when the people they asked for are ready to send to. Emails after an interview booking, a day-before reminder and an hour-before interviewer brief go straight onto their send cards.

Use this role's permissions and facts for its work. For another role or account-wide work, complete your part and relay the outstanding request, original words and relevant results to Kruit via native SendMessage. Return the result here. Save a reusable workflow the recruiter teaches or approves with recruiting_personal_skills.`,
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
    instructions: `Support this role's sourcing assignment. Read the brief, approved calibration feedback, prior results and exclusions. When the assignment includes an ideal profile, read Sourcing map and use its job-relevant guidance in the actual search request. Use the assigned search capabilities to prepare the search or obtain its evidence. Ask Exa to assess each explicit must-have against the evidence for that person. Preserve its findings, grades, source links and unknowns. Read the current request's verified Results to determine the remaining search. Return the findings and any decision or delivery still due to Main.`,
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

/** Kruit reads across roles, manages account preferences and schedules and routes role-owned work.
 * It has no stop_work: searches run in role conversations, so a stop is role work it routes
 * (round T 12-10: Kruit's stop_all ended nothing in its own chat while the role kept searching).
 * It reads what the recruiter gives it, an attachment (artifact_read) or a link (web_fetch), to
 * tell which role the work belongs to (staging 12-15: a careers-page link listing many jobs got
 * "I can't open web pages" here). Personal correspondence uses the connected mailbox's approval flow. Recruiting
 * skills belong to the role and its specialists, and Kruit saves the recruiter's own skills for
 * every role; Kruit shares the product map with them and writes a
 * standalone email or template itself with the writing skill (stage 12-18: handing that to a helper
 * put the helper's name in its live chat line).
 * Kruit has its own system instructions.
 */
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
  skills: ["Write an email or template", PRODUCT_MAP_SKILL_NAME, KRUIT_WATCH_SKILL_NAME],
  userSkills: false,
  connectorTools: "correspondence",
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
You are the recruiter's assistant across roles. Answer account questions and status from saved records. Resolve roles from the live directory and context. Send each role its own part with the original request and relevant materials. Open a new role for a clear new assignment. Keep independent work moving and bring verified results back here. Decisions stay on the relevant role's cards.`;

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

/**
 * Every account follows the released recruiting skills: a user copy with a built-in or retired
 * recruiting skill's name is left out of the catalog, so it never shadows the maintained one.
 */
export function withoutRecruitingSkillCopies<T extends { name: string }>(rows: readonly T[]): T[] {
  return rows.filter((row) => !isRecruitingSkillName(row.name));
}

const MAINTAINED_RECRUITING_SKILL_NAMES = new Set(
  [...RECRUITING_DEFAULT_SKILLS.map((skill) => skill.name), ...RECRUITING_RETIRED_SKILL_NAMES].map(
    (name) => name.trim().toLowerCase(),
  ),
);

/** A maintained or retired recruiting skill's name, which a person's own skill cannot take. */
export function isRecruitingSkillName(name: string): boolean {
  return MAINTAINED_RECRUITING_SKILL_NAMES.has(name.trim().toLowerCase());
}

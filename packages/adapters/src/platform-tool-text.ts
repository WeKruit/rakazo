import { isOutOfCredits } from "./provider-credits.js";

// A platform service's remote tools as the model sees them (plan step 14e/14f): our own
// description in place of the one its server sends, no parameter text from the server, and a
// failure stated as a fact. The schema's structure (names, types, enums, required) is kept.

/** What each platform source is called in a fact the model reads. */
const SERVICE: Readonly<Record<string, string>> = {
  people_search: "The people search",
  contacts: "The contact lookup",
  mail: "The email service",
};

/** Our descriptions, by source and the operation's stored name. */
const DESCRIPTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  people_search: {
    agent_run:
      "Runs the people search agent. Set requestedPeople to the number needed in this dispatch, honoring the latest recruiter instruction and remaining role target. A dispatch for a new recruiter request carries searchTarget (its asked number and initialBudget, as set_search_target takes them); when the recruiter's message accepts the current calibration round, it carries roundAccepted (summary and their words). Both are saved before the search starts, and a refused save stops the dispatch with its reason. Give it a query that describes who to find; it finds people, grades each one, and skips everyone already in Results. The role automatically receives a completion notice and valid results are saved in Results. Leave a running search with its background worker. Use runId for a requested status read or previousRunId to continue an earlier completed run with a new query. The search uses the existing account authorization and any cumulative budget for this request. effort selects the search depth.",
    web_search_advanced_exa:
      "Searches the web and returns the matching pages with their URL, title and text. The parameters narrow the search: number of results, category, domains, dates and how much text to return. It never adds people to Results.",
    web_search_exa:
      "Searches the web and returns the matching pages with their URL, title and text. It never adds people to Results.",
  },
  mail: {
    get_email:
      "Reads one email from the outreach mailboxes by its id: sender, recipients, subject, body and thread. Does not send anything.",
    list_emails:
      "Lists emails in the outreach mailboxes, newest first, narrowed by the filters given, with each email's id, sender, recipients, subject and time. Does not send anything.",
    reply_to_email:
      "Replies in the same thread to one email in the outreach mailboxes: reply_to_uuid is the id of the email being answered, eaccount the mailbox it reached, with the subject and body of the reply. Sends an email.",
  },
};

/**
 * Our description of a platform service's remote tool, else undefined: the service's other tools
 * are our own (their descriptions, schemas and errors are ours already).
 */
export function remotePlatformToolDescription(
  group: string | undefined,
  operation: string | undefined,
): string | undefined {
  return group && operation ? DESCRIPTIONS[group]?.[operation] : undefined;
}

/** Schema keywords that carry the server's own words rather than structure. */
const PROVIDER_TEXT = new Set(["description", "title", "examples", "$comment"]);

/** The schema's structure without any text its server wrote. */
export function withoutProviderText<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(withoutProviderText) as T;
  if (!schema || typeof schema !== "object") return schema;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (PROVIDER_TEXT.has(key)) continue;
    kept[key] = key === "properties" ? propertiesWithoutText(value) : withoutProviderText(value);
  }
  return kept as T;
}

function propertiesWithoutText(properties: unknown): unknown {
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return properties;
  return Object.fromEntries(
    Object.entries(properties).map(([name, value]) => [name, withoutProviderText(value)]),
  );
}

/** A platform tool's failure as the model reads it; the raw text stays in the stored effect. */
export function platformToolFailure(group: string, raw: string): string {
  const service = SERVICE[group] ?? "The service";
  return isOutOfCredits(raw)
    ? `${service} is out of credits; the call did nothing.`
    : `${service} did not return a successful result.`;
}

/**
 * A refused agent run as the model reads it: the HTTP status and the provider's error code, an
 * identifier from its documented list (such as PREVIOUS_RUN_NOT_COMPLETED), never its prose. Round
 * BL 12-11: a continuation named a run still in progress, the model read only "HTTP 400" and could
 * not tell what to change.
 */
export function peopleSearchRunFailure(body: Record<string, unknown> | undefined): string {
  const error = body?.error;
  const inner = error && typeof error === "object" ? (error as Record<string, unknown>).error : undefined;
  const code = inner && typeof inner === "object" ? (inner as Record<string, unknown>).code : undefined;
  return `The people search returned HTTP ${body?.status}${
    typeof code === "string" && code.length <= 64 ? ` (${code})` : ""
  }.`;
}

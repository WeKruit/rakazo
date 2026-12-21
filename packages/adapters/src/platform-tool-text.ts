import { withNeutralVendorNames } from "@rakazo/core";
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
      "Runs the people search agent. Set requestedPeople to the number needed in this dispatch, honoring the latest recruiter instruction and remaining role target. A dispatch for a new recruiter request carries searchTarget {asked,initialBudget,total?}. Set total:true for a role total and omit it for additional people. initialBudget is null unless the recruiter gave a ceiling, then {totalUsd,currency,currencyExpression?,authorizationQuote,amountExpression}. When the recruiter's message accepts the current calibration round, it carries roundAccepted (summary and their words). Both are saved before the search starts, and a refused save stops the dispatch with its reason. Give it a query that describes who to find; it finds people, grades each one, and skips everyone already in Results. The role automatically receives a completion notice and valid results are saved in Results. A running search collects its own results. Use runId for a requested status read or previousRunId to continue an earlier completed run with a new query. The search uses the existing account authorization and any cumulative budget for this request. effort selects the search depth: low returns up to about twenty-five graded people in one to two minutes; the default automatic tier searches longer and costs more per person. Several searches can run at once.",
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

/** How much of a provider's answer a failed call carries; longer answers are cut and say so. */
const ANSWER_CHARS = 4_000;

/** The provider's own answer, brand-neutral and bounded, as the agent reads it. */
export function providerAnswer(raw: unknown): string {
  const text = typeof raw === "string" ? raw : (JSON.stringify(raw) ?? "");
  const neutral = withNeutralVendorNames(text.trim());
  return neutral.length > ANSWER_CHARS
    ? `${neutral.slice(0, ANSWER_CHARS)} … (${neutral.length - ANSWER_CHARS} more characters)`
    : neutral;
}

/**
 * A platform tool's failure as the model reads it: the service's actual answer, so the agent can
 * act on what came back (development standard 11; user 12-16: never a generic "did not succeed"
 * that leaves the agent nothing to handle). Brand names are replaced; secrets are redacted by
 * the caller.
 */
export function platformToolFailure(group: string, raw: string): string {
  const service = SERVICE[group] ?? "The service";
  const answer = providerAnswer(raw);
  return `${service} returned an error${isOutOfCredits(raw) ? " (out of credits; the call did nothing)" : ""}. ${
    answer ? `Its answer: ${answer}` : "Its answer was empty."
  }`;
}

/** A refused agent run as the model reads it: the HTTP status and the provider's whole answer. */
export function peopleSearchRunFailure(body: Record<string, unknown> | undefined): string {
  const answer = body?.error === undefined ? "" : providerAnswer(body.error);
  return `The people search returned HTTP ${body?.status}.${answer ? ` Its answer: ${answer}` : ""}`;
}

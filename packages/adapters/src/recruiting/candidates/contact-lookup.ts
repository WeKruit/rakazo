import type { ContactSource, EmailNotice, FoundEmail } from "@rakazo/domain/candidates";
import { compareFoundEmails, emailNotice } from "@rakazo/domain/candidates";

export type { ContactSource, EmailNotice, FoundEmail } from "@rakazo/domain/candidates";

import { z } from "zod";
import { describeArgumentError } from "../../connector-safety.js";
import type { EmailOwnerJudge } from "./email-owner.js";
import { judgeEmailOwners } from "./email-owner.js";
import { linkedinPersonKey } from "./profiles.js";
import { CONTACTOUT_LINKEDIN_URL } from "@rakazo/providers/contactout";
import { FULLENRICH_BULK_URL } from "@rakazo/providers/fullenrich";
import { LEADMAGIC_PERSONAL_EMAIL_URL } from "@rakazo/providers/leadmagic";
import { providerAnswer } from "../../platform-tool-text.js";

const TARGETS = ["people", "next_from_role"] as const;
/** People one call looks up; the rest are named in the result for the next call. */
export const LOOKUP_BATCH = 50;
export const ROLE_LOOKUP_LIMIT = 5000;
export const FindEmailsInput = z.strictObject({
  people: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(200),
        linkedin_url: z.string().trim().min(1).max(500),
        company: z.string().trim().max(200).optional(),
        /** An address the person published on their own saved profile; used before any lookup. */
        published_email: z
          .strictObject({ address: z.string().trim().max(320), type: z.enum(["work", "personal"]) })
          .optional(),
      }),
    )
    .min(1)
    .max(500)
    .optional().describe("Selected people with their LinkedIn URLs. Omit next_from_role."),
  next_from_role: z.number().int().min(1).max(ROLE_LOOKUP_LIMIT).optional()
    .describe("First N in this role’s Results. Omit people. Repeat with the same options within this request while more remain."),
  recheck: z.boolean().optional().describe("Repeat prior searches for missing addresses only on an explicit recruiter request."),
  want: z.enum(["work", "personal"]).optional().describe("Only this kind counts as found. Other addresses are retained."),
}).refine((input) => TARGETS.filter((field) => input[field] !== undefined).length === 1,
  "Pass exactly one of people or next_from_role.")
  .meta({
    oneOf: TARGETS.map((field) => ({ required: [field] })),
    description: [
      "Find and save candidate email addresses. Does not send anything. Pass exactly one target.",
      `For selected people, pass people with name, linkedin_url and company if known. Each call handles up to ${LOOKUP_BATCH}. Pass the remaining people in the next call.`,
      `For the first N in this role’s Results, pass next_from_role: N (up to ${ROLE_LOOKUP_LIMIT}). The server selects the next batch in Results order. Follow summary.next_step while summary.not_looked_up remains and the monthly limit allows. Do not page Results yourself.`,
      "With either target, want selects work or personal. Other addresses are kept as other_type_only. Saved matches and earlier source answers are reused across the account. Set recheck only for a recruiter-requested repeat search for missing addresses. Keep the same options across batches of that run. In a new run, omit recheck unless explicitly requested again.",
      "Use published_email only for an address the person published on their own saved profile. It is saved unchecked and avoids paid lookup if it matches.",
      "people lists this batch’s addresses, delivery checks, owner and source attempts. Best address first. Review notice (someone_else, unclear_name, company or risky) before sending. without_linkedin lists role rows missing a profile.",
      "summary.already_looked_up counts skipped people. Read saved contacts in Results. still_looking means a job is running and will report back. unchecked means unconfirmed. over_monthly_limit names unpaid exclusions, with monthly_lookups showing UTC calendar-month usage and limit.",
    ].join(" "),
  });
export type FindEmailsInput = z.infer<typeof FindEmailsInput>;

export function parseFindEmailsInput(args: unknown): FindEmailsInput {
  const input = FindEmailsInput.safeParse(args);
  if (!input.success) throw new Error("Correct the contact lookup input. " + describeArgumentError(input.error));
  return input.data;
}

/** The paid contact sources, in the order they run. Keys are configured by these names. */
export type ContactProvider = "fullenrich" | "contactout" | "leadmagic";
const PROVIDERS: readonly ContactProvider[] = ["fullenrich", "contactout", "leadmagic"];
/**
 * A source as results name it: its place in the order. Results never carry a supplier's name
 * (P13); the receipt is what later lookups read to reuse what a source already did.
 */

const sourceOf = (provider: ContactProvider) => (PROVIDERS.indexOf(provider) + 1) as ContactSource;
const supports = (provider: ContactProvider, want: FindEmailsInput["want"]) =>
  provider !== "leadmagic" || want !== "work";

export function hasUntriedContactSource(searched: ReadonlySet<ContactSource>, want: FindEmailsInput["want"]) {
  return PROVIDERS.some((provider) => supports(provider, want) && !searched.has(sourceOf(provider)));
}
/** What each source did for this person, in the order they ran. */
export type SourceAttempt = {
  source: ContactSource | "saved" | "profile";
  outcome: "found" | "not_found" | "skipped" | "failed" | "pending";
  detail?: string;
  /** A lookup still running: its id, read again by the next ask instead of a new paid lookup. */
  job?: string;
};
export type PersonContacts = {
  name: string;
  linkedin_url: string;
  /** With notice: why the address may be wrong to send to (it is still kept and usable). */
  emails: (FoundEmail & { notice?: EmailNotice })[];
  lookups: SourceAttempt[];
};
export type FindEmailsResult = {
  people: PersonContacts[];
  summary: {
    looked_up: number;
    unchecked?: number;
    found: number;
    verified: number;
    /** People no source was charged for, because every source already searched them before. */
    already_looked_up?: number;
    /** With want: people who have only the other kind of address. */
    other_type_only?: number;
    /** People whose first address carries a notice: it may not reach them, or may not be theirs. */
    with_notice?: number;
    /** People sent to at least one paid source in this call. */
    paid_lookups: number;
    /** People whose lookup is still running; asking again reads the same lookup, unpaid. */
    still_looking?: number;
    /** People past the first {@link LOOKUP_BATCH}, left for the next call. */
    not_looked_up?: number;
    /** Named people past this month's lookups for the account: not looked up, unpaid. */
    over_monthly_limit?: string[];
    /** With over_monthly_limit: new people looked up this calendar month (UTC) and the limit. */
    monthly_lookups?: { used: number; limit: number };
    next_step?: string;
  };
};

export type ContactLookupKeys = Partial<Record<ContactProvider, string>>;
export type ContactLookupOptions = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  keys: ContactLookupKeys;
  signal: AbortSignal;
  /** Emails this account already paid for, by LinkedIn key; reused instead of a new lookup. */
  emails?: ReadonlyMap<string, FoundEmail[]>;
  /** Sources that already found nothing for a person, by LinkedIn key; not charged again. */
  searched?: ReadonlyMap<string, ReadonlySet<ContactSource>>;
  /** Lookups an earlier call left running, by LinkedIn key: read again, never paid again. */
  jobs?: ReadonlyMap<string, string>;
  /** Reads whose mailbox each address is; without it addresses stay unjudged. */
  judge?: EmailOwnerJudge;
  /** The account: a lookup another call of the same account is running is read, not repeated. */
  account?: string;
  /** A background status check can only read existing jobs. */
  pollOnly?: boolean;
  waitMs?: number;
  pollMs?: number;
  /** Longest wait for one provider request; a source that stops answering never holds the run. */
  requestMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const FULLENRICH = FULLENRICH_BULK_URL;
const CONTACTOUT = CONTACTOUT_LINKEDIN_URL;
const LEADMAGIC = LEADMAGIC_PERSONAL_EMAIL_URL;
const EMAIL = z.email();
const SEARCHED_BEFORE = "searched before; nothing found";
const ANSWERED_BEFORE = "searched before; no other kind of address";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

class ProviderError extends Error {}
class RateLimitError extends ProviderError {}

const REQUEST_MS = 30_000;
const NO_ANSWER = "no answer in time";
const SOURCE_DOWN = "source not answering";
const request = (options: ContactLookupOptions, url: string, init: RequestInit = {}) =>
  options.fetch(url, {
    ...init,
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.requestMs ?? REQUEST_MS)]),
  });
const failure = (error: unknown) =>
  error instanceof ProviderError
    ? error.message
    : error instanceof Error && error.name === "TimeoutError"
      ? NO_ANSWER
      : `request failed: ${error instanceof Error ? error.message : String(error)}`;

/**
 * A lookup's answer. Whatever the provider said on a refusal or an answer that is not a JSON
 * object is kept in the failure's detail, so the agent reads what came back (standard 11).
 */
async function json(response: Response) {
  const raw = await response.text().catch(() => "");
  const answer = raw.trim() ? `; its answer: ${providerAnswer(raw)}` : "";
  if (response.status === 402) throw new ProviderError(`no credits left${answer}`);
  if (response.status === 401 || response.status === 403)
    throw new ProviderError(`key refused (HTTP ${response.status})${answer}`);
  if (response.status === 429) {
    const delay = response.headers.get("retry-after");
    throw new RateLimitError(`HTTP 429${delay ? `; Retry-After: ${delay}` : ""}${answer}`);
  }
  if (!response.ok) throw new ProviderError(`HTTP ${response.status}${answer}`);
  let body: unknown;
  try {
    body = raw.trim() ? JSON.parse(raw) : {};
  } catch {}
  const value = record(body);
  if (!value) throw new ProviderError(`answer was not a JSON object${answer}`);
  return value;
}

/** Only an explicit empty result establishes a miss. Invalid entries are not empty lists. */
function sourceResult(
  person: Person,
  source: ContactSource,
  addresses: FoundEmail[],
  empty: boolean,
  body: unknown,
  add: Add,
) {
  let found = false;
  for (const email of addresses) if (add(person, email)) found = true;
  if (found) person.lookups.push({ source, outcome: "found" });
  else if (!addresses.length && empty) person.lookups.push({ source, outcome: "not_found" });
  else person.lookups.push({ source, outcome: "failed", detail: providerAnswer(body) || "missing contact fields" });
  return found;
}

function splitName(name: string) {
  const parts = name
    .replace(/\(.*?\)/g, " ")
    .replace(/\./g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return { firstname: parts[0] ?? name, lastname: parts.slice(1).join(" ") || parts[0] || name };
}

/** Lookups running now in this process, by account and LinkedIn key, so a second ask reads them. */
const running = new Map<string, Promise<string | undefined>>();

/**
 * Finds emails for saved candidates, one source after another, and keeps what each one did.
 * Order follows measured value: the first source returns work and personal emails with its own
 * delivery check; the next two only fill people still without an email. A source that has no
 * key, no credits or fails is recorded and skipped; it never stops the lookup. A person whose
 * first-source lookup is still running is read from that lookup, never paid for again (P18).
 */
export async function findEmails(
  input: FindEmailsInput,
  options: ContactLookupOptions,
): Promise<FindEmailsResult> {
  const sleep = options.sleep ?? defaultSleep;
  const asked = input.people;
  if (!asked) throw new Error("Resolve next_from_role in the role conversation or pass people.");
  const want = input.want;
  const later = asked.slice(LOOKUP_BATCH);
  const people: Person[] = asked.slice(0, LOOKUP_BATCH).map((person) => ({
    name: person.name,
    linkedin_url: person.linkedin_url,
    company: person.company,
    published: person.published_email,
    key: linkedinPersonKey(person.linkedin_url),
    emails: [],
    lookups: [],
  }));
  const charged = new Set<Person>();
  const add = (person: PersonContacts, email: FoundEmail) => {
    const address = email.address.trim().toLowerCase();
    if (!EMAIL.safeParse(address).success) return false;
    if (person.emails.some((saved) => saved.address === address)) return true;
    person.emails.push({
      address,
      type: email.type,
      status: email.status,
      ...(email.origin === "profile" ? { origin: email.origin } : {}),
      ...(email.owner ? { owner: email.owner } : {}),
    });
    return true;
  };
  for (const person of people) {
    if (!person.key)
      person.lookups.push({
        source: "saved",
        outcome: "skipped",
        detail: "no LinkedIn profile link",
      });
    const saved = person.key ? options.emails?.get(person.key) : undefined;
    if (saved?.length) {
      for (const email of saved) add(person, email);
      person.lookups.push({ source: "saved", outcome: "found" });
    }
    if (person.published) {
      const before = person.emails.length;
      add(person, { ...person.published, status: null, origin: "profile" });
      if (person.emails.length > before) person.lookups.push({ source: "profile", outcome: "found" });
    }
  }
  // A source that already searched a person and found nothing is never charged for them again.
  const open = (provider: ContactProvider) =>
    people.filter((person) => {
      if (!person.key || hasRequestedEmail(person.emails, want)) return false;
      // The next sources wait for a first-source lookup still running.
      if (person.lookups.some((lookup) => lookup.outcome === "pending")) return false;
      const source = sourceOf(provider);
      if ((source === 1 && options.jobs?.has(person.key)) || input.recheck || !options.searched?.get(person.key)?.has(source)) return true;
      person.lookups.push(
        person.emails.length
          ? { source, outcome: "skipped", detail: ANSWERED_BEFORE }
          : { source, outcome: "not_found", detail: SEARCHED_BEFORE },
      );
      return false;
    });

  await fullEnrich(open("fullenrich"), { ...options, sleep }, add, charged);
  // A source that stopped answering is skipped for everyone after it.
  for (const provider of ["contactout", "leadmagic"] as const) {
    if (options.pollOnly) break;
    let down = false;
    for (const person of open(provider)) {
      if (!supports(provider, want)) {
        person.lookups.push({ source: 3, outcome: "skipped", detail: "finds personal addresses only" });
        continue;
      }
      if (down) {
        person.lookups.push({
          source: sourceOf(provider),
          outcome: "skipped",
          detail: SOURCE_DOWN,
        });
        continue;
      }
      try {
        await (provider === "contactout" ? contactOut : leadMagic)(person, options, add, charged);
      } catch (error) {
        if (options.signal.aborted) throw error;
        const detail = failure(error);
        person.lookups.push({ source: sourceOf(provider), outcome: "failed", detail });
        down = error instanceof RateLimitError || detail === NO_ANSWER;
      }
    }
  }

  await judgeEmailOwners(options.judge, people, options.signal);
  const output = people.map(({ key: _key, company: _company, published: _published, ...person }) => ({
    ...person,
    // The kind asked for first, then addresses without a doubt, then personal before work.
    emails: person.emails
      .sort((a, b) => Number(b.type === want) - Number(a.type === want) || compareFoundEmails(a, b))
      .map((email) => {
        const notice = emailNotice(email);
        return notice ? { ...email, notice } : email;
      }),
  }));
  return {
    people: output,
    summary: {
      ...lookupSummary(output, want, charged.size),
      ...(later.length
          ? {
              not_looked_up: later.length,
              next_step: `Looked up the first ${LOOKUP_BATCH}; the other ${later.length}, starting with ${later[0]!.name}, are not looked up yet.`,
            }
          : {}),
    },
  };
}

export function hasRequestedEmail(
  emails: readonly { type: string | null }[] | undefined,
  want: FindEmailsInput["want"],
) {
  return emails?.some((email) => !want || email.type === want) ?? false;
}

/** Only a source that actually searched can establish a negative result. */
export function lookupOutcome(person?: PersonContacts, want?: FindEmailsInput["want"]) {
  if (hasRequestedEmail(person?.emails, want)) return "found";
  if (person?.lookups?.some((item) => item.outcome === "pending")) return "still_looking";
  if (person?.lookups?.some((item) => item.outcome === "failed" || item.detail === SOURCE_DOWN))
    return "not_looked_up";
  if (person?.lookups?.some((item) => item.outcome === "not_found")) return "none_found";
  return "not_looked_up";
}

/** The page, the original call and its delayed result all use the same count. */
export function lookupSummary(output: PersonContacts[], want: FindEmailsInput["want"], paid: number) {
  const has = (person: PersonContacts) => hasRequestedEmail(person.emails, want);
  const withNotice = output.filter((person) => person.emails[0]?.notice).length;
  const skipped = output.filter(
    (person) =>
      !person.emails.length &&
      person.lookups.some((lookup) => lookup.detail === SEARCHED_BEFORE) &&
      person.lookups.every(
        (lookup) => lookup.detail === SEARCHED_BEFORE || lookup.outcome === "skipped",
      ),
  ).length;
  const looking = output.filter(
    (person) =>
      !has(person) && person.lookups.some((lookup) => lookup.outcome === "pending"),
  ).length;
  const unchecked = output.filter((person) => lookupOutcome(person, want) === "not_looked_up").length;
  const otherTypeOnly = want
    ? output.filter((person) => person.emails.length && !has(person)).length
    : 0;
  return {
      looked_up: output.length - unchecked,
      ...(unchecked ? { unchecked } : {}),
      found: output.filter(has).length,
      verified: output.filter((person) =>
        person.emails.some(
          (email) => email.status === "DELIVERABLE" && (!want || email.type === want),
        ),
      ).length,
      ...(otherTypeOnly ? { other_type_only: otherTypeOnly } : {}),
      ...(withNotice ? { with_notice: withNotice } : {}),
      ...(skipped ? { already_looked_up: skipped } : {}),
      paid_lookups: paid,
      ...(looking ? { still_looking: looking } : {}),
  };
}

type Add = (person: PersonContacts, email: FoundEmail) => boolean;
type Person = PersonContacts & {
  key: string | null;
  company?: string;
  published?: { address: string; type: "work" | "personal" };
};
/**
 * The first source: one bulk lookup for everyone it has not searched yet. A person a lookup is
 * still running for (left by an earlier call, or running in another call now) is read from that
 * lookup instead; only people without one start a new, paid lookup.
 */
async function fullEnrich(
  people: Person[],
  options: ContactLookupOptions & { sleep: NonNullable<ContactLookupOptions["sleep"]> },
  add: Add,
  charged: Set<Person>,
) {
  if (!people.length) return;
  const mark = (
    group: Person[],
    outcome: SourceAttempt["outcome"],
    detail?: string,
    job?: string,
  ) => {
    for (const person of group)
      person.lookups.push({
        source: 1,
        outcome,
        ...(detail ? { detail } : {}),
        ...(job ? { job } : {}),
      });
  };
  const key = options.keys.fullenrich;
  if (!key) return mark(people, "skipped", "not configured");
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const runningKey = (person: Person) =>
    options.account === undefined ? undefined : `${options.account}\u0000${person.key}`;
  const jobs = new Map<string, Person[]>();
  const fresh: Person[] = [];
  for (const person of people) {
    const at = runningKey(person);
    // A lookup another call is starting now counts as soon as it is sent, before its id is back.
    const starting = at ? running.get(at) : undefined;
    const job = (starting && (await starting)) || options.jobs?.get(person.key!);
    if (job) jobs.set(job, [...(jobs.get(job) ?? []), person]);
    else if (starting) mark([person], "failed", "concurrent lookup returned no job id");
    else if (!options.pollOnly) fresh.push(person);
  }
  const started: string[] = [];
  let sent: (id: string | undefined) => void = () => undefined;
  const posted = new Promise<string | undefined>((resolve) => {
    sent = resolve;
  });
  for (const person of fresh) {
    const at = runningKey(person);
    if (at && !running.has(at)) {
      running.set(at, posted);
      started.push(at);
    }
  }
  try {
    if (fresh.length) {
      try {
        const body = await json(
          await request(options, FULLENRICH, {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "contact lookup",
              datas: fresh.map((person) => ({
                ...splitName(person.name),
                linkedin_url: person.linkedin_url,
                ...(person.company ? { company_name: person.company } : {}),
                enrich_fields: ["contact.emails", "contact.personal_emails"],
                // Rows are matched back by person, so a later call can read the same lookup.
                custom: { person: person.key },
              })),
            }),
          }),
        );
        const id = text(body?.enrichment_id);
        sent(id || undefined);
        if (!id)
          mark(fresh, "failed", `no lookup id returned; its answer: ${providerAnswer(body)}`);
        else {
          for (const person of fresh) charged.add(person);
          jobs.set(id, [...(jobs.get(id) ?? []), ...fresh]);
        }
      } catch (error) {
        sent(undefined);
        if (options.signal.aborted) throw error;
        mark(fresh, "failed", failure(error));
      }
    }
    await Promise.all(
      [...jobs].map(([id, group]) => readBulk(id, group, headers, options, add, mark, charged)),
    );
  } finally {
    sent(undefined);
    for (const at of started) if (running.get(at) === posted) running.delete(at);
  }
}

/** Waits for one bulk lookup and records, per person, what it found or that it is still running. */
async function readBulk(
  id: string,
  people: Person[],
  headers: Record<string, string>,
  options: ContactLookupOptions & { sleep: NonNullable<ContactLookupOptions["sleep"]> },
  add: Add,
  mark: (group: Person[], outcome: SourceAttempt["outcome"], detail?: string, job?: string) => void,
  charged: Set<Person>,
) {
  try {
    const deadline = Date.now() + (options.waitMs ?? 240_000);
    let body: Record<string, unknown> | undefined;
    for (;;) {
      await options.sleep(options.pollMs ?? 5_000, options.signal);
      try {
        const response = await request(options, `${FULLENRICH}/${encodeURIComponent(id)}`, {
          headers,
        });
        if (response.status === 408 || response.status === 429 || response.status >= 500)
          return mark(people, "pending", `HTTP ${response.status}`, id);
        body = await json(response);
      } catch (error) {
        // One slow status check is retried on the next poll; the lookup is already paid for.
        if (options.signal.aborted || error instanceof ProviderError) throw error;
        if (options.pollOnly || Date.now() >= deadline)
          return mark(people, "pending", NO_ANSWER, id);
        continue;
      }
      const status = text(body?.status);
      if ((status !== "CREATED" && status !== "IN_PROGRESS") || Date.now() >= deadline) break;
    }
    const status = text(body?.status);
    // A positive bulk total cannot be apportioned to individual people.
    if (
      (status === "FINISHED" && record(body?.cost)?.credits === 0) ||
      status === "CREDITS_INSUFFICIENT" ||
      status === "RATE_LIMIT"
    )
      for (const person of people) charged.delete(person);
    if (status !== "FINISHED")
      return status === "CREATED" || status === "IN_PROGRESS"
        ? mark(people, "pending", status, id)
        : mark(people, "failed", status || "no result");
    const rows = new Map<string, Record<string, unknown> | undefined>();
    for (const row of Array.isArray(body?.datas) ? body.datas : []) {
      const entry = record(row);
      rows.set(text(record(entry?.custom)?.person), record(entry?.contact));
    }
    for (const person of people) {
      const contact = rows.get(person.key!);
      if (!contact) {
        mark([person], "failed", "the lookup returned no contact for this person");
        continue;
      }
      const addresses: FoundEmail[] = [];
      for (const [field, type] of [
        ["emails", "work"],
        ["personal_emails", "personal"],
      ] as const)
        for (const item of Array.isArray(contact[field]) ? contact[field] : []) {
          const value = record(item);
          addresses.push({
            address: text(value?.email),
            type,
            status: text(value?.status) || null,
          });
        }
      if (contact.most_probable_email != null)
        addresses.push({
          address: text(contact.most_probable_email),
          type: "work",
          status: text(contact.most_probable_email_status) || null,
        });
      sourceResult(
        person,
        1,
        addresses,
        emptyLists(contact.emails, contact.personal_emails),
        contact,
        add,
      );
    }
  } catch (error) {
    if (options.signal.aborted) throw error;
    mark(people, "failed", failure(error));
  }
}

function emptyLists(...fields: unknown[]) {
  return (
    fields.some(Array.isArray) &&
    fields.every((field) => field === undefined || (Array.isArray(field) && !field.length))
  );
}

async function contactOut(
  person: Person,
  options: ContactLookupOptions,
  add: Add,
  charged: Set<Person>,
) {
  const key = options.keys.contactout;
  if (!key) {
    person.lookups.push({ source: 2, outcome: "skipped", detail: "not configured" });
    return;
  }
  const url = new URL(CONTACTOUT);
  url.searchParams.set("profile", person.linkedin_url);
  url.searchParams.set("include_phone", "false");
  const response = await request(options, url.href, {
    headers: { token: key, authorization: "basic" },
  });
  if (response.status === 404) {
    person.lookups.push({ source: 2, outcome: "not_found" });
    return;
  }
  const body = await json(response);
  const profile = record(body.profile);
  const checks = record(profile?.work_email_status) ?? {};
  const addresses: FoundEmail[] = [];
  for (const address of Array.isArray(profile?.personal_email) ? profile.personal_email : [])
    addresses.push({ address: text(address), type: "personal", status: null });
  for (const address of Array.isArray(profile?.work_email) ? profile.work_email : [])
    addresses.push({
      address: text(address),
      type: "work",
      status: text(checks[text(address)]) || null,
    });
  if (
    sourceResult(
      person,
      2,
      addresses,
      emptyLists(profile?.personal_email, profile?.work_email),
      body,
      add,
    )
  )
    charged.add(person);
}

async function leadMagic(
  person: Person,
  options: ContactLookupOptions,
  add: Add,
  charged: Set<Person>,
) {
  const key = options.keys.leadmagic;
  if (!key) {
    person.lookups.push({ source: 3, outcome: "skipped", detail: "not configured" });
    return;
  }
  const body = await json(
    await request(options, LEADMAGIC, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ profile_url: person.linkedin_url }),
    }),
  );
  const values: unknown[] = Array.isArray(body.personal_emails) ? [...body.personal_emails] : [];
  if (body.first_personal_email != null) values.unshift(body.first_personal_email);
  const empty =
    emptyLists(body.personal_emails) ||
    (body.personal_emails === undefined &&
      (body.first_personal_email === null ||
        body.message === "No personal email found for this contact."));
  const found = sourceResult(
    person,
    3,
    values.map((address) => ({ address: text(address), type: "personal", status: null })),
    empty && (body.credits_consumed === undefined || body.credits_consumed === 0),
    body,
    add,
  );
  if (typeof body.credits_consumed === "number" ? body.credits_consumed > 0 : found)
    charged.add(person);
}

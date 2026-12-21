import { IsolationError, type PrismaClient } from "@rakazo/db";
import {
  type EmailPersonFields,
  literalEmailReady,
  LITERAL_EMAIL_NOTE,
  PLACEHOLDER_NOTE,
  unfilledPlaceholder,
} from "@rakazo/core";
import { z } from "zod";
import {
  asPerson,
  bodyHtml,
  ChangeRoleEmailsInput,
  type Copy,
  Email,
  emailFor,
  type FirstEmail,
  fillFor,
  type InstantlyRest,
  isTemplated,
  liveSteps,
  type Person,
  SendTestEmailInput,
} from "./instantly-native-writes.js";
import { writeOutcomeUnknown } from "./send-outcome.js";
import { outreachStops } from "./outreach-stops.js";
import { requireInternalRecipients } from "./stage-delivery.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";
import { daysBeforeSteps } from "./instantly-step-delays.js";

/**
 * A test of the role's saved emails, sent to the recruiter from the role's own sending mailbox
 * with the provider's test send (POST /api/v2/emails/test: a preview that creates nothing in a
 * campaign or the unibox). The role's emails, people and sending are not touched, the way the
 * recruiter's own Instantly agent sent previews (thread "Fix email sending to match Grokbot",
 * 12-16). The card shows the exact emails and the send uses the emails the card stored.
 */
const TestEmail = z.strictObject({
  step: z.number().int().min(1).max(10),
  subject: z.string().min(1).max(600).refine(literalEmailReady, LITERAL_EMAIL_NOTE),
  html: z.string().min(1).max(60_000).refine(literalEmailReady, LITERAL_EMAIL_NOTE),
});
/** What the card confirms: the tool's input with the exact emails it showed and the sender. */
const testRequest = () =>
  SendTestEmailInput.extend({
    test: z.strictObject({
      from: Email,
      senderId: z.string().min(1).optional(),
      emails: z.array(TestEmail).min(1).max(10),
    }),
  });
type TestRequest = z.output<ReturnType<typeof testRequest>>;

const TEST_LABEL = "[Test]";
const hasTestLabel = (subject: string) => subject.toLowerCase().startsWith(TEST_LABEL.toLowerCase());

export type InstantlyTestDisplay = {
  /** The sending address: what the send uses and is authorized against. */
  from: string;
  /** That address's own sender name, as this account's records hold it; absent when unknown. */
  fromName?: string;
  to: string[];
  /** A test numbers its emails by the role's step; an interviewer email has none. */
  emails: { step?: number; subject: string; body: string }[];
};

/**
 * The role's emails as one person (or the fields as written) would get them. `campaign` is the
 * role's campaign as the provider or get_campaign returns it; a first step that reads each
 * person's own email takes the text from the role's saved record.
 */
/**
 * The role's saved emails as text, in order, as a read of the role returns them: the agent reads
 * back what is saved before it changes or tests it (gate 12-17: "I couldn't read the saved wording
 * back", and a requested change was tested on the old text).
 */
export function savedRoleEmails(
  campaign: Record<string, unknown>,
  binding: Copy,
): { subject: string; body: string; daysAfter?: number }[] {
  const steps = liveSteps(campaign);
  const waits = daysBeforeSteps(steps);
  return steps.flatMap((step, index) => {
    if (index === 0 && isTemplated(campaign))
      return binding?.roleEmail ? [{ subject: binding.roleEmail.subject, body: binding.roleEmail.body }] : [];
    const variants = (step.variants ?? []) as { subject?: unknown; body?: unknown; v_disabled?: boolean }[];
    const found = variants.find((entry) => !entry.v_disabled) ?? variants[0];
    const body = typeof found?.body === "string" ? htmlToPlainText(found.body).trim() : "";
    if (!body) return [];
    return [
      {
        subject: typeof found?.subject === "string" ? found.subject : "",
        body,
        ...(index ? { daysAfter: waits[index]! } : {}),
      },
    ];
  });
}

export function composeTestEmails(input: {
  campaign: Record<string, unknown> | undefined;
  binding: Copy;
  person?: Person;
  steps?: number[];
  /** Emails not saved on the role yet: tested as written instead of the saved ones. */
  drafts?: { subject: string; body: string }[];
}): z.output<typeof TestEmail>[] {
  const all = input.drafts ? [] : liveSteps(input.campaign ?? {});
  const count = input.drafts?.length ?? all.length;
  const wanted = input.steps?.length
    ? input.steps
    : input.drafts
      ? input.drafts.map((_, index) => index + 1)
      : [1];
  const variant = (index: number) => {
    const step = all[index];
    const variants = step?.variants as {
      subject?: unknown;
      body?: unknown;
      v_disabled?: boolean;
    }[];
    return variants?.find((entry) => !entry.v_disabled) ?? variants?.[0];
  };
  const fill = (email: FirstEmail) => {
    if (unfilledPlaceholder(email.subject) || unfilledPlaceholder(email.body))
      throw new Error(PLACEHOLDER_NOTE);
    return input.person ? fillFor(email, input.person) : email;
  };
  const emailAt = (number: number): FirstEmail => {
    if (number < 1 || number > count)
      throw new Error(
        `There ${count === 1 ? "is 1 email" : `are ${count} emails`} to test; there is no email ${number}. Nothing was sent.`,
      );
    const draft = input.drafts?.[number - 1];
    if (draft) return fill({ subject: draft.subject, body: bodyHtml(draft.body) });
    if (number === 1 && isTemplated(input.campaign)) {
      const own = input.person ? emailFor(input.binding, input.person) : input.binding?.roleEmail;
      if (!own) throw new Error("The role's first email is not saved yet. Nothing was sent.");
      return { subject: own.subject, body: bodyHtml(own.body) };
    }
    const found = variant(number - 1);
    const subject = typeof found?.subject === "string" ? found.subject : "";
    const body = typeof found?.body === "string" ? found.body : "";
    if (!htmlToPlainText(body).trim())
      throw new Error(`Email ${number} of the role has no text saved. Nothing was sent.`);
    return fill({ subject, body });
  };
  const first = wanted.some((number) => number > 1) ? emailAt(1).subject.trim() : "";
  const threadSubject = hasTestLabel(first) ? first.slice(TEST_LABEL.length).trimStart() : first;
  return wanted.map((number) => {
    const email = emailAt(number);
    // A follow-up has no subject of its own: it goes in the first email's thread.
    const subject = email.subject.trim() || `Re: ${threadSubject}`.trimEnd();
    return { step: number, subject: hasTestLabel(subject) ? subject : `${TEST_LABEL} ${subject}`, html: email.body };
  });
}

/** The person a test is filled in for: someone in the role's list, by the provider's record. */
export function testPerson(
  email: string | undefined,
  leads: Record<string, unknown>[],
  staged: Record<string, Person> | undefined,
): Person | undefined {
  if (!email) return undefined;
  const key = email.trim().toLowerCase();
  const lead = leads.find((entry) => String(entry.email ?? "").toLowerCase() === key);
  const person = lead ? asPerson(lead)[0] : staged?.[key];
  if (!person)
    throw new Error(
      `${email} is not in this role's sending list, so the test cannot read as theirs. Nothing was sent.`,
    );
  return person;
}

/**
 * Whose details fill a test sent without as_person, the way a real send fills each person's: the
 * first person in the role's sending list with a first name, else the recruiter the test goes to
 * (user 12-17: a test still read "Hi {{firstName}}"). A field nobody has is left blank, as a real
 * send leaves it.
 */
export function sampleTestPerson(
  leads: Record<string, unknown>[],
  staged: Record<string, Person> | undefined,
  recruiter: { email: string; name?: string | null },
): Person {
  const named = (person: Person | undefined) => Boolean(person?.first_name?.trim());
  const lead = leads.flatMap((entry) => asPerson(entry)).find(named);
  if (lead) return lead;
  const waiting = Object.values(staged ?? {}).find(named);
  if (waiting) return waiting;
  const [first, ...rest] = (recruiter.name ?? "").trim().split(/\s+/).filter(Boolean);
  return {
    email: recruiter.email,
    ...(first ? { first_name: first } : {}),
    ...(rest.length ? { last_name: rest.join(" ") } : {}),
  };
}

/** Provider leads and staged drafts can outlive a role decision. */
export async function eligiblePreviewPeople(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  roleId: string,
  leads: Record<string, unknown>[],
  staged: Record<string, Person> | undefined,
) {
  const emails = [...leads, ...Object.values(staged ?? {})].flatMap((person) =>
    typeof person.email === "string" ? [person.email] : [],
  );
  const stops = await outreachStops(prisma, owner, roleId, emails);
  const eligible = (email: unknown) => typeof email === "string" && !stops.has(email.trim().toLowerCase());
  return {
    leads: leads.filter((lead) => eligible(lead.email)),
    staged: Object.fromEntries(Object.entries(staged ?? {}).filter(([, person]) => eligible(person.email))),
  };
}

/**
 * The person the role's page shows its emails filled in for, picked the way a test picks one
 * (sampleTestPerson): the first person on the role's sending list with a first name, else a
 * staged one. With neither, no fields: the page shows where each name goes. Only the fields an
 * email fills in; never an address.
 */
export async function rolePreviewPerson(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  roleId: string,
  rest: InstantlyRest,
  binding: { campaignId: string; staged?: Record<string, Person> },
): Promise<EmailPersonFields> {
  const listed = await rest("POST", "/leads/list", { campaign: binding.campaignId, limit: 10 });
  const leads = (Array.isArray(listed?.items) ? listed.items : []) as Record<string, unknown>[];
  const eligible = await eligiblePreviewPeople(prisma, owner, roleId, leads, binding.staged);
  const person = sampleTestPerson(eligible.leads, eligible.staged, { email: "" });
  return Object.fromEntries(
    (["first_name", "last_name", "company_name"] as const).flatMap((key) =>
      typeof person[key] === "string" && person[key] ? [[key, person[key]]] : [],
    ),
  );
}

/**
 * The sender name of exactly this sending address, from this account's own records: its confirmed
 * sender, else the mailbox assigned to it. Never the recruiter's own name, and no provider read.
 */
export async function sendingAddressName(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox" | "sendingMailboxAssignment">,
  owner: { spaceId: string; userId: string },
  address: string,
): Promise<string | undefined> {
  const email = address.trim().toLowerCase();
  const sender = await prisma.recruitingSendingMailbox.findFirst({
    where: { userId: owner.userId, spaceId: owner.spaceId, email },
    select: { displayName: true },
  });
  if (sender?.displayName.trim()) return sender.displayName.trim();
  const assigned = await prisma.sendingMailboxAssignment.findFirst({
    where: { userId: owner.userId, email },
    select: { displayName: true },
  });
  return assigned?.displayName.trim() || undefined;
}

export const testEmailDisplay = (request: TestRequest, fromName?: string): InstantlyTestDisplay => ({
  from: request.test.from,
  ...(fromName ? { fromName } : {}),
  to: request.to,
  emails: request.test.emails.map((email) => ({
    step: email.step,
    subject: email.subject,
    body: htmlToPlainText(email.html),
  })),
});

/** The confirmed request: the card's emails, checked again for the stage recipient rule. */
export function confirmedTestRequest(args: unknown) {
  const parsed = testRequest().safeParse(args);
  if (!parsed.success)
    throw new Error("A test email is sent only from its confirmation card. Nothing was sent.");
  requireInternalRecipients(parsed.data.to);
  return parsed.data;
}

/** The provider has no test inbox to read back. Preserve what was accepted before the failure. */
export class TestEmailDispatchError extends Error {
  constructor(readonly receipt: {
    from: string;
    to: string[];
    sent: InstantlyTestDisplay["emails"];
    unknown: InstantlyTestDisplay["emails"];
    notSent: InstantlyTestDisplay["emails"];
  }, cause: unknown) {
    const accepted = receipt.sent.map(({ step }) => step).join(", ") || "none";
    const missing = receipt.notSent.map(({ step }) => step).join(", ") || "none";
    super(`Test steps accepted by the provider: ${accepted}. Unconfirmed: ${receipt.unknown[0]?.step ?? "none"}. Not sent: ${missing}.`, { cause });
  }
}

/** Recheck after the live mailbox read and between steps. A new default never changes the card. */
export async function requireTestEmailScope(
  prisma: Pick<PrismaClient, "run" | "recruitingSendingMailbox">,
  context: { userId: string; spaceId: string; runId?: string },
  mcpServerId: string,
  shared: boolean,
  args: unknown,
) {
  const { role_id, test } = confirmedTestRequest(args);
  const owner = { userId: context.userId, spaceId: context.spaceId };
  if (role_id) {
    const run = context.runId && await prisma.run.findFirst({
      where: {
        id: context.runId,
        ...owner,
        thread: { activeRecruitingRole: { id: role_id, ...owner, archivedAt: null } },
      },
      select: { id: true },
    });
    if (!run) throw new IsolationError("The approved role is no longer active in this conversation.");
  }
  // A private campaign can use its connected mailbox without an account sender record.
  if (!shared && !test.senderId) return;
  const sender = await prisma.recruitingSendingMailbox.findFirst({
    where: {
      ...owner,
      mcpServerId,
      email: { equals: test.from, mode: "insensitive" },
      ...(test.senderId ? { id: test.senderId } : {}),
    },
    select: { id: true },
  });
  if (!sender) throw new IsolationError("The approved sending mailbox is no longer assigned to this account.");
}

/** Sends the confirmed test emails, one provider test send each, from the role's mailbox. */
export async function sendTestEmails(
  rest: InstantlyRest,
  args: unknown,
  ready: (rest: InstantlyRest, from: string) => Promise<unknown>,
) {
  const request = confirmedTestRequest(args);
  await ready(rest, request.test.from);
  const { from, to, emails } = testEmailDisplay(request);
  const steps = emails.map(email => ({ ...email, body: email.body.trim() }));
  for (const [index, email] of request.test.emails.entries()) {
    try {
      await rest("POST", "/emails/test", {
        eaccount: from,
        to_address_email_list: to.join(","),
        subject: email.subject,
        body: { html: email.html },
      });
    } catch (error) {
      const unknown = !(error instanceof IsolationError) && writeOutcomeUnknown(error);
      throw new TestEmailDispatchError({
        from, to, sent: steps.slice(0, index),
        unknown: unknown ? steps.slice(index, index + 1) : [],
        notSent: steps.slice(unknown ? index + 1 : index),
      }, error);
    }
  }
  return {
    sent: steps, from, to,
    state: `The provider accepted the test for ${to.join(", ")} from ${from}. The role's campaign did not change.`,
  };
}

/** The card's request for a test: the tool input plus the exact emails and the sending mailbox. */
export function testEmailRequest(
  args: Record<string, unknown>,
  from: string,
  emails: z.output<typeof TestEmail>[],
  senderId?: string,
) {
  const input = SendTestEmailInput.parse(args);
  requireInternalRecipients(input.to);
  return testRequest().parse({ ...input, test: { from, emails, ...(senderId ? { senderId } : {}) } });
}

export type InstantlyEmailChangeDisplay = {
  emails: { step: number; daysAfter: number | null; subject: string; body: string }[];
  /** Only these people's own email changes; everyone else keeps the role's. */
  for?: string[];
};

/** The change_role_emails card: every one of the role's new emails, as it will be sent. */
export function roleEmailChangeDisplay(args: Record<string, unknown>): InstantlyEmailChangeDisplay {
  const { steps, recipients, step_number } = ChangeRoleEmailsInput.parse(args);
  const own = recipients && step_number;
  return {
    ...(own ? { for: recipients } : {}),
    emails: steps.map((step, index) => ({
      step: own ? step_number : index + 1,
      daysAfter: own ? null : index ? step.delay_days : null,
      subject: step.subject,
      body: step.body,
    })),
  };
}

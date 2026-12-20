import type { PrismaClient } from "@rakazo/db";
import type {
  FirstEmail,
  InstantlyRest,
  Person,
  RoleBinding,
} from "./instantly-native-writes.js";
import {
  allLeads,
  askAbout,
  bodyHtml,
  fillFor,
  inlineHtml,
  label,
  liveSteps,
  matchRecipient,
  missingFields,
  nameFrom,
  saveBinding,
  stagedPeople,
  variablesOf,
} from "./instantly-native-writes.js";
import { recipientParts } from "./named-address.js";
import { htmlToPlainText } from "./web/keyless-http-web.js";

/**
 * Each person's own follow-ups. A recruiter changes a later email for only some people ("add a
 * line to Ethan's and Ada's follow-up"); the role keeps one sequence (one set per role), and the
 * step they changed reads a lead custom variable, the way a one-person first email does
 * (POST /leads/add and PATCH /leads/{id} `custom_variables`; {{name}} in a body:
 * https://developer.instantly.ai/api-reference/lead/patch-lead). Every lead then holds that step's
 * body: their own, or the role's filled in for them. A step the role sends with no subject stays a
 * reply in the first email's thread; a step with its own subject reads each lead's subject too, so
 * someone with their own first email gets follow-up subjects that match it (op-set 12-20: Leo's
 * follow-ups kept "Seattle (hybrid)" under a remote first email).
 */
type Copy = Pick<RoleBinding, "roleSteps" | "ownSteps"> | null | undefined;

/** The lead variable that holds email `position` (2 is the first follow-up). */
const bodyVariable = (position: number) => `rk_body_${position}`;
const templateBody = (position: number) =>
  `<p>{{${bodyVariable(position)}}}</p>`;
const subjectVariable = (position: number) => `rk_subject_${position}`;
const templateSubject = (position: number) => `{{${subjectVariable(position)}}}`;
/** A step's subject as this person gets it: their own when they gave one, else the role's. */
const subjectFor = (email: FirstEmail | undefined, role: { subject: string } | undefined) =>
  email?.subject.trim() ? email.subject : (role?.subject ?? "");

/** The positions whose step reads each lead's own body. */
export const followUpPositions = (copy: Copy) =>
  Object.keys(copy?.roleSteps ?? {})
    .map(Number)
    .sort((a, b) => a - b);

/** Email `position` as this person gets it: their own, else the role's with their fields filled. */
export function followUpFor(
  copy: Copy,
  person: Person,
  position: number,
): FirstEmail | undefined {
  const own = copy?.ownSteps?.[person.email.toLowerCase()]?.[String(position)];
  if (own) return own;
  const role = copy?.roleSteps?.[String(position)];
  return role ? fillFor(role, person) : undefined;
}

/** The lead variables for every templated follow-up. */
export function followUpVariables(
  copy: Copy,
  person: Person,
): Record<string, string> {
  return Object.fromEntries(
    followUpPositions(copy).flatMap((position) => {
      const email = followUpFor(copy, person, position);
      const role = copy?.roleSteps?.[String(position)];
      return email
        ? [
            [bodyVariable(position), inlineHtml(email.body)],
            ...(role?.subject.trim()
              ? [[subjectVariable(position), subjectFor(email, fillFor(role, person))]]
              : []),
          ]
        : [];
    }),
  );
}

/** The sequence with each templated follow-up reading its lead variable. */
export function withFollowUpTemplates<
  T extends { steps: { variants: unknown[] }[] }[],
>(sequences: T, copy: Copy): T {
  const positions = new Set(followUpPositions(copy));
  if (!positions.size) return sequences;
  return sequences.map((sequence, index) =>
    index
      ? sequence
      : {
          ...sequence,
          steps: sequence.steps.map((step, at) => {
            const role = copy?.roleSteps?.[String(at + 1)];
            return positions.has(at + 1) && role
              ? {
                  ...step,
                  variants: [
                    {
                      subject: role.subject.trim() ? templateSubject(at + 1) : role.subject,
                      body: templateBody(at + 1),
                    },
                  ],
                }
              : step;
          }),
        },
  ) as T;
}

const TEMPLATED = /^<p>\{\{rk_body_(\d+)\}\}<\/p>$/;
/**
 * Follow-ups as a person gets them, or as the role wrote them when no person is given: a
 * templated step shows its text, never the variable (agents read a variable as a blank email).
 */
export function followUpsAs<T extends { body: string; subject?: string }>(
  later: T[],
  copy: Copy,
  person?: Person,
): T[] {
  return later.map((step) => {
    const position = TEMPLATED.exec(step.body)?.[1];
    if (!position) return step;
    const role = copy?.roleSteps?.[position];
    const email = person ? followUpFor(copy, person, Number(position)) : role;
    return email
      ? {
          ...step,
          body: bodyHtml(email.body),
          ...(step.subject === templateSubject(Number(position))
            ? { subject: subjectFor(email, person && role ? fillFor(role, person) : role) }
            : {}),
        }
      : step;
  });
}

/** After a role-wide change, the templated follow-ups take the new role text. */
export function roleStepsFrom(
  copy: Copy,
  steps: { subject: string; body: string }[],
): RoleBinding["roleSteps"] {
  const next = Object.fromEntries(
    followUpPositions(copy).flatMap((position) => {
      const step = steps[position - 1];
      return step
        ? [[String(position), { subject: step.subject, body: step.body }]]
        : [];
    }),
  );
  return Object.keys(next).length ? next : undefined;
}

/**
 * Saves one email as email `position` of only the named people. Changing it for people the role
 * is already sending to waits for the recruiter's confirmation on the change card
 * (change_role_emails with recipients), like any change to emails that are going out (P17).
 */
export async function saveOwnFollowUp(
  prisma: PrismaClient,
  rest: InstantlyRest,
  existing: { row: { id: string }; binding: RoleBinding },
  campaign: Record<string, unknown>,
  input: {
    recipients: string[];
    steps?: { subject: string; body: string }[];
    step_number: number;
  },
  confirmed: boolean,
) {
  const [own, ...more] = input.steps ?? [];
  const position = input.step_number;
  if (!own || more.length)
    throw new Error(
      `With step_number, pass one step: email ${position} as each of them gets it (greeting with {{firstName}}). Nothing was saved.`,
    );
  const { binding } = existing;
  const steps = liveSteps(campaign);
  if (position > steps.length)
    throw new Error(
      `This role has ${steps.length} email(s), so there is no email ${position}. Nothing was saved.`,
    );
  const leads = await allLeads(rest, binding.campaignId);
  const waiting = stagedPeople(binding).filter(
    (person) =>
      !leads.some(
        (lead) => lead.email.toLowerCase() === person.email.toLowerCase(),
      ),
  );
  const chosen: Person[] = [];
  const unmatched: string[] = [];
  for (const entry of input.recipients) {
    const hit = matchRecipient([...leads, ...waiting], entry);
    if (hit) nameFrom(hit, recipientParts(entry).name);
    if (!hit) unmatched.push(entry);
    else if (!chosen.includes(hit)) chosen.push(hit);
  }
  if (unmatched.length) return { unmatched };
  const who = label(chosen);
  if (binding.created !== true)
    throw new Error(
      askAbout(who, "this role's emails were set up outside this product"),
    );
  const unnamed = chosen.filter((person) => missingFields(own, person).length);
  if (unnamed.length)
    throw new Error(
      `No ${missingFields(own, unnamed[0]!).join(" or ")} is known for ${label(unnamed)}; pass each of them as "Full Name <email>" with the name the recruiter gave, then save again. Nothing was saved.`,
    );
  const sending =
    campaign.status === 1 && chosen.some((person) => leads.includes(person));
  if (sending && !confirmed)
    throw new Error(
      `${who} already get this role's emails, so their email ${position} changes after the recruiter confirms it: call change_role_emails with recipients, step_number ${position} and this one step. Nothing was changed.`,
    );
  const step = steps[position - 1]!;
  const variant = (step.variants[0] ?? {}) as {
    subject?: unknown;
    body?: unknown;
  };
  const role = binding.roleSteps?.[String(position)] ?? {
    subject: typeof variant.subject === "string" ? variant.subject : "",
    body: htmlToPlainText(typeof variant.body === "string" ? variant.body : ""),
  };
  const ownSteps = { ...binding.ownSteps };
  for (const person of chosen) {
    const key = person.email.toLowerCase();
    ownSteps[key] = {
      ...ownSteps[key],
      [String(position)]: fillFor(own, person),
    };
  }
  const next: RoleBinding = {
    ...binding,
    roleSteps: { ...binding.roleSteps, [String(position)]: role },
    ownSteps,
  };
  // Every lead holds the step's body before the step reads it, so nobody gets a blank email.
  for (const lead of leads)
    if (lead.id)
      await rest("PATCH", `/leads/${lead.id}`, {
        custom_variables: variablesOf(next, lead),
      });
  await saveBinding(prisma, existing.row.id, next);
  if (variant.body !== templateBody(position)) {
    await rest("PATCH", `/campaigns/${binding.campaignId}`, {
      sequences: withFollowUpTemplates([{ steps }], next),
    });
    const saved = liveSteps(
      await rest("GET", `/campaigns/${binding.campaignId}`),
    )[position - 1];
    if (
      (saved?.variants[0] as { body?: unknown } | undefined)?.body !==
      templateBody(position)
    )
      throw new Error(
        "The mail service did not save the email, and nothing was sent.",
      );
  }
  return {
    campaignId: binding.campaignId,
    ownEmailSavedFor: chosen.map((person) => person.email),
    step: position,
    state: `Saved as only their email ${position}; everyone else keeps the role's. It goes out on the role's schedule, and only if they have not replied. Nothing was sent now.`,
  };
}

/**
 * The provider sequence as agents read it: a templated follow-up shows the role's text, which an
 * agent may copy into a role-wide save (op-set 12-20: a read label was saved as an email body),
 * and ownFollowUps names who has their own version of which email.
 */
export function namedFollowUpSteps(
  sequences: unknown,
  copy: Copy,
): { sequences: unknown; ownFollowUps?: { email: string; emails: number[] }[] } {
  const own = Object.entries(copy?.ownSteps ?? {}).map(([email, steps]) => ({
    email,
    emails: Object.keys(steps).map(Number).sort((a, b) => a - b),
  }));
  if (!Array.isArray(sequences)) return { sequences, ...(own.length ? { ownFollowUps: own } : {}) };
  const named = sequences.map((sequence) => {
    const steps = (sequence as { steps?: unknown[] } | null)?.steps;
    if (!Array.isArray(steps)) return sequence;
    return {
      ...(sequence as object),
      steps: steps.map((step) => {
        const variants = (step as { variants?: unknown[] } | null)?.variants;
        if (!Array.isArray(variants)) return step;
        return {
          ...(step as object),
          variants: variants.map((variant) => {
            const body = (variant as { body?: unknown } | null)?.body;
            const position =
              typeof body === "string" ? TEMPLATED.exec(body)?.[1] : undefined;
            if (!position) return variant;
            const role = copy?.roleSteps?.[position];
            return {
              ...(variant as object),
              ...(role ? { subject: role.subject } : {}),
              body: role
                ? bodyHtml(role.body)
                : `Each person's own email ${position}: the role's text for it is not saved here.`,
            };
          }),
        };
      }),
    };
  });
  return { sequences: named, ...(own.length ? { ownFollowUps: own } : {}) };
}

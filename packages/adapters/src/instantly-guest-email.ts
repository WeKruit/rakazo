import type { AdapterContext } from "@rakazo/adapter-kit";
import { LITERAL_EMAIL_NOTE, literalEmailReady } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { roleInterviewGuest } from "@rakazo/domain/interviews";
import { z } from "zod";
// instantly-native-writes lists this tool and runs it, so nothing here imports its values.
import type { InstantlyRest } from "./instantly-native-writes.js";
import type { InstantlyTestDisplay } from "./instantly-test-email.js";
import { requireInternalRecipients } from "./stage-delivery.js";

/**
 * One email from the role's sending mailbox to guests on the role's booked interview (the
 * interviewers), sent alone with the provider's single send (POST /api/v2/emails/test: it sends
 * from a connected mailbox and creates no campaign lead), so an interviewer never joins the
 * candidates' sequence and gets none of its follow-ups (stage a4e0a084: a brief sent as a campaign
 * email was followed a minute later by the candidates' follow-up). The recruiter chose this
 * channel: the sending mailbox, only guests already on the role's booked interview, each email on
 * its own card (12-16).
 */
const Email = z.email().max(254);
export const InterviewGuestEmailInput = z.strictObject({
  role_id: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe("Recruiting role id; omit inside a role conversation (its linked role is used)."),
  to: z
    .array(Email)
    .min(1)
    .max(5)
    .describe("Guests already on this role's booked interview (not the candidate)."),
  subject: z.string().min(1).max(500).refine(literalEmailReady, LITERAL_EMAIL_NOTE),
  body: z
    .string()
    .min(1)
    .max(20_000)
    .refine(literalEmailReady, LITERAL_EMAIL_NOTE)
    .describe('Plain text: a blank line between paragraphs, "• " to start a bullet.'),
});

const guestRequest = InterviewGuestEmailInput.extend({ from: Email });
type GuestRequest = z.output<typeof guestRequest>;

/** Refuses anyone who is not a guest on one of this role's booked (not cancelled) interviews. */
async function requireInterviewGuests(
  prisma: Pick<PrismaClient, "$queryRaw">,
  context: Pick<AdapterContext, "runId">,
  to: string[],
) {
  requireInternalRecipients(to);
  const outside: string[] = [];
  for (const address of to)
    if (!context.runId || !(await roleInterviewGuest(prisma, context.runId, address)))
      outside.push(address);
  if (outside.length)
    throw new Error(
      `Not sent: ${outside.join(", ")} is not a guest on this role's booked interview (saved Interview rows). Nothing was sent.`,
    );
}

/** The card's request: the tool input, checked, with the role's sending mailbox it goes from. */
export async function interviewGuestEmailRequest(
  prisma: Pick<PrismaClient, "$queryRaw">,
  context: Pick<AdapterContext, "runId">,
  args: Record<string, unknown>,
  from: string,
): Promise<GuestRequest> {
  const input = InterviewGuestEmailInput.parse(args);
  await requireInterviewGuests(prisma, context, input.to);
  return guestRequest.parse({ ...input, from });
}

export const interviewGuestEmailDisplay = (request: GuestRequest): InstantlyTestDisplay => ({
  from: request.from,
  to: request.to,
  emails: [{ subject: request.subject, body: request.body }],
});

/** Sends the confirmed email, checked again, one provider send to all its recipients. */
export async function sendInterviewGuestEmail(
  prisma: Pick<PrismaClient, "$queryRaw">,
  rest: InstantlyRest,
  context: Pick<AdapterContext, "runId">,
  args: unknown,
  mailbox: {
    /** Refuses a sending mailbox this account does not own. */
    ready: (from: string) => Promise<unknown>;
    /** The body as the provider keeps it (plain-text paragraphs). */
    html: (body: string) => string;
  },
) {
  const parsed = guestRequest.safeParse(args);
  if (!parsed.success)
    throw new Error("An interviewer email is sent only from its confirmation card. Nothing was sent.");
  const request = parsed.data;
  await requireInterviewGuests(prisma, context, request.to);
  await mailbox.ready(request.from);
  const sent = await rest("POST", "/emails/test", {
    eaccount: request.from,
    to_address_email_list: request.to.join(","),
    subject: request.subject,
    body: { html: mailbox.html(request.body) },
  });
  return {
    from: request.from,
    to: request.to,
    subject: request.subject,
    providerAnswer: sent,
    state: `Sent now to ${request.to.join(", ")} from ${request.from}, on its own: not added to the role's emails or sequence.`,
  };
}

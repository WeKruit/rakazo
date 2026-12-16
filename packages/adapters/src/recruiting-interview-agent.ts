import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";

type BookingEvent = Pick<
  RecruitingCorrespondence["events"][number],
  | "id"
  | "kind"
  | "roleAssociation"
  | "status"
  | "candidateKey"
  | "candidateEmail"
  | "start"
  | "end"
  | "attendees"
  | "attendeeResponses"
>;

/** Fresh, authoritative booking and meeting identifiers. Calendar HTML links and free text
 * are never join credentials. Revision changes on rebooking, even at the same time. */
export type InterviewAgentBooking = Pick<Actor, "userId" | "spaceId"> & {
  roleId: string;
  revision: string;
  /** A provider-confirmed occurrence. The correspondence view maps tentative to booked too. */
  confirmed: boolean;
  host: string;
  event: BookingEvent;
  room: { provider: "platform" | "meet" | "zoom" | "teams"; id: string };
  purpose: { mode: "notes" } | { mode: "prescreen"; scriptRevision: string };
};

/** Read server-side for this exact key. Include every invited and live participant's
 * latest explicit choice. Unidentified guests must be represented as pending. */
export type InterviewAgentApproval = {
  key: string;
  approvedBy: string;
  people: readonly { email: string; consent: "pending" | "granted" | "declined" | "revoked" }[];
};

const mailbox = (address: string) => address.trim().toLowerCase();

export function interviewAgentKey(booking: InterviewAgentBooking) {
  const { event, spaceId, userId, roleId, revision, room, purpose, host } = booking;
  return approvalEffectKey("interview", "attendance", {
    spaceId,
    userId,
    roleId,
    revision,
    room,
    purpose,
    host: mailbox(host),
    eventId: event.id,
    candidateKey: event.candidateKey ?? null,
    candidateEmail: mailbox(event.candidateEmail ?? ""),
    start: event.start,
    end: event.end,
    attendees: event.attendees.map(mailbox).sort(),
  });
}

/** Recheck at dispatch, before capture, and on booking, roster or consent changes.
 * A caller must claim the join key atomically before invoking a provider. A pending
 * join counts as active. Leave cancels pending joins and stops capture immediately. */
export function checkInterviewAgent(
  booking: InterviewAgentBooking,
  approval: InterviewAgentApproval | null,
  now: number,
  activeKey?: string,
) {
  const { event, room, purpose } = booking;
  const blocked =
    activeKey === undefined ? ({ action: "deny" } as const) : ({ action: "leave" } as const);
  const candidate = mailbox(event.candidateEmail ?? "");
  const host = mailbox(booking.host);
  if (
    !approval ||
    !booking.confirmed ||
    approval.approvedBy !== booking.userId ||
    ![
      booking.spaceId,
      booking.userId,
      booking.roleId,
      booking.revision,
      event.id,
      room.id,
      host,
      candidate,
    ].every((s) => s.trim()) ||
    host === candidate ||
    !event.attendees.some((email) => mailbox(email) === candidate) ||
    event.kind !== "event" ||
    event.roleAssociation !== "booking" ||
    event.id.startsWith("plan:") ||
    (event.status !== "booked" && event.status !== "rescheduled") ||
    !event.end ||
    !(Date.parse(event.start) <= now && now < Date.parse(event.end)) ||
    event.attendeeResponses?.some((response) => response.status === "declined") ||
    (purpose.mode === "prescreen" && !purpose.scriptRevision.trim())
  )
    return blocked;
  const key = interviewAgentKey(booking);
  if (approval.key !== key || (activeKey !== undefined && activeKey !== key)) return blocked;
  const consent = new Set<string>();
  for (const person of approval.people) {
    const email = mailbox(person.email);
    if (!email || person.consent !== "granted" || consent.has(email)) return blocked;
    consent.add(email);
  }
  if (![host, candidate, ...event.attendees].every((email) => consent.has(mailbox(email))))
    return blocked;
  return {
    action: activeKey === undefined ? "join" : "keep",
    key,
    displayName: purpose.mode === "notes" ? "Kruit · AI Notetaker" : "Kruit · AI Prescreen",
    requiresHumanReview: true,
  } as const;
}

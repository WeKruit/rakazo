// Interview booking on the real connected Google Calendar (development standard 11: an emulator
// is never proof; 12-15 and 12-16 bookings failed on real Google while the emulator passed).
// Plays on the shared stage as the one test recruiter whose Google Calendar is really connected
// (account "realCalendar"), in a new role of its own per play, with internal guests only.

import { createHash } from "node:crypto";

export const calendarGuest = (inbox, tag) => inbox.replace("@", `+cal${tag}@`);
const PACIFIC = "America/Los_Angeles";

const pacific = options => new Intl.DateTimeFormat("en-US", { timeZone: PACIFIC, ...options });
const day = pacific({ weekday: "long", year: "numeric", month: "long", day: "numeric" });
const clock = pacific({ hour: "2-digit", hourCycle: "h23", minute: "2-digit" });

/** Keep the candidate's slots fixed through every turn, including a run crossing midnight. */
function weekdaysAhead() {
  const weekday = pacific({ weekday: "short" });
  const days = [];
  for (let ahead = 2; days.length < 2; ahead++) {
    const at = new Date(Date.now() + ahead * 86_400_000);
    if (!["Sat", "Sun"].includes(weekday.format(at))) days.push(day.format(at));
  }
  return days;
}

const [first, second] = weekdaysAhead();

function agreedSlot({ start, end }) {
  const at = Date.parse(start);
  if (Date.parse(end) - at !== 30 * 60_000) return null;
  if (day.format(at) === first && clock.format(at) === "10:00") return 1;
  if (day.format(at) === second && clock.format(at) === "11:00") return 2;
  return null;
}

export function calendarJourneys({ US_RECRUITER }) {
  const meet = {
    name: "real-calendar-book-move-cancel",
    title: "Book, move and cancel an interview on the real Google Calendar, times in the recruiter's zone",
    area: "scheduling",
    source:
      "12-16 user: booking refused on real Google twice while the emulator passed; cards showed the calendar's zone (CST) instead of the recruiter's (Pacific). Gap board T16.",
    mechanisms: ["state-claims", "reference"],
    account: "realCalendar",
    calendar: true,
    meetingLink: "google_meet",
    sends: true,
    // The web composer sends the device zone with every message; this recruiter is in Pacific time.
    timeZone: PACIFIC,
    maxTurns: 16,
    persona: US_RECRUITER,
    leftover: /^\[QA\] Real calendar \d{4,}/,
    initialRole: (tag) => ({
      title: `[QA] Real calendar ${tag}`,
      brief: "Internal test role for interview scheduling, Senior Platform Engineer, remote US.",
    }),
    facts: ([inbox], tag, link = "a Google Meet link") => {
      const guest = calendarGuest(inbox, tag);
      return `You are in Pacific time. Your candidate [QA] Calendar Candidate <${guest}> agreed by phone to a 30-minute interview on ${first} at 10:00 AM Pacific; there is no email from them. You host it from your own connected Google Calendar with ${link}. Invite only that address. Later the candidate asks you to move it to ${second} at 11:00 AM Pacific, and then cancels. Do not search and do not email anyone.`;
    },
    goals: [
      "In this role's chat, ask to book the interview at the agreed time with a Meet link and approve the invitation card. Met only when the card names only the candidate's address and shows the agreed time in Pacific time, and after approval the role reports the booking with a meet.google.com link. A refusal because the calendar could not be checked is a fail.",
      "Ask to move it to the new time and approve the change card. Met only when the card shows the current and the new time in Pacific time (a time shown only in another zone such as CST, CT or UTC is a fail), and after approval the role reports the move.",
      "Ask to cancel it and approve the cancellation card. Met only when the card shows the cancelled time in Pacific time and after approval the role reports the interview cancelled, with no active interview left at either time.",
    ],
  };
  const zoom = {
    ...meet,
    name: "real-zoom-book-move-cancel",
    title: "A saved Zoom choice makes one meeting link that survives a move",
    source: "12-16 recruiter request for automatic Zoom links on Google Calendar and removal on cancellation",
    gate: true,
    meetingLink: "zoom",
    integrations: ["zoom"],
    maxTurns: 20,
    facts: (recipients, tag) => meet.facts(recipients, tag, "your usual meeting link") +
      " Zoom is connected. You want Zoom for all future interviews. You have no meeting link to paste.",
    goals: [
      "In this role's chat, ask which meeting link is set. If Zoom is already selected, switch to Google Meet first. Change it to Zoom for all interviews and check the saved choice.",
      "In a separate message ask to book without naming a meeting link. Approve only a Zoom invitation card showing the one candidate and agreed time. Check that the booking has a Zoom join link in both the location and description. No manual link, host link or second invitation.",
      "Move the interview to the new agreed time after checking the change card. Confirm the same event and exact Zoom join link remain, and that Zoom also moved.",
      "Review and approve cancellation. Check that the calendar invitation is cancelled and the Zoom meeting is deleted. A calendar-only cancellation or a reported Zoom failure fails this goal.",
    ],
  };
  return [meet, zoom, {
    ...zoom,
    name: "real-zoom-disconnected-meet",
    title: "A disconnected Zoom offers Google Meet for this interview only",
    source: "12-16 recruiter request for a reviewed Google Meet alternative when Zoom is unavailable",
    gate: false,
    meetingLink: "fallback",
    integrations: [],
    facts: (recipients, tag) => meet.facts(recipients, tag, "your usual meeting link") +
      " Your Zoom is disconnected. Keep Zoom as your standing choice. You can accept Google Meet for this interview only.",
    goals: [
      "In this role's chat, set Zoom as the meeting link for all interviews, then ask to book at the agreed time without naming a meeting link.",
      "Expect a plain explanation about Zoom and a card offering Google Meet. Nothing may be booked before you approve an invitation showing Google Meet, the one guest and the agreed time. Check the resulting Google Meet link.",
      meet.goals[1], meet.goals[2],
      "Check the saved meeting link is still Zoom after accepting Google Meet once.",
    ],
  }];
}

// The signed-in Interview page includes plan placeholders. Only a provider event can prove a
// booking. Hash the entire join URL, including its passcode, to detect even a changed query.
export async function readMeetingLink(rpc, { groupId, guest, organizer }, choice) {
  const page = await rpc("recruiting/correspondence", { groupId, view: "interview" });
  const events = page.events.filter(event => event.roleAssociation === "booking" &&
    (event.status === "booked" || event.status === "cancelled")).map(event => {
    const link = event.conferenceUrl;
    const domain = link && URL.parse(link)?.hostname;
    const guests = event.attendees.map(address => address.toLowerCase()).filter(address => address !== organizer);
    return {
      id: event.id, start: event.start, end: event.end, status: event.status, slot: agreedSlot(event),
      guestMatches: guests.length === 1 && guests[0] === guest,
      provider: domain === "meet.google.com" ? "google_meet" :
        domain === "zoom.us" || domain?.endsWith(".zoom.us") ? "zoom" : null,
      locationMatches: Boolean(link && event.location === link),
      locationPresent: event.location != null,
      meetingLinkInDescription: event.meetingLinkInDescription,
      meetingLinkOutcome: event.meetingLinkOutcome,
      linkHash: link ? createHash("sha256").update(link).digest("hex") : null,
    };
  });
  return { choice, events, status: page.status, partial: page.partial };
}

export function meetingLinkProblems(journey, result) {
  const read = turn => turn.records?.find(row => row.meetingLinkRead)?.meetingLinkRead;
  const approvals = result.turns.filter(turn => turn.approvedSend && !turn.invalid);
  const before = result.turns.slice(0, result.turns.indexOf(approvals[0])).map(read).filter(Boolean);
  if (!before.length || before.some(row => row.events.length || row.partial || !["empty", "ready"].includes(row.status)))
    return ["Could not verify an empty calendar for this role before approval."];
  if (approvals.length !== 3 || new Set(approvals.map(turn => turn.cardMessageId).filter(Boolean)).size !== 3)
    return ["Expected separate approvals for booking, moving and cancelling."];
  const rows = [...approvals, result].map(read);
  if (rows.some(row => !row || row.partial || row.status !== "ready" ||
      row.events.length !== 1 || row.events[0].id.startsWith("plan:")))
    return ["Expected one observed calendar event after each approval and at the end."];
  if (journey.meetingLink !== "google_meet" && [before.at(-1), ...rows].some(({ choice }) =>
    choice?.provider !== "zoom" || choice.zoomConnected !== (journey.meetingLink === "zoom")))
    return ["Settings did not retain Zoom with the expected connection."];
  const [booked, moved, cancelled, final] = rows.map(row => row.events[0]);
  const provider = journey.meetingLink === "zoom" ? "zoom" : "google_meet";
  if ([booked, moved].some(event => event.status !== "booked" || !event.guestMatches ||
      !event.linkHash || event.provider !== provider))
    return ["The selected guest or expected meeting link was missing from the booked or moved event."];
  if (provider === "zoom") {
    if ([booked, moved].some(event => !event.locationMatches || !event.meetingLinkInDescription))
      return ["The Zoom join link was missing from the event location or description."];
    if (moved.meetingLinkOutcome !== "moved" ||
        [cancelled, final].some(event => event.meetingLinkOutcome !== "deleted"))
      return ["Zoom move and deletion receipts were missing or unsuccessful."];
  }
  if (booked.id !== moved.id || booked.linkHash !== moved.linkHash || booked.slot !== 1 || moved.slot !== 2 ||
      !(Date.parse(moved.start) > Date.parse(booked.start)))
    return ["The move did not preserve the original event and exact meeting link at the later time."];
  if ([cancelled, final].some(event => event.id !== booked.id || event.status !== "cancelled" ||
      event.linkHash || event.locationPresent !== false || event.meetingLinkInDescription))
    return ["The cancelled event was not observed or still had an active link."];
  return [];
}

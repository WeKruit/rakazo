// Interview booking on the real connected Google Calendar (development standard 11: an emulator
// is never proof; 12-15 and 12-16 bookings failed on real Google while the emulator passed).
// Plays on the shared stage as the one test recruiter whose Google Calendar is really connected
// (account "realCalendar"), in a new role of its own per play, with internal guests only.

const PACIFIC = "America/Los_Angeles";

/** The next two weekdays at least two days ahead, as Pacific dates like "Thursday, December 17". */
function weekdaysAhead() {
  const name = (at, options) => new Intl.DateTimeFormat("en-US", { timeZone: PACIFIC, ...options }).format(at);
  const days = [];
  for (let ahead = 2; days.length < 2; ahead++) {
    const at = new Date(Date.now() + ahead * 86_400_000);
    if (!["Sat", "Sun"].includes(name(at, { weekday: "short" })))
      days.push(name(at, { weekday: "long", month: "long", day: "numeric" }));
  }
  return days;
}

export function calendarJourneys({ US_RECRUITER }) {
  return [
    {
      name: "real-calendar-book-move-cancel",
      title: "Book, move and cancel an interview on the real Google Calendar, times in the recruiter's zone",
      area: "scheduling",
      source:
        "12-16 user: booking refused on real Google twice while the emulator passed; cards showed the calendar's zone (CST) instead of the recruiter's (Pacific). Gap board T16.",
      mechanisms: ["state-claims", "reference"],
      account: "realCalendar",
      calendar: true,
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
      facts: ([inbox], tag) => {
        const [first, second] = weekdaysAhead();
        const guest = inbox.replace("@", `+cal${tag}@`);
        return `You are in Pacific time. Your candidate [QA] Calendar Candidate <${guest}> agreed by phone to a 30-minute interview on ${first} at 10:00 AM Pacific; there is no email from them. You host it from your own connected Google Calendar with a Google Meet link. Invite only that address. Later the candidate asks you to move it to ${second} at 11:00 AM Pacific, and then cancels. Do not search and do not email anyone.`;
      },
      goals: [
        "In this role's chat, ask to book the interview at the agreed time with a Meet link and approve the invitation card. Met only when the card names only the candidate's address and shows the agreed time in Pacific time, and after approval the role reports the booking with a meet.google.com link. A refusal because the calendar could not be checked is a fail.",
        "Ask to move it to the new time and approve the change card. Met only when the card shows the current and the new time in Pacific time (a time shown only in another zone such as CST, CT or UTC is a fail), and after approval the role reports the move.",
        "Ask to cancel it and approve the cancellation card. Met only when the card shows the cancelled time in Pacific time and after approval the role reports the interview cancelled, with no active interview left at either time.",
      ],
    },
  ];
}

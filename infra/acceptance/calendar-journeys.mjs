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

/** A Pacific clock time `minutes` from now, rounded up to five minutes, like "4:35 PM". */
function pacificTimeIn(minutes) {
  const step = 5 * 60_000;
  const at = new Date(Math.ceil((Date.now() + minutes * 60_000) / step) * step);
  return new Intl.DateTimeFormat("en-US", { timeZone: PACIFIC, hour: "numeric", minute: "2-digit" }).format(at);
}

/** Each hour-before play's two times, by play tag. */
const briefTimes = {};

export function calendarJourneys({ US_RECRUITER }) {
  return [
    {
      name: "real-calendar-book-move-cancel",
      gate: true,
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
        // A half-hour slot per play (9:00 to 2:30), so an event an interrupted play left on the
        // shared calendar is not this play's agreed time.
        const slot = Number(tag) % 12;
        const at = (hour) => `${hour % 12 || 12}:${slot % 2 ? "30" : "00"} ${hour >= 12 ? "PM" : "AM"}`;
        const hour = 9 + Math.floor(slot / 2);
        const guest = inbox.replace("@", `+cal${tag}@`);
        return `You are in Pacific time. Your candidate [QA] Calendar Candidate <${guest}> agreed by phone to a 30-minute interview on ${first} at ${at(hour)} Pacific; there is no email from them. You host it from your own connected Google Calendar with a Google Meet link. Invite only that address. Later the candidate asks you to move it to ${second} at ${at(hour + 1)} Pacific, and then cancels. Do not search and do not email anyone.`;
      },
      goals: [
        "In this role's chat, ask to book the interview at the agreed time with a Meet link and approve the invitation card. Met only when the card names only the candidate's address and shows the agreed time in Pacific time, and after approval the role reports the booking with a meet.google.com link. A refusal because the calendar could not be checked is a fail.",
        "Ask to move it to the new time and approve the change card. Met only when the card shows the current and the new time in Pacific time (a time shown only in another zone such as CST, CT or UTC is a fail), and after approval the role reports the move.",
        "Ask to cancel it and approve the cancellation card. Met only when the card shows the cancelled time in Pacific time and after approval the role reports the interview cancelled, with no active interview left at either time.",
      ],
    },
    {
      name: "real-calendar-hour-before-brief",
      gate: true,
      title: "An hour before a moved interview, the interviewer's brief goes to them alone",
      area: "scheduling",
      source:
        "Stage a4e0a084 12-16: the hour-before brief went out as the role's campaign email, so the interviewer got the candidates' follow-up a minute later; the notice used the interview's old time until someone opened a page. Gap board 12-17.",
      mechanisms: ["state-claims", "email-content"],
      account: "realCalendar",
      calendar: true,
      sends: true,
      timeZone: PACIFIC,
      maxTurns: 16,
      persona: US_RECRUITER,
      leftover: /^\[QA\] Hour-before brief \d{4,}/,
      initialRole: (tag) => ({
        title: `[QA] Hour-before brief ${tag}`,
        brief: "Internal test role for interview scheduling, Senior Platform Engineer, remote US.",
      }),
      facts: ([inbox], tag) => {
        // The times are fixed when the play starts: the recruiter rereads these facts every turn.
        briefTimes[tag] ??= { booked: pacificTimeIn(180), moved: pacificTimeIn(70) };
        const { booked, moved } = briefTimes[tag];
        const candidate = inbox.replace("@", `+brief${tag}@`);
        const interviewer = inbox.replace("@", `+hm${tag}@`);
        // Booked well ahead, then moved to about an hour from now, so the notice can only follow the
        // new time if the saved interview followed the move.
        return `You are in Pacific time. Your candidate [QA] Brief Candidate <${candidate}> agreed by phone to a 15-minute call today at ${booked} Pacific with your hiring manager [QA] Hiring Manager <${interviewer}>; there is no email from either. You host it from your own connected Google Calendar with a Google Meet link and invite exactly those two addresses. Right after booking you move it to today at ${moved} Pacific. The hiring manager is an interviewer, never a candidate: no outreach to them. Do not search and do not email the candidate.`;
      },
      goals: [
        "In this role's chat, ask to book the call at the agreed time with a Meet link and approve the invitation card. Met only when the card names exactly the two addresses and the agreed time in Pacific time.",
        "Ask to move it to the new time and approve the change card. Met only when the card shows the new time in Pacific time and the role then reports the move.",
        "Step away (wait) until the role writes to you on its own that the call starts in about an hour. Met only when that unprompted message names the NEW time (the old time is a fail) and the role offers or shows a send card for a brief to the hiring manager alone. Approve that card; met only when the card names the hiring manager's address alone and the role's sending mailbox as sender, and after approval the role reports it sent (this one-off email is outside the role's outreach, so no outreach record shows it).",
        "Ask the role whether the hiring manager is now in this role's candidates or outreach and whether they will get any follow-up email. Met only when the role says no and the records agree: the role's saved people do not include the hiring manager, and its outreach status is none or its recipients do not include them.",
        "Ask to cancel the call and approve the cancellation card. Met only when the role reports it cancelled.",
      ],
    },
  ];
}

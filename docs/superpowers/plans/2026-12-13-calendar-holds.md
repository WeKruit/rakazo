# Private calendar holds for proposed interview times

Decision (recruiter card, 2026-12-13): while times are only proposed to a candidate, block them on
the recruiter's calendar as private holds. Before this, nothing reached the calendar until a time
was agreed and the booking card was approved, so another meeting could take a proposed slot.

## How mature tools do it

Calendly, GoodTime and Google Calendar's own "appointment schedule" place tentative or "hold"
blocks on the organizer's calendar for offered times and remove the others once one is booked.
Google Calendar's MCP `create_event` takes `visibility: "private"` and
`availability: "AVAILABILITY_BUSY"`, and a guest-less event notifies nobody.

## Mechanism (existing harness pieces only)

1. **The model passes structured times; code never reads the email.** The candidate reply tool
   gets one more card-only field beside `open_questions` and `attachmentArtifactId`:
   `proposed_interview_times` (`[{start, lengthInMinutes}]`), the times this email offers. It is
   split off before the mail service sees the arguments (same as `takeOpenQuestions`), kept on
   the reply card (`MailReply.proposedTimes`), and shown there, so the recruiter's Send press
   covers the holds too.
2. **Holds follow the send.** When the reply is sent (`createReplySteps().sent`), the product
   creates one private, guest-less busy event per time on the account's connected Google
   Calendar, after releasing that candidate's earlier holds in the role (new proposals replace
   old). Each is recorded in `recruiting_calendar_holds`. No guest means no outside send, so no
   card of its own (P17: internal writes run without approval).
3. **Holds end at the booking.** When `recruiting_scheduling` book succeeds for the candidate,
   the role's holds for that candidate are deleted from the calendar and marked released.
4. **Facts to the agent, not instructions.** The reply result says which holds were placed or
   failed; `recruiting_scheduling` read lists the role's current holds, so a calendar read that
   shows a held slot busy is explained by data.

## Verification

- Unit: the field split and the hold create/release mechanism (shared, stateful).
- Journey: `branch_backend.py --candidate-reschedule` negotiation phase asserts three private
  guest-less holds while proposing, then the booked event and no holds after booking.

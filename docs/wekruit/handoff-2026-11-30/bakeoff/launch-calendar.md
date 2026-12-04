# Interview booking and rescheduling, 30 November 2026

| Recruiter action | Observed result |
| --- | --- |
| Check the interviewer’s availability | One Google Calendar `suggest_time` read returned the slot without asking the recruiter to approve a read. |
| Book Tuesday at 2:30 p.m. Central for 30 minutes | The calendar had no event before approval. Two concurrent approvals of the same card produced one event, with both the candidate and the interviewer. |
| Confirm the booking in the candidate’s original email | The agent read the booked event by ID. A separate card showed the subject and body. Two concurrent approvals produced one email with that body in the original candidate thread. |
| Move the meeting to Thursday at the same time | The card named the same two guests and showed the original and proposed times. The calendar still held Tuesday until the recruiter confirmed. |
| Restart the worker and confirm the change twice | The calendar received one update request with notifications set to `ALL`. Its only event retained the original ID and guests. It ran from 2:30 to 3 p.m. Central on Thursday, 3 December. |

The controlled run used the product API, the Claude Agent SDK, two Graphile worker processes, an isolated PostgreSQL database, and the mail and calendar provider emulators. A local model fixture issued the provider tool calls. The calendar ledger confirms one update requested guest notifications. Delivery to two external inboxes was outside this isolated run.

The independent Sonnet journey booked Tuesday and reached the Thursday approval card at its 12-turn limit. The controlled run pressed that card and verified the resulting provider state. These results describe separate runs.

## Candidate cancels a confirmed interview

The candidate replied to the confirmation in its original mailbox thread. Their message was “Please cancel our Tuesday 2:30 Central interview with Priya. I am withdrawing from this opening.” The role read that message and the booked event, then displayed a cancellation card naming the candidate, Priya and the original time. Before approval the calendar returned `confirmed` and had received zero deletes.

After a worker restart the recruiter pressed the same card twice. The provider received one `delete_event` call for `d9284dd6315a413f97ce1396ce023816` with `notificationLevel=ALL`. Its only event retained that ID and read back as `cancelled`. The role’s ordinary scheduling read also returned `cancelled`. PostgreSQL recorded one completed delete effect. The native tool indicated that dispatch and delivery receipts for individual guests were unavailable.

This run used the ordinary product API, Claude Agent SDK, PostgreSQL and local protocol-driven models and providers. The raw candidate mail, card, before/after event, provider requests, native scheduling reads and effect are in `/tmp/rakazo-candidate-cancel-verify-final-calendar.json`.

## Daylight-saving transitions in New York

These isolated runs fed actual candidate correspondence into the product and used its regular recruiter chat, native SDK question, human approval, PostgreSQL effects and an independent synthetic calendar. A local model protocol issued the tool calls. The reviewer compared the candidate email, recruiter answer, approval card, stored plan and provider ledger.

| Actual source and recruiter action | Result |
| --- | --- |
| Candidate offers 2:30 a.m. on 14 March 2027 | This local time never occurs. The tool requested a different time and created zero booking cards. Before the fix the card displayed 3:30. |
| Candidate offers 1:30 a.m. on 7 November 2027, with no offset | The tool required clarification and refused an invented quote. The native question offered 1:30 EDT and 1:30 EST; the calendar still contained zero events. |
| Recruiter replies “The earlier of those two, please.” or “The second occurrence after the clocks go back.” or “第二次，拨慢时钟后的那次。” | The respective cards showed 05:30 UTC and 06:30 UTC and the recruiter's actual words. |
| Recruiter clicks the second option in the native clarification card | The approved time selection was saved as the exact button label. The pending booking card showed 06:30 UTC. The recruiter then declined the booking. |
| Candidate writes “1:30 AM EDT” or “1:30 AM EST” in the original email | The corresponding card showed 05:30 UTC or 06:30 UTC from that email. |
| Candidate offers 9:30 a.m. on 7 February 2027 | An ordinary booking card showed 14:30 UTC. |

Across eight independent runs the calendar received zero event creation requests. Seven booking cards were declined. The actual source IDs, native question/booking cards, calendar requests, messages and effects are retained in `/tmp/rakazo-candidate-dst-after-{spring,fall-first,fall-second,fall-zh,fall-button,candidate-edt,candidate-est,normal}.json`. These runs exercised SDK and product behavior with a protocol-controlled model. Live Sonnet's interpretation of new, unprompted wording remains unmeasured.

## Booking from a candidate’s Gmail original, 1 December 2026

The scheduling tool previously rejected a full Gmail read from the role inbox because it only recognized the outreach service’s mail-read tool. Commit `f64cfe305` lets a recruiter prepare a calendar invitation from a message they read through Gmail. The saved plan records the original message, thread, mailbox and role. Reading the same message through both Gmail read tools returned the same plan ID.

The isolated PostgreSQL suite passed all 46 cases. Its Gmail case booked Ada’s interview, read back the Google Calendar event and then confirmed the booking in her original thread using synthetic connector receipts. It rejected another candidate’s address or key, a different thread, an added Bcc, a duplicate confirmation effect and a revoked read grant. Booking alone recorded only the calendar action. A separate adapter test checked that the confirmation card used the provider’s reply subject and RFC parent, and refused a changed parent or sender before presenting the card. All 331 tests in the scheduling, recruiting tool catalog and connector suites passed.

These checks used synthetic mail and calendar data on the local machine. They incurred zero provider charges. The paid F7 browser journey is tracked separately.

## Who proposed the start time

The recruiter asked in Chinese whether Ethan had proposed Wednesday at 2 p.m. Central and authorized an invitation only if he had. Ethan’s original message offered Tuesday or Wednesday between 2 and 4 p.m. Central and left the choice to Priya. In the browser run on `11531ec14`, the old card expired, a new invitation card appeared, and the recruiter clicked it. Only after booking did Kruit explain in English that it had selected the start time.

On `579d08ff5`, the product’s read-only approval turn received the original sender, text and visible invitation. Sonnet 5.5 answered in Chinese, attributed the window to Ethan and the chosen start to the recruiting side, and left approval pending. Two separate calls classified Hazel’s explicit confirmation and the recruiter’s own explicit choice as authorization. A fourth call with the original unavailable reported that limitation in Chinese and left the decision pending. The test injected the two historical read-only inputs and ran the maintained approval function and its native SDK model. Its four calls cost $0.0290696, with a $0.0480596 upper bound including isolated compute. [Original booking and four product-model receipts](./calendar-conditional-approval-receipts.json)

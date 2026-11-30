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

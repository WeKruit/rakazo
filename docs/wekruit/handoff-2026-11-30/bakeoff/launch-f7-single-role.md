# F7 · One role from job description to rescheduled interview

On November 30, 2026, the local product completed the journey in one new role. The recruiter entered the job description once in Kruit. The role displayed ten sourced candidates, sent an approved first email to the one person selected, and received a positive reply in a different thread. The candidate had already given a phone number. The approved reply requested the missing résumé. A later email supplied the résumé and a time. The recruiter approved the interview and then approved moving the same event to the candidate’s latest availability.

## What ran

The normal signup, onboarding, thread, send and card-answer RPCs used a fresh PostgreSQL database and an independent Graphile worker. Kruit and the role used the installed Claude Agent SDK and its native peer messaging. Codex made the business decisions at a local model-protocol gateway after reading the actual SDK messages and tool results. The first-round replay reused decisions already taken against the same Exa response and rebound the fresh role and campaign IDs. This run verifies the product plumbing and the decisions made by this agent. Autonomous Sonnet performance on this full revised path remains unverified.

The original Exa provider result was collected on the earlier paid production-entry journey and replayed through the product’s people-search connector. The response SHA-256 is `39652361611d8ba45248b38988a62ab18f1bd58bd9fb4e98d5887110d8e802da`. The selected person used an explicit synthetic test address. The existing internal mail and calendar providers received normal connector requests, approvals and duplicate clicks. New external service and model spend was zero.

## Observations

| Recruiter action or input | Evidence at the normal product boundary |
| --- | --- |
| Submit a Seattle job description in Kruit and approve opening the role | The new role received the exact original text over the native handoff. The account contained one role. Its first public list contained all ten saved profiles. |
| Select one person and request an interest-only message | The first approval named one recipient and displayed the personalized subject and body. The mail service recorded exactly one first outreach. The nine unselected people received none. |
| Candidate replies from the same address in a new forwarded subject and supplies a preferred phone number | The inbound webhook woke the same role. Its live history read returned the original outreach and the separate incoming thread. The actual approval card pointed to that incoming message and asked for the résumé. The mail service received the approved body in that thread, addressed to the candidate. |
| Candidate emails a résumé and offers Tuesday at 2:30 p.m. Central. Recruiter identifies the interviewer and the interviewer’s time zone | The plan referenced that exact incoming email. The calendar was empty before approval. After approval it contained one event for Tuesday, December 1, from 2:30 to 3:00 p.m. Central with the candidate and interviewer as guests. |
| Candidate sends a Wednesday time and then corrects it to Thursday at 3:30 p.m. Central | The role read both emails newest-first. The approval displayed the original time, updated time, original guests, 30-minute duration and notification request. While the card waited, the calendar still held Tuesday. Two clicks on the same card produced one completed update of the original event, on Thursday, December 3 from 3:30 to 4:00 p.m. Central. The calendar accepted notification level ALL. Both guest RSVPs were still pending. |

The final database snapshot contained 12 completed product runs. The approval records matched four completed effects by ID, one each for first outreach, candidate reply, calendar creation and calendar update.

## Search completion during an open approval

A separate new account reproduced the earlier race by allowing the ordinary five-second Exa background poll to see completion before the agent collected its result. The completion notice stayed in the durable input queue while the original first-email card was pending. The provider had zero outbound messages. Approving that same card produced one email to the selected candidate. The single queued notice subsequently recorded delivery under its own run. Before this fix, the public card expired when the search completion started and that run failed with a missing original product card.

## Repeating the check

1. Start the normal API and an independent Graphile worker against one fresh local PostgreSQL database. Use a private Claude runtime directory shared by the processes. Point model traffic at an isolated operator-agent gateway, replay the archived Exa create/read responses, and use the existing loopback mail and calendar providers. Connect one synthetic sending mailbox and complete calendar OAuth for the same account.
2. Submit the job description once to Kruit. Answer its role-opening card through the public API. Have the role save the ten returned people and publish the first round. Then select just one, give a synthetic contact address, and review the actual first-mail card before accepting.
3. Insert the candidate’s positive new-subject message into the mail provider and post its authenticated reply webhook. Use the role’s live mail history and its original incoming message ID to draft a reply. Inspect the public card and compare the approved body, recipient and thread with the provider.
4. Deliver a new candidate email with the résumé and proposed time. Ask the role to book using that email, give the interviewer’s address and time zone, and approve the event from the exact public card. Capture the calendar state before and after.
5. Deliver two candidate corrections in provider order. Ask the role to move the original interview using the latest email while keeping the guests and duration. Approve the change twice using the same public card. Read the calendar, effects and session inputs again. A pending RSVP and a provider notification request describe different facts.
6. Repeat the first-mail step with the real background poll preceding collection. Record the original tool call ID, empty outbox and undelivered notice before approval, then compare the actual delivery, effect and notice consumption.

The local frozen evidence is in `/tmp/rakazo-f7-fixed-suite/run` (whole journey), `/tmp/rakazo-f7-notice-suite` (race after the fix) and `/tmp/rakazo-f7-suite/run` (original expired-card failure). `python3 /tmp/rakazo-f7-verified/verify.py` rechecks these records without contacting any service. The raw Exa profiles stay outside the repository.

# Kruit product scope — what is done, in progress and not done (2026-12-14)

This is the current scope of the recruiting product (the assistant Kruit and its role agents) as it
stands on production. It replaces the 2026-10-19 matrix in [PRODUCT-SCOPE.md](PRODUCT-SCOPE.md), which
describes an older runtime (Pi, Autumn) and is kept for history. The rules every item follows are the
Kruit product principles P1–P27 in [AGENTS.md](../../AGENTS.md).

How to read it:

- **Done** means a person walked it on production as a brand-new outside account, after the release
  that contains it, and saw it work. The column "Checked on" names the production release and date.
  Something that passed only on stage or in unit tests is not listed as done.
- **In progress** means someone is working on it now; the column names the owner (a work thread) and
  the pull request where there is one.
- **Not done** means nobody has built it yet, or it was decided to leave it out of the launch.
- The open-problem list that is checked every hour is the project's gap board (kept outside the
  repository). When this file and the board disagree, the board is newer.

Production releases referred to below (rakazo `main`): `3f8318a1` and `e893764f` (13 Dec, morning),
`88cb8787` (13 Dec 16:57 UTC), `94365215` (13 Dec ~19:30 UTC), `7b449a23` (13 Dec ~22:00 UTC),
`8e79bacb` (13 Dec ~23:15 UTC), `8ef632a9` (14 Dec 00:26 UTC).

## 1. Done — verified on production

### Sign-up and account setup

| Capability | What the recruiter sees | Checked on |
| --- | --- | --- |
| Sign up with email and password, verify the email | Account opens on Home with the name already filled in | `88cb8787`, 13 Dec |
| One-click sending address | "Get my address" on Home claims three of our existing sending addresses, sent under the recruiter's own confirmed name; Home then shows the address | `88cb8787`, 13 Dec |
| Every feature for a new account | A fresh account gets the same agents, skills and pages as an existing one: Kruit, roles, Candidates, Sent emails, Inbox, Interview, Usage | `88cb8787`, 13 Dec |
| Delete my account | The account and its data are removed; claimed sending addresses go back to the pool. Small accounts take about 3 s | `94365215` / `7b449a23`, 13 Dec |

### Finding people

| Capability | What the recruiter sees | Checked on |
| --- | --- | --- |
| Open a role from a plain request | Kruit opens the role and moves the recruiter into its chat | `88cb8787`, 13 Dec |
| First people fast | First people in the role chat within a minute (19 found in 38 s when 10 were asked) | `88cb8787`, 13 Dec |
| "Find N" finishes | Asked for 25 with a new hard requirement and "don't care about cost, don't ask again": no pause, no repeated question, 34 of 25 in about 3 minutes | `88cb8787`, 13 Dec |
| New hard requirement re-checks earlier people | After "card issuing is now a must, only count confirmed", earlier people were re-checked against it and counted or not counted with a reason | `7b449a23`, 13 Dec |
| One count everywhere | Role header, Results ("33 of 15 found, 48 people") and Kruit give the same number; Strong + Promising equals the count; Kruit's breakdown (counted + not counted, by reason, with names) adds up to the Results total | `7b449a23`, 13 Dec |
| One closing message | A met target (e.g. "find 5", 8 found) gets exactly one "search is finished" message, a "thanks" gets one short reply, and the role then stays quiet | `8ef632a9`, 14 Dec |
| Results page | Every person found, with grade and requirement evidence; CSV download | `88cb8787`, 13 Dec |

### Outreach and candidate conversation

| Capability | What the recruiter sees | Checked on |
| --- | --- | --- |
| Add a person the recruiter knows | Kruit adds them to the role and drafts a first email | `88cb8787`, 13 Dec |
| Send only after confirmation | A send card shows recipient, subject and text; nothing goes out until "Confirm and send"; delivered about 5 minutes after approval | `88cb8787`, 13 Dec |
| Candidate reply arrives | The reply shows on a card in the role chat about a minute after it lands, with the candidate's questions listed | `88cb8787`, 13 Dec |
| Answer the candidate | The recruiter answers in the chat; the role replies in the same email thread and saves the answers to the role's memory for later candidates | `88cb8787`, 13 Dec |
| Candidate sends a résumé | The PDF is filed as the candidate's current résumé, readable on the candidate card; Kruit and the role can say what is in it | `94365215`, 13 Dec |
| Sent emails page | Lists people emailed (Emailed / Waiting / Replied); no campaign or batch table | `94365215`, 13 Dec |
| Inbox | Candidate replies listed under the candidate's name | `94365215`, 13 Dec |
| Candidate mail goes to one role | A candidate email with a new subject, from someone two roles wrote to, lands only in the role that wrote last (chat card about a minute later, Inbox under that role), never in Kruit's chat | `8ef632a9`, 14 Dec |
| Kruit stays the recruiter's assistant | "Did anyone reply to my emails?" is answered per role from stored records; Kruit does not read candidate mailboxes | `8ef632a9`, 14 Dec |

### Interviews without a calendar

| Capability | What the recruiter sees | Checked on |
| --- | --- | --- |
| Calendar not connected | When a candidate confirms a time, the role says plainly that no invite exists yet and shows a "Connect Google Calendar / Connect / Not now" card; the Interview page shows "Connect calendar"; the Connect button opens Google sign-in | `88cb8787` / `94365215`, 13 Dec |

## 2. In progress

| Problem | What is wrong today | Owner thread | PR / state |
| --- | --- | --- | --- |
| "NO_RESPONSE" shown in chat | After a continued turn the role's silent reply marker was posted as a message (stage, 13 Dec) | Make long candidate searches reliable | Fix on the owner's branch; not seen in the 14 Dec production walk, not yet confirmed fixed there |
| Three confirmations for one email | Approving a first email to someone another role already emailed: the role asks "send this as well?", then shows another send card | Sending / send-card owner | Reported 14 Dec |
| Reply in the same thread goes to that role | A reply in the thread of role A's email should land in role A | Make long candidate searches reliable | Built in `8ef632a9`; not run on production (the test email was delayed on the receiving side) |
| Open items on long searches | Two count ownership marks still to merge; "keep going" after a met target; what "pool dry" means; location and work arrangement bundled in one requirement; evidence quoting company text; a re-check returning no finding; a typed reply after a restart dropped | Make long candidate searches reliable | Open |
| People found beyond the target | Extra people are named in text but not posted as cards | Make long candidate searches reliable | Not started in a PR |
| Mail that arrives while a card waits | A candidate email that arrives while an older card is unanswered is handled only after the card is answered | Finish interview scheduling and display | New code files the résumé before showing the card (verified on stage); the general case is open |
| Account deletion for very large accounts | An account holding a copy of a large shared CRM timed out; fixed in two steps (`7b449a23`, `8e79bacb`) | Fix slow pages at the data layer | Re-test with a large account not yet run |
| Prod-only missing database grants | Stage granted every table, production only what migrations grant, so a missing grant broke production twice | Fix slow pages at the data layer | Stage aligned with production grants; watch the next migration |
| Home-made agent runtime mechanisms | Some agent-runtime behaviour is our own code instead of the Claude Agent SDK's documented mechanism (gap board class K9) | Owners listed on the gap board | Being replaced one at a time, then the driver moves behind `packages/adapters/src/agent-session/runtime/contract.ts` |
| Pages that still read outside services live | Five reads still call the mail or CRM provider while answering (gap board class K5) | Fix slow pages at the data layer | Read-budget checks enforce the rest |
| Cost and reuse of searched people | A long find costs about $9–10, mostly people search; people already found for other roles should be reused | Cost thread | Reuse shipped in `94365215`; measurement continues |

## 3. Not done

| Item | Why |
| --- | --- |
| Booking an interview on Google Calendar for a new outside account, end to end | Needs a real person to sign in with Google. The Google app is not verified yet, so outside users see a warning or must be on the test-user list. Not exercised on production |
| "This is hard to find, it will cost more" warning without prior consent | The behaviour exists in journeys on stage; not walked on production because the test always said up front that cost did not matter |
| Buying more sending addresses | Decided for launch: the buy button exists but no real payment; one free claim per account; no new domains |
| Teams and shared workspaces for customers | Decided: launch is single-user; teams later |
| A second agent SDK (OpenAI Agents SDK) | Decided: side track only; the runtime contract is kept and aligned to ACP names, no implementation now |
| Gmail or other mail providers for candidates | Decided: candidate email goes through one mail provider behind a swappable interface; users connect only Calendar |
| PDF attachments on outgoing candidate email | The mail provider's send and reply APIs take no attachments; the agent says so and puts the content in the body |

## 4. Launch boundaries that stay

- Every outside send needs the recruiter's own confirmation of recipient, content and time (P17).
- "Find N" never stops early and never re-asks after the recruiter said they don't care (P6).
- One count for a request, read by chat, header, Results and the search stop condition (P5).
- No vendor or model names, internal ids or tool names in front of a recruiter (P13).
- Shared stage mails only internal test addresses; production mails real candidates under the
  normal approvals.

# Today list and "remind me if no reply" (PM review 12-15, class E part 1)

Source: PM "recruiter's day" review 12-15 (sections 04–05, tests T13–T15, T17, T19–T22). The
maintainer chose the PM's full set on 12-15. Sibling work owns star/keep-warm, client/candidate
commitments, off-platform contacts and the weekly check (it adds its own columns and tables).

## Problem

Home shows two blocks with different meanings: "Needs your attention" (roles with a pending card)
and "Your tasks" (open manual reminders). With an approval waiting, the second says "No open
tasks", and nothing counts new candidate replies. Setting a follow-up from an email thread takes
Profile → Tasks → Create reminder, and that reminder fires even after the person replied, bounced
or opted out.

## How others do it

- Gmail "Nudges" and Superhuman/Front "remind me if no reply": a reminder bound to a sent thread
  that is cancelled by any reply on the thread and fires at a chosen date otherwise; quick choices
  show the actual date.
- Linear "My issues" / Front "Today": one list of actionable items with a single count, each
  item linking to the original object; the count is the list's length, never a second query.

We adopt both: the reminder row stays the one record (Tasks), the condition lives on it, and the
Today count is the length of one server list that Home and Kruit both read.

## Design

1. **Reminder condition (stored on change).** `recruiting_reminders` gains nullable columns:
   `threadKey` (the inbox thread), `contactEmail`, `sentAt` (our latest sent message when set),
   `waitBusinessDays` + `timeZone` (a relative rule; null = fixed date) and `outcome`
   (`replied | bounced | opted_out`). Facts are applied when they are stored, not per read:
   - mail stored for the thread (`projectRecruitingInboxInTransaction`, history backfill): a
     received message after `sentAt` dismisses the reminder with outcome `replied` (the reply then
     shows in Today as a reply to answer, also for auto-replies, so the recruiter reads the original);
     a newer sent message moves `sentAt` and, for a relative rule, recomputes `dueAt`
     (Monday–Friday, 09:00 in the chosen time zone). Older or replayed events change nothing.
   - the mail service's per-person status (`recruiting_outreach_people` upsert): `bounced` makes
     the reminder due now with outcome `bounced` (check the address); `unsubscribed` dismisses it
     with outcome `opted_out`.
   Setting one never sends anything.
2. **"No reply needed".** `recruiting_inbox_cursors.handled_at`: the recruiter marks a thread
   handled through its latest incoming mail; a newer incoming message raises it again (T15).
   Opening or reading a thread does not clear it.
3. **One Today read** `readRecruitingToday` (packages/db/src/recruiting-today.ts) returns
   `now` items (pending approval and question cards, one per card; threads whose newest message is
   the person's since the inbox started, not handled; reminders due) and `later` items (open
   reminders not due yet, with the no-reply ones marked), plus per-source status. A source that
   fails is reported as unavailable, never as zero (T14). RPC `recruiting.today`; the agent reads
   the same function through `recruiting_reminders` operation `today`, which Kruit now has.
4. **Web.** Home's two blocks become one "Today" card (count, rows that open the card, thread or
   reminder; Done; No reply needed) with "Later" below. The email thread header gets "Remind me
   if no reply" with 3 and 5 weekday choices showing the date, a custom date, and Cancel.

5. **More sources (12-16, once the other PM-review work merged).**
   - *Approved sends that failed* count in `now`, after replies and before cards (the PM's order):
     the effect ledger's stored `failed` outcome (never `uncertain`) of an action approved on a
     card, from the last two weeks. A later `completed` effect of the same kind in the same
     conversation supersedes it; the recruiter's Done stores `failed_send:<effect>` in
     `recruiting_today_cleared`. The row opens the card, which says why.
   - *Starred, no next step* (`starredWithoutNextStep`, the star work's read, named from the role
     the person was found in) is listed apart and not counted, like "Later".
   - *Continue where you left off* lists the drafts this device keeps (`useStoredDraft`): a started
     first-ten review, a new note or reminder. Drafts are device-local by design (unsent-input
     work), so this section is the web's own and Kruit does not see it; a waiting card with a
     started answer shows "Draft" on its Today row.

## Tests

- Unit: business-day due computation (time zones, weekends).
- Postgres: condition applied on received/sent mail (including an older replayed message),
  bounce/opt-out, handled threads, Today counts one card once and reports a failed source.
- Journey/eval: not run in this change; staging walk after deploy.

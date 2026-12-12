# Sending without campaigns

Decision (maintainer, 2026-12-12): the recruiter never meets "campaign" or "sequence". To them it is
"send these people a message"; they may ask for a later time, and when the agent schedules instead
of sending now it says when. Status questions ("how many went out, how many are left, is it paused")
are answered in plain words.

## Phase 1 (this change)

1. Words. Every recruiter-facing string (web, phone, approval card titles) that says campaign,
   sequence, lead or provider says what happens instead: emails, sent, scheduled, saved emails.
   The menu page is "Sent emails".
2. No campaign building by hand. Remove "New sequence" (account page and role page), "Build from
   scratch" and "Clone". The role page keeps one "Draft emails" button that asks the role agent;
   saved drafts can still be opened and edited, and sends still go through the approval card.
   Columns that never had data (Privacy, Clicked, Created) go.
3. Agent words. The shared recruiter-language rule (recruiting-defaults, its proposed.md copy and
   the bundle) already forbids vendor and internal names; extend that one rule with the send words:
   no campaign/sequence/lead, say when a send is scheduled rather than immediate, answer send status
   from the stored records in plain words.
4. A catalog test keeps the words out: recruiting-surface msgids and their zh-CN text may not say
   campaign, sequence, lead, provider or a hidden vendor name (`namesSupplier`).

## Phase 2 (next)

The "Sent emails" page lists people, not saved email sets: one row per person with role, last email
sent, next scheduled email and its time, and replied / paused / stopped / bounced. That needs one
account-level read of per-person send state through the shared read path (read-standard), so it is
its own change.

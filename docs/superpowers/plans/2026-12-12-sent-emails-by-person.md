# Sent emails by person

Phase 2 of [sending without campaigns](2026-12-12-sending-without-campaigns.md). The recruiter's
model is "I emailed these people". The Sent emails page should list people, not saved email sets.

## Goal

The account page, and the role page filtered to one role, show one row per person emailed or
waiting to be emailed:

| Person | Role | Last email | Next email | Status |
|---|---|---|---|---|
| name, address | role title | subject, sent time | subject, scheduled time or "after a reply-free gap" | waiting / sent / replied / paused / stopped / bounced |

Opening a row goes to that person's correspondence, which already exists. Kruit and the role answer
"what went out, what's still waiting" from the same rows.

## Why a stored table

Today per-person send state lives only at the mail service. The role page reads leads live
(`getRecruitingRoleCampaign` with `leadCursor`), which means a provider call while answering. The
read standard ([2026-12-10-read-standard.md](2026-12-10-read-standard.md)) forbids that for new
reads: shown state is stored when it changes, one server function per count.

## What already exists (reuse first)

The Contacts read model (`recruiting_contact_people` and `recruiting_contact_person_roles`, built by
`recruiting_contacts.build` from `productMailSql`) already holds, per person and role, the last
email sent and the last reply. It takes them from:
- confirmed send receipts (`external_effects.campaignContactReceipt`: named recipients plus
  delivered times from activate/get_campaign);
- Gmail send receipts;
- stored inbox messages.

A people list of everyone emailed is therefore a filtered Contacts read: people with
lastContacted, or named on a confirmed send. It needs no new table for "who" and "last sent".

What it lacks is the state only the mail service knows:
- waiting, with the next send time;
- paused or stopped;
- bounced or unsubscribed;
- delivery for sends nobody re-read after they were queued.

The table below holds only those, and the Contacts build joins it as one more source.

## Design (to agree with the data-layer owner first)

1. **Table `recruiting_outreach_people`.** It holds only the provider-side state. One row per
   (account, role campaign, address):
   - roleId, candidate key, address
   - status
   - last sent step and time
   - next step and its earliest time
   - replied at, bounced at, stopped at
   - observedAt, sourceRevision

   Written in two ways:
   - our own send receipts (confirm, activate, pause/stop), in the same transaction as the receipt;
   - a background job per role campaign in the existing job reconciler that pages the provider's
     lead list. It runs on a reply push, on the provider's lead webhooks (notify, then fetch), and
     about every 15 minutes while a campaign is sending. It is never run per page read.

   The change trigger on this table fires only when something other than observedAt changed, so a
   sync that sees nothing new refreshes no page. That rule comes from the 12-12 storm fix.
   CRM-linked campaigns keep their own source, `recruiting_crm_leads` (lastContactAt/lastReplyAt
   from the CRM sync). The read joins those rows in as a second source, labelled, rather than
   copying them, so each fact keeps one writer.
2. **One read.** `recruiting.sentPeople` takes account or role, cursor and status filter. It stays
   within its statement budget (added to STATEMENT_BUDGETS in apps/api/src/read-budgets.ts, never to the
   provider debt list), makes no provider call, shows each row's observedAt as freshness, and is refreshed by the recruiting-change
   signal on this table only.
3. **Pages.** AccountSequences and SequenceTab show people rows. Email-set details stay one click
   away, under "Emails", for editing an unsent draft.
4. **Agent.** The send tools' delivery state reads the same rows, so chat and page agree (P5-like
   single source).

## Out of scope

- Buying mailboxes.
- Changing the send path or confirmations.

## Tests

- Postgres test for the writer: a receipt and a sync both land, and the newer observation wins.
- Read budget test.
- Web e2e on the people table.
- Journey: send-at-night and batch-send-own-roles ask "what went out" and get the page's numbers.

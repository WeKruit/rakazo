# Email that works like the recruiter's own Instantly use

## Why

On prod a recruiter asked for a test email. The agent had no way to send one except putting the
recruiter into the role's sending list and starting it, so the role's emails went live, its
follow-ups could no longer be changed, the test waited in the sending queue for nine minutes, and
the agent explained "active", "paused" and "locked" to the recruiter.

The recruiter's earlier setup (Claude Code with Instantly) never did that. Its own account of how it
works (thread "Fix email sending to match Grokbot", 12-16):

- A test is a separate email to the recruiter, built from the saved copy. The role's emails stay a
  draft and stay editable.
- The role's emails are changed in place, also while they are sending (13 sending email sets were
  edited on 11-16 without pausing), by writing the whole sequence and reading it back.
- Recruiters see emails, never the sending machinery.

Provider facts (Instantly API v2 docs):

- `POST /api/v2/emails/test` sends a preview from a connected mailbox at once, creates nothing in
  the campaign or the unibox; 10 requests a minute per workspace.
- `PATCH /api/v2/campaigns/{id}` updates `sequences`; the docs name no status restriction and note
  that adding a step to a launched campaign is allowed (`skip_lead_reactivation`).

## What changes (one class: "every send is the role's campaign activation")

1. `send_test_email` (new Instantly tool, one confirmation card each time; user decision 12-16
   "可以弹"). It sends the role's saved emails (step 1 by default, any steps asked) from the role's
   own sending mailbox to the addresses given, filled in for one person when asked, with
   "[Test] " before the subject. The card shows exactly those emails; the send uses the emails the
   card stored. Nothing in the role's sending changes. Shared stage: only @wekruit.com recipients.
2. `change_role_emails` (new, one card). Writes the role's whole email sequence onto its sending
   campaign whatever its state, the way `ensure_role_campaign` already writes a draft, then reads it
   back. `ensure_role_campaign` keeps refusing copy on a sending campaign and says so as a fact.
3. The outreach skill says a test goes by `send_test_email`.

Not changed: first emails and follow-ups to people already emailed (activate card, reply in thread,
already in place); adding people to a sending role (already staged and sent through the activate
card).

## Mechanism and sources

Tools and their cards are the existing connector tool + send card path (`ConnectorTool`, send
effect, `prepareSendCard`), no new runtime mechanism. Agent SDK: tools are the documented way to
give the agent a capability (https://code.claude.com/docs/en/agent-sdk/custom-tools); approval is
the existing permission card (https://code.claude.com/docs/en/agent-sdk/permissions).

## Tests

- Unit: the test email composition (templated and plain first step, follow-ups, filled for a
  person) and the stage recipient check; the owned-REST boundary for `/emails/test`.
- Journey: `test-email-then-change-follow-ups` (mailbox account) — test email, change follow-ups,
  second test, nothing sent to candidates, no "campaign/active/paused" words.

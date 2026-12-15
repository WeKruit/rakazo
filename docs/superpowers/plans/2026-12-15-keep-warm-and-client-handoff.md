# Keep-warm people and client hand-offs (PM review 12-15, class E part 2)

Source: PM "recruiter's day" review 12-15 (D05, D08, D10, T16, T18, T23–T27). The Today list and
"remind me if no reply" are another thread (`recruiting.today`, branch `claude/project-thread-83cjcw`).

## How mature tools do it (adopted)

- Greenhouse / Lever / Gem: a private "follow" or "favorite" per user, separate from pipeline stage
  and from the client shortlist; a "log activity" (call, meeting, LinkedIn message) entry on the
  person's activity feed; a "last contacted" line on the profile across jobs; client submittals
  carry a written summary per person. Gem's "nurture" list is opt-in per person, never automatic.
- We adopt: star = private to the recruiter, per role, or account-wide "keep warm" when chosen;
  logged contacts are activity items, never fake email records; the export carries the reasons.

## Rules

- One business function per operation in `packages/db`, called by the page RPC and the agent's
  `recruiting_notes` / `recruiting_reminders` tools (K14 "UI action = chat action").
- Scope is always shown: "This role" vs "All roles (keep warm)".
- A star changes nothing else: no grade, shortlist, stage, email lookup, search or send.
- Logging a contact closes only the reminders the recruiter picks.

## PR 1 — star, keep warm, off-platform contact, cross-role hint

1. Migration: `recruiting_candidate_focus` (owner, role or null, candidateKey, reason) and
   `recruiting_contact_touches` (owner, role or null, candidateKey, channel, happenedAt, outcome,
   nextStep, createdByBotId); change-signal triggers like the other recruiting tables.
2. `packages/db/src/recruiting-candidate-focus.ts`: set/clear/list focus (with "no next step" =
   no open reminder), `listFocusWithoutNextStep(prisma, actor)` for Today, log/list touches,
   `personContactSummary` (other roles' last contact from the Contacts read model + touches).
3. Contracts + RPC `recruiting.focus.*`, `recruiting.touches.*`; tool ops `focus`, `log_contact`.
4. UI: star button + reason in the profile header with scope; Candidates filter "Starred" /
   "No next step"; Activity shows logged contacts and a "Log a contact" form; header hint
   "Last contacted … in another role".
5. Postgres test for scope/isolation and reminder closing; eval journey `chat-star-and-log-call`.

## PR 2 — client hand-off

1. `recruiting_reminders.party` ('client' | 'candidate', nullable).
2. Export: preview with editable "Why recommended / To confirm / Evidence date" per person; same
   core CSV function for page and agent; unknown stays unknown; no internal notes.
3. "Sent to client" in the export dialog creates two independent reminders (client feedback,
   candidate update); closing one leaves the other.
4. Weekly check = Today row from `listFocusWithoutNextStep` (other thread) + the filter above;
   no background job.

# Recruiter-chosen standing send approval

**Goal.** A recruiter who says "contact them directly, stop asking me" can choose, on the send card
itself, to let this role send the same kind of email without a card from now on. The recruiter
decides; nobody else turns it on (maintainer's decision, 2026-12-12). The recruiter sees and revokes
the choice in Settings.

**Why.** In the three sample recruiter conversations (12-11) the strongest complaint was being asked
again: "为啥还需要我确认啊？", "Do them automatically don't need my permission", "start all of them
you have my permission". Today every outside send is one card per batch (P17), with no way for the
recruiter to say "don't ask again".

**Industry pattern.** Claude Code permission prompts: "Yes, and don't ask again for <command> in
<project>" writes a scoped allow rule the user can review and remove in `/permissions`. Rakazo
already has the same mechanism (`ActionApprovalRule`, "Always allow this tool" on approval cards,
Settings > approval rules); sends are the one place it is switched off (`oneTimeOnly` in
`approval-ask.ts`). This plan scopes it instead of switching it off.

## Design

- **Scope.** One rule = one recruiter (`createdByUserId`) + one role conversation + one send kind
  (the send's stored kind: first email, reply, follow-up). Stored as an `ActionApprovalRule` with
  `effect: "always_allow"`, `matchKind: "role_send"`, `matchValue: "<threadId>:<send kind>"`. No
  migration (`matchKind` is a string column). Never matches anything in `resolveActionApproval`
  (its switch has no case for it), so no other tool is relaxed.
- **Choice.** Recruiting send cards (not reply cards with an edited body, not calendar, not sender
  setup) get a third action `always` labelled "Send, and don't ask again for this role". Pressing
  it approves this send and stores the rule; only the run's own user may press it (existing check).
- **Use.** `createSendConfirmation.decide` (confirmation.ts), after claiming the effect and before
  showing a card, looks up a matching rule for `scope.userId` + `scope.threadId` + kind. If found,
  it marks the effect approved with `result.standingApproval = { ruleId, chosenAt }` and returns
  `confirmed`. Code reads only these structured fields (P9). Every other guard stays: stage
  internal-only delivery, plan limits, spend limits, duplicate protection, external-text refusal.
- **Revoke.** Settings lists the rule ("Send <kind> for <role> without asking") with delete.
- **Instructions.** P17 in AGENTS.md and the send rule text name the standing choice in the same PR
  (P10). No new prompt sentence telling the agent when to send.

## Steps

1. Red test: `confirmation` with a matching role_send rule confirms without a card and records
   `standingApproval`; a rule for another role or kind still shows the card.
2. Implement the lookup in a focused module (`standing-send-approval.ts`) used by confirmation.ts.
3. Red test (postgres): answering `always` on a recruiting send card stores a role_send rule and
   not a tool rule.
4. Card action + label (approval-ask.ts), answer handling (events.ts), Settings label.
5. AGENTS.md P17 text.
6. Eval: `sample-stop-asking-me` on a branch backend: before = one card per batch; after = recruiter
   presses "don't ask again" once, follow-up goes out without a card.

Out of scope: quiet hours, all-roles scope, revoking by chat (follow-ups if recruiters ask).

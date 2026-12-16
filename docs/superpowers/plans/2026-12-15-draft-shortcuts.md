# Draft shortcuts implementation plan

**Goal** Let a recruiter try an answer before sending it from an empty chat or question field.
**Architecture** Use the existing thread suggestion and the latest answerable question. Render one shared fill control in the existing React fields and keep the existing answer path.
**Spec** M1 in [the recruiting board](../../wekruit/recruiting-kanban.md).

## Review focus

Protect Chinese composition, focus traversal, pending approvals, drafts across card changes and late suggestions.
Use the [WAI button pattern](https://www.w3.org/WAI/ARIA/apg/patterns/button/) for pointer and keyboard activation. Preserve the existing in-field Tab shortcut and offer Escape to return to ordinary text entry.

## Steps

- [x] Extend thread and web tests. Check that the missing choice fallback, Space and pointer activation fail before implementation.
- [x] Reuse the latest-message checks. Require an explicit prediction and preserve the full draft. Keep form, secret, review and approval flows separate.
- [x] Wire a shared draft-only interaction into Composer and AskCard. Exercise edits, activation and dismissal, then verify the diff and record test scope on M1.

## Prediction revision

The ordering experiment exposed a gap. A recommended option may lose the conditions in its description when copied. The recruiter wants an AI prediction of their own words. Remove the positional fallback.

- [x] For regular human turns consume the documented [Agent SDK prompt suggestion](https://code.claude.com/docs/en/agent-sdk/typescript#sdkpromptsuggestionmessage) after the result. Tie it to the visible message, ignore other turns and let the SDK abstain.
- [x] For a question that can pause and close its session, let the same model supply an optional complete draft with its question. Omit ambiguous replies, approvals, secrets and forms. Never fill from a label.
- [x] Exercise the pinned SDK against a local protocol fixture, replay late events and reordered choices, and recheck both input fields. Report live-model latency and content quality separately from protocol checks.

### Validation before release

Run paired real-model conversations on an isolated branch or stage with no real candidates or sends. Include the first turn, ordinary exchanges, the same question with choices reversed, uncertain preferences, delayed results, Chinese follow-up conditions and a sensitive approval. Record the number of eligible turns, suggestions shown, output latency from result to suggestion, and the fraction of shown suggestions that a recruiter could use unchanged. Compare final edits against the original constraints. Report omissions separately from wrong suggestions. Block on any wrong-thread suggestion, implicit approval, lost explicit restriction or automatic send. Compare matched sessions with prediction on and off for usage and extra time to the main reply.

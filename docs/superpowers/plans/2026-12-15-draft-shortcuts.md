# Draft shortcuts implementation plan

**Goal** Let a recruiter try an answer before sending it from an empty chat or question field.
**Architecture** Use the existing thread suggestion and the latest answerable question. Render one shared fill control in the existing React fields and keep the existing answer path.
**Spec** M1 in [the recruiting board](../../wekruit/recruiting-kanban.md).

## Review focus

Protect Chinese composition, focus traversal, pending approvals, drafts across card changes and late suggestions.
Use the [WAI button pattern](https://www.w3.org/WAI/ARIA/apg/patterns/button/) for pointer and keyboard activation. Preserve the existing in-field Tab shortcut and offer Escape to return to ordinary text entry.

## Steps

- [x] Extend thread and web tests. Check that the missing choice fallback, Space and pointer activation fail before implementation.
- [x] Reuse the latest-message checks. Offer the first ordinary choice only when there is no saved suggestion. Keep form, secret, review and approval flows separate.
- [x] Wire a shared draft-only interaction into Composer and AskCard. Exercise edits, activation and dismissal, then verify the diff and record test scope on M1.

# Tab suggestion replay and reload

**Goal** Keep a predicted reply attached to its original answer while the recruiter's grant is current. Keep the conversation and question cards usable when a grant is absent.

**Scope** PR #2506 uses Claude Agent SDK prompt suggestions. This change covers the existing thread subscription, snapshot and web cache only. It does not start model calls or send messages.

1. In the router subscription test, replay a missing grant, failed read, re-grant, card and valid prediction. Share the snapshot grant check in thread-target.ts with the stream. Require the current disclosure for the same actor and an event no older than its grant.
2. Use saved-threads.test.ts to check both legacy rows and new saves. Save the conversation and a refresh marker without the prediction text. On reopen, paint that conversation immediately and read the authorized snapshot. Keep the head-only shortcut for other threads. Exercise both paths in Shell.test.tsx.
3. Test both changes of consent in SettingsOverlay.test.tsx. Clear prefetched snapshots and prevent late responses restoring a draft while consent is off. Keep card replies and recruiter edits.
4. Check the affected API, web and worker suites, types, database projections, and feedback through the composer. The Stage release must check real suggestions, skips, timing and accepted events separately.

## Inbox and docked Kruit follow-up

The Inbox opens StackedConversation. It uses its own textarea and bypasses the composer that handles suggestions. The browser regression on both viewport widths at ffcd38175 reaches the answer but leaves that field empty with its ordinary placeholder.

- Reproduce with the stacked conversation subscription and an eligible reply. Cover a live event, reload, immediate revocation, an old response, and an editable draft.
- Reuse currentReplyDraft, useDraftSuggestion, the draft store and feedback RPC. Limit predictions to the newest ordinary answer. Follow React's [effect cleanup guidance](https://react.dev/reference/react/useEffect#fetching-data-with-effects) when consent changes. Keep the user's edits across changes.
- Use the existing web Playwright fixture at desktop and narrow widths. Verify the template and copied text in the local integration, then verify real generation and acceptance separately on the reviewed Stage version.

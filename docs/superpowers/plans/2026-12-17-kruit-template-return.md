# Kruit template return implementation plan

**Goal:** Preserve the complete recruiter-facing answer from a standalone writing delegation through structured output and conversation readback.

**Architecture:** Keep the existing native Agent delegation, SDK structured output and persisted message projection. Treat the SDK's validated final output as the final answer rather than replacing it with earlier text. No text filters or canned drafts.

**Tech stack:** TypeScript, Claude Agent SDK, Vitest, existing simulated customer and Playwright harnesses.

**Spec:** A Chinese recruiter asks in Kruit for a post-interview follow-up template. They must receive copyable full wording, retain it after refresh, see no private specialist names and send nothing.

## Constraints and review focus

- No deployment, merge, live mail, paid search or shared-account changes.
- Synthetic fixtures establish transport correctness, not autonomous model or real integration acceptance.
- Preserve distinct responses, silent final replies, cards, native delegation and ordinary role queries.
- Historical nightly artifacts are unavailable locally; do not claim their SDK payload or root cause is known.
- Read SDK overview and structured-output documentation before changing runtime delivery: https://code.claude.com/docs/en/agent-sdk/structured-outputs.

## Tasks

- [x] Reproduce a final structured template lost behind earlier closing text in the existing driver test. Cover separate native response frames and a delegated result.
- [x] Use validated final structured output without substituting prior prose. Run the existing driver and specialist suites, preserving deduplication. Include choice visibility feedback for a distinct earlier acknowledgement.
- [x] Add the natural Chinese template case to the existing capability journey catalog.
- [ ] Verify full draft, private names, refresh and zero sends in subsequent authorized model acceptance.
- [x] Exercise Kruit's ordinary web entry and reload using isolated API fixtures; report separately from backend persistence and model behavior.
- [x] Update the owning M1/M3 card and lesson and run standard checks.
- [x] Publish a small PR to main with exact evidence and remaining Stage requirements.

## Follow-up verification

- [x] Exercise acknowledgement and full wording as separate visible messages through the original composer. Verify that a repeated final reply reuses the streamed identity. On PostgreSQL, read back both messages, replay the final reply and read again.
- [x] Capture the actual document before and after a browser reload in the same simulated-customer journey, using Playwright's [page.reload](https://playwright.dev/docs/api/class-page#page-reload). Retain fresh-account evidence with `--keep-data` and skip global and per-play deletion. Include the ordinary roles question as a control.
- [x] Document release requirements. Live execution remains with the existing release process. Keep the shared window exclusive, confirm the deployed revision before and after, and retain the release owner's previous healthy revision for rollback.

## Isolated replay on a release build

- [x] Reproduce the ordinary template play reaching the first account read without enrolling the fresh account or disabling connectors. Use a fake transport and operator only.
- [x] Reuse the existing operator enrollment and integration restrictions in an explicit isolated Stage play outside the release canary. Refuse a missing route, non-test target, paid journey or reused account. Check the route before the first turn and preserve the global cleanup guard alongside the separate Stage login change.
- [x] Run the enrollment tests, fresh-account transport controls, browser fixture and development checks. Keep the owner’s model cost and deployment checks separate.

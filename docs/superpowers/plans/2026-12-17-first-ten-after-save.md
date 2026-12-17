# First ten after requirement save implementation plan

**Goal:** A newly opened, authorized role starts its first search when its requirements are saved, without a second search question.

**Architecture:** Reuse the recruiting role tool and its assigned connector definition. The saved request provides authorization, the original recruiter message provides the query, and the existing search reservation/effect ledger enforces budget and duplicate protection. No text classification or new scheduler.

**Tech stack:** TypeScript, native recruiting tool catalog, Vitest, existing simulated-customer journeys.

**Spec:** AGENTS.md P6, P9, P14, P19 and the first-ten sourcing requirement.

## Constraints and review focus

- Automatic dispatch is bound to the original opening source and the newest recruiter message identity, including steering within the same SDK run; a later clarification remains model-driven.
- A missing/stopped request, prior search, completed first ten or pending calibration never triggers a dispatch.
- Only a successful requirements save can trigger; reads, title edits and failed saves do not.
- Stable request-scoped connector invocation prevents repeated saves or concurrent callbacks from buying twice.
- The original caller and assigned connection remain scoped; downstream spend admission remains authoritative.
- Offline fixtures prove branching only. Real search and natural recruiter behavior remain unverified until authorized Stage acceptance.

## Tasks

- [x] Extend the existing catalog test with first-save dispatch, no-authorization, stopped, running and replay cases; run red.
- [x] Add a focused first-search helper and invoke it after the role save through the existing assigned connector definition.
- [x] Add a natural opening/save journey and retain an explicit no-search mail-drafting control; no paid run in this task.
- [x] Run affected unit suites and development-standard check; independently review the diff.
- [ ] Publish a small PR against main; Stage acceptance remains separate.

**References:** Existing connector ledger and assigned tool catalog; https://docs.stripe.com/api/idempotent_requests; https://code.claude.com/docs/en/agent-sdk/custom-tools.

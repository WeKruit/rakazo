# Isolated Tab QA account implementation plan

**Goal** — Allow one disposable recruiter to use the current test model lease without sharing a gate identity or creating another budget.

**Architecture** — Extend the operator's Stage-only lease command. Keep the existing product model gateway, role and candidate reads, and browser UI. Publish enrollment only after checking a newly created account's private space and committing its restrictions. Use an exclusive claim under the lease following the existing [directory creation pattern](https://nodejs.org/api/fs.html#fspromisesmkdirpath-options).

**Tech stack** — Node.js, PostgreSQL and the existing loopback lease.

**Spec** — [Acceptance README](../../../infra/acceptance/README.md) and [release rules](../../../AGENTS.md).

## Constraints

- Only the release operator runs reviewed tools. Keep the deployed revision and the operator tool revision separate in the evidence. No production, customer, shared account or gate changes.
- Check a fresh ordinary identity with a single private space and no prior runs before any model request or consent. Use only synthetic records. Permanently fail this setup attempt on a missing restriction. Use normal account cleanup, never fall back to another identity.
- Disable all connectors and remove the disposable account's provider endpoints. Two background profile readers select by endpoint even when a connector is off. Disable web, research, scheduling and outbound capabilities on this account. Keep candidate reads available.
- Use one browser context under the release operator's private storage per [Playwright isolation guidance](https://playwright.dev/docs/browser-contexts). Keep provider consent, hard cost accounting, before/after readback and runtime health checks separate from enrollment.

## Checks

- [x] Exercise the operator command against a migrated local database with synthetic fixtures. Reject a non-test environment, wrong user, shared space, prior activity, incompatible account, repeated enrollment, stale gateway and configuration drift.
- [x] Confirm the gate identities keep the existing admission rules. Verify no second lease, no new provider call and no changes to the application or the release gate definitions.

## Operator contract for a shared Tab wave

Use `health <lease>` for startup liveness only. The existing operator maps each gate email to its enrolled user ID and restricted space. Only after restriction can it call `verify <lease> <userId> <email> <spaceId>` for that actor. A liveness check cannot acknowledge either gate. Use `verify-tab <lease> <userId> <email> <spaceId>` for the private recruiter. The account marker, write-once claim, generation and authenticated reply-check capability must agree. Never repair a broken binding by enrolling another account. Pair this tool with the reviewed Stage runtime before starting a real wave.

Only for this quick wave set `RAKAZO_STAGE_MODEL_WAVE=tab` on the operator process with its existing enrollment command. No deployment setting is needed. The two disposable logins gain the `leased-` prefix. Require those tagged addresses at enrollment. The independent full gate keeps its original names and never calls the quick-wave enrollment hook. Neither the journey name nor any step, assertion, sample or success rule changes.

## Private space binding

- [x] Extend the existing database fixture to require the original space after enrollment. Replacing the actor file or space claim must invalidate verification.
- [x] Record a write-once digest of the binding and verified space only after the restriction transaction commits. Before that point the worker must refuse to start. Keep the identity check in restrict. Verification must not reapply restrictions or substitute gateway health for an account check.
- [x] Verify the matching runtime rejects a different space on open and reuse. Retain the existing live membership and restriction checks.

# Stage account cleanup implementation plan

**Goal** — Remove this run’s disposable memory and canary accounts if preparation fails.

**Architecture** — Register cleanup as soon as creation returns an ID, following the [Playwright fixture teardown pattern](https://playwright.dev/docs/test-fixtures#execution-order). Use the existing account client and the canary’s deferred cleanup. Keep the normal scoring, evidence and retention policy.

**Scope** — Node test harness, [acceptance guide](../../../infra/acceptance/README.md). No outbound sends or live accounts in tests.

## Checks

- [x] Exercise failed enrollment, sign-in, restriction and role preparation with synthetic accounts. A failed creation must never delete anything.
- [x] In infra/acceptance/fixtures/stage-model-enrollment.mjs, authenticate only the new account and match its ID before cleanup. Prevent repeated deletion. Surface a cleanup failure without printing credentials.
- [x] In regression.mjs and simulated-customer.mjs, protect setup and preserve cleanup after judging. Leave shared accounts alone.
- [x] Run the enrollment tests, simulate setup failures again, check both scripts and the development standard.

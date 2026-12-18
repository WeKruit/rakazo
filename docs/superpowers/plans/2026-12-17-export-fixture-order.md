# Export fixture ordering

**Goal** Exercise the real bot export in case 9 after both local model introductions have completed.

**Scope** Modify the existing fixture in packages/testkit/src/journeys.postgres.test.ts. Use the readiness barrier already provided by rpc and waitForBotIntroFromCreate. Follow the dependency ordering used in [Playwright fixtures](https://playwright.dev/docs/test-fixtures#execution-order). No sleep, runtime change or additional retry is needed.

1. Use the original timeout trace to identify the second create response and the unfinished introduction. Confirm the test never reached export.
2. Let both bots finish their introductions on the emulator. Register the extra synthetic connection before pinning the second model. Keep both writes, the stop, export, exclusion checks and model completeness check intact.
3. Run case 9 in isolation using the original deadlines. Observe the actual RPC response separately. Inject an invalid export request and a contaminated manifest in disposable controls and confirm that each fails.

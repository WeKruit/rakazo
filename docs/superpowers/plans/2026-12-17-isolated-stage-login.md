# Separate the Stage browser checks from test account provisioning

Smoke and page checks share a login with the account creator. A previous browser
session can also select the wrong workspace. Keep the existing checks, URLs,
latency budgets, receipts and rollback path. Use an opt-in test-only login with
a fresh [Playwright browser context](https://playwright.dev/docs/browser-contexts).
Verify the signed-in ordinary account through the existing me response before
opening the application. Never use the saved owner session in this mode.

1. Extend the existing isolation tests with a stale session, missing credentials,
   an owner login, a wrong identity and the existing unconfigured path.
2. Share one login selection between smoke and home-load. Other journeys keep
   their existing provisioning login. Exercise the scripts against local fixtures.
3. Obtain release tooling review before running a Stage deployment.

For this opt-in run set `RELEASE_TARGET=test`, `RAKAZO_ISOLATED_QA=1`,
`RAKAZO_QA_CREDENTIALS_FILE` and `RAKAZO_QA_USER_ID` on the release process only.
Use a private mode 0600 JSON file outside the checkout with the temporary
account's email and password fields. Keep the owner login for provisioning.
Verify all four settings and the ordinary account identity before deployment.
The browser and copy check use the isolated login. They never reuse the
provisioning session. The final idle-copy check still fails on leftover copies.
Only explicitly created copies and the current play's own accounts may be
deleted. Shared account housekeeping remains outside this run.

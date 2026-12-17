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

For an isolated test run export `RELEASE_TARGET=test`, `RAKAZO_ISOLATED_QA=1`,
`RAKAZO_QA_EMAIL`, `RAKAZO_QA_PASSWORD` and `RAKAZO_QA_USER_ID` in the release
process only. Source them from the temporary account created by the release
owner. Keep the existing owner credentials for provisioning. Check that the
account contains only synthetic fixtures before running the checks. Incomplete
settings, a mismatched identity or an owner session fail the check.

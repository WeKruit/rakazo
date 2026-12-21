# Web

Recruiter screens live in `src/features/<area>`. Shared chrome lives in `src/shared`. The product name on the screen is WeKruit.

The app calls the API through the contracts client. It does not import the API server, the agent, or the database.

Test: `pnpm --filter @rakazo/web exec tsc --noEmit -p tsconfig.json`.

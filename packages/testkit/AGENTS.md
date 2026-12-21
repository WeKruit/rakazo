# Test kit

Offline and local harnesses for journeys and isolation. `infra/acceptance` is the other home for acceptance checks.

A simulated customer uses the deployment's own model only when a journey is run on purpose. This package does not send mail.

Test: `pnpm --filter @rakazo/testkit exec tsc --noEmit -p tsconfig.json`.

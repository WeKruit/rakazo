# Adapters

Host code that still calls the agent runtime: the connector, send confirmation, and the job host. New business writes go in `@rakazo/domain`. New vendor HTTP goes in `@rakazo/providers`.

`adoptCardConfirmation` is the one confirmation write for a send card. A cancelled card and a replay do not send a second time.

Test: `pnpm --filter @rakazo/adapters exec tsc --noEmit -p tsconfig.json`.

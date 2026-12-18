# Cross-package database fixture type checks

Keep the existing strict project graph, its three cross-package test inputs and all production contracts. Follow [TypeScript narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html) for replayable JSON and discriminated cases. Use the existing contract types and fail on unexpected interactive events.

1. Compare the unmodified type failures with the isolated adapter fixture changes using the locked repository compiler and the package scripts.
2. Fix fixture assumptions at the shared boundaries in recruiting-calibration.postgres.test.ts, recruiting-exa-evidence.postgres.test.ts and recruiting.postgres.test.ts. Check the resulting diagnostic groups after each layer. Do not weaken assertions or widen types to conceal unreachable cases.
3. Check the exact final tree with the database package command. Review runtime verification separately on the standard isolated test runner. No external models, provider calls or live data are part of this diagnostic.

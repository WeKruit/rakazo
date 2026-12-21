# Contracts

RPC names, shared Zod schemas, and the client the web and mobile apps call. Any layer may import this package.

A schema change that the web and a tool both read stays here. A tool-only description stays in `packages/agent/tools`.

Test: `pnpm --filter @rakazo/contracts exec tsc --noEmit -p tsconfig.json`.

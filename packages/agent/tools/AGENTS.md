# Tools

One folder per exposed tool, plus `_kit` and `registry.ts`. `pnpm gen:tools` writes `TOOLS.md`.

A tool calls a domain operation. It does not import `db` or `providers`. `tools.snapshot.json` is the contract and stays byte-identical unless that contract changes.

Test: `pnpm exec vitest run packages/agent/tools`.

# Tools

One folder per exposed tool, plus `_kit` and `registry.ts`. Keep parameter lists, required fields and limits in the input schema. Describe the outcome and how to recover in the tool. Skills describe when to use it. `pnpm gen:tools` derives both the operation inventory and the snapshot. Review both diffs.

A tool calls a domain operation. It does not import `db` or `providers`. `tools.snapshot.json` is the contract and stays byte-identical unless that contract changes. `role-capabilities.ts` is the role's invocable list; `pnpm check:catalogs` checks `ROLE-CAPABILITIES.md` against it.

Run `pnpm gen:tools --check` and `pnpm exec vitest run packages/agent/tools packages/adapters/src/lazy-tool-catalog.test.ts`.

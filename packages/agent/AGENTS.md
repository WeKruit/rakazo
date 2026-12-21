# packages/agent

This package owns Claude Agent SDK wiring, the tool registry, prompts and skills.

Edit a recruiting procedure in `skills/<slug>/SKILL.md`. Run `pnpm gen:skills` to update the runtime data, plugin export and English review blocks. Review the resulting diff and keep translations aligned. The numbered headings in the delivery evaluation preserve the published skill order.

| Folder | Owns | May import |
|---|---|---|
| `src/runtime/` | Sessions, hooks, compaction, hand-offs. SDK imports stay in the implementation behind `runtime/contract.ts`. | tools, input, domain, contracts |
| `src/hooks/` | SDK hooks used by the runtime | same as runtime |
| `src/input/` | One turn of recruiter input turned into SDK content | runtime entry, domain, contracts |
| `src/prompts/` | System prompt text and its assembly | contracts |
| `tools/` | One contract per tool, `_kit` and `registry.ts`. Run `pnpm gen:tools` after changing the exposed contract. | domain, contracts. Never `db`, never `providers` |
| `src/tools/` | Executes the selected operation using its registered definition | domain, contracts |

`src/index.ts` re-exports the runtime entry. Adapters reach a file as `@rakazo/agent/<path>`. Adapters files that the runtime still calls are `@rakazo/adapters/modules/<path>` until they move to domain or providers.

Test: `pnpm --filter @rakazo/agent check` and `pnpm exec vitest run packages/agent/src`.

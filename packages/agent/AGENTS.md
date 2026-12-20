# packages/agent

The recruiting agent: Claude Agent SDK wiring, the tool registry, prompts, and skills.

| Folder | Owns | May import |
|---|---|---|
| `src/runtime/` | Sessions, hooks, compaction, hand-offs. SDK imports stay in the implementation behind `runtime/contract.ts`. | tools, input, domain, contracts |
| `src/hooks/` | SDK hooks used by the runtime | same as runtime |
| `src/input/` | One turn of recruiter input turned into SDK content | runtime entry, domain, contracts |
| `src/prompts/` | System prompt text and its assembly | contracts |
| `src/tools/` | One folder per tool, plus `_kit` and `registry.ts` when the registry lands | domain, contracts. Never `db`, never `providers` |

`src/index.ts` re-exports the runtime entry. Adapters reach a file as `@rakazo/agent/<path>`. Adapters files that the runtime still calls are `@rakazo/adapters/modules/<path>` until they move to domain or providers.

Test: `pnpm --filter @rakazo/agent check` and `pnpm exec vitest run packages/agent/src`.

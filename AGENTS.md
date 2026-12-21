# AGENTS.md

WeKruit is the recruiter's product. This file is the map. The documents it names are binding.

## Read before editing

- Product principles P1–P27, verbatim: `docs/product/principles.md`.
- Design principles: `docs/product/design-principles.md`.
- Development standard and repository conventions: `docs/product/development.md`.
- Where code lives: `docs/CODE-MAP.md`.
- One write per operation: `docs/operations.md`. The parity test fails when a tool or RPC procedure is missing from that list.
- Lessons: `docs/LESSONS.md`. Index: `docs/lessons/index.md`.
- Interface decision: `docs/decisions/2026-12-20-interface-alignment.md`.

The closest `AGENTS.md` to a file says what that folder owns. Do not copy this map into it.

## Layers

Imports go down. `pnpm check:layers` enforces it. The known-violations baseline may only shrink.

| Layer | Folder | May import |
| --- | --- | --- |
| UI | `apps/web`, `apps/mobile` | contracts, core, ui packages |
| API | `apps/api/src/routes`, `apps/api/src/webhooks` | domain, auth, contracts, core |
| Agent | `packages/agent` | domain, contracts. Tools do not import db or providers |
| Domain | `packages/domain/<area>` | db, contracts, core. Not apps, agent, or adapters |
| Storage | `packages/db` | contracts. Production source does not import domain |
| Providers | `packages/providers/<vendor>` | contracts, logging. Not adapters, db, agent, or domain |

`packages/contracts` and `packages/logging` may be imported from any layer. `packages/core` stays pure.

## Where a change goes

- A recruiter screen goes in `apps/web/src/features/<area>` or `apps/mobile`. The product name on those surfaces is WeKruit.
- An RPC procedure goes in `apps/api/src/routes/<area>`. `router.ts` only composes routes. Provider HTTP webhooks go in `apps/api/src/webhooks/`.
- A business write goes in `packages/domain/<area>`. The route and the tool call that function. They do not each grow a copy.
- A tool contract goes in `packages/agent/tools/<name>`. `registry.ts` is the list. `pnpm gen:tools` writes `TOOLS.md`.
- A vendor HTTP call goes in `packages/providers/<vendor>`.
- The only gates are send confirmation, the monthly spend cap, stage delivery, and security. Tag the line `// allowed-gate:` with that kind.

Keep `@rakazo/*` package names, the `rakazo_actor` database role, and `RAKAZO_*` environment variables. Those are internal names.

## Commands

- Typecheck a package: `pnpm --filter <name> exec tsc --noEmit -p tsconfig.json`
- Layers: `pnpm check:layers`
- Standard: `pnpm check:standard --base origin/main --body-file <pr body>`
- Unused files and exports: `pnpm check:unused`
- Unit tests: `pnpm exec vitest run <path>`
- Acceptance unit tests: `node --test infra/acceptance/<file>.test.mjs`
- Local journeys: `pnpm test:local -- --cases <names>`

## Keep until a production check says otherwise

- Production uses `AGENT_RUNTIME=pi` (verified 2026-12-20). Recruiting runs through Claude. Keep the Pi launcher for the other sessions while it is in use.
- Prisma tables and migrations, until a production row count says a table is empty.
- `expo-push` for mobile, `infra/updater` for Compose, `packages/testkit`, and `infra/acceptance`.
- `tools.snapshot.json` stays byte-identical unless the tool contract itself changes.

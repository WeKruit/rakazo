# Adapter kit

Shared port types. The canonical copy is `@rakazo/domain/ports`. This package re-exports them so existing callers keep compiling.

Do not add a second implementation of a port here.

Test: `pnpm --filter @rakazo/adapter-kit exec tsc --noEmit -p tsconfig.json`.

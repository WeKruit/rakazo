# Database

Prisma schema, migrations, the client, and query helpers. Business operations live in `@rakazo/domain`.

Production source does not import `agent`, `providers`, `domain`, or `apps`. Tests may import domain.

Do not drop a table or a migration without a production row count. The actor role name `rakazo_actor` stays.

Test: `pnpm --filter @rakazo/db exec tsc --noEmit -p tsconfig.json`.

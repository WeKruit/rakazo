# Domain

One folder per business area. `index.ts` is the operations callers use. `ports.ts` names the external capabilities that area needs. Prisma schema, migrations, and the database client stay in `@rakazo/db`.

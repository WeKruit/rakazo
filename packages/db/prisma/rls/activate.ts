import { readFile } from "node:fs/promises";
import pg from "pg";
import { actorRlsTables, createActorDb } from "../../src/actor-db.js";

async function activate() {
  const ownerUrl = new URL(process.env.DATABASE_URL!);
  const actorUrl = new URL(process.env.ACTOR_DATABASE_URL!);
  const project = (url: URL) => decodeURIComponent(url.username).split(".").at(-1);
  if (
    ownerUrl.hostname !== actorUrl.hostname ||
    ownerUrl.pathname !== actorUrl.pathname ||
    (ownerUrl.hostname.endsWith(".pooler.supabase.com") && project(ownerUrl) !== project(actorUrl))
  ) {
    throw new Error("The actor and migration connections must name the same database");
  }
  const owner = new pg.Client({ connectionString: ownerUrl.href });
  const actor = new pg.Client({ connectionString: actorUrl.href });
  try {
    await owner.connect();
    await actor.connect();
    const identity = await actor.query<{ name: string; restricted: boolean }>(
      `SELECT current_user AS name,
       NOT EXISTS (SELECT 1 FROM pg_roles WHERE (rolsuper OR rolbypassrls OR rolcreaterole)
                   AND pg_has_role(current_user, oid, 'MEMBER'))
       AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace
                       AND relkind IN ('r','p') AND pg_has_role(current_user, relowner, 'MEMBER')) AS restricted`,
    );
    const role = identity.rows[0];
    if (!role?.restricted || role.name !== "rakazo_actor") {
      throw new Error("The configured actor must be the restricted recruiting login");
    }
    for (const filename of ["first-batch.sql", "recruiting-grants.sql"]) {
      await owner.query(await readFile(new URL(filename, import.meta.url), "utf8"));
    }
    const missing = await owner.query(
      `SELECT tablename FROM unnest($1::text[]) AS wanted(tablename)
       WHERE EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS needed(privilege)
                     WHERE NOT has_table_privilege($2, format('public.%I',tablename),privilege))`,
      [actorRlsTables, role.name],
    );
    if (missing.rowCount)
      throw new Error("The migration owner could not install the actor table grants");
  } finally {
    await Promise.allSettled([owner.end(), actor.end()]);
  }
  const verified = createActorDb(actorUrl.href);
  try {
    await verified.prisma.$connect();
  } finally {
    await verified.prisma.$disconnect();
    await verified.pool.end();
  }
  console.log(
    `Restricted API connection verified against ${actorRlsTables.length} protected tables`,
  );
}

activate().catch((error) => {
  // Connection errors can include connection parameters. The release log only needs the error category.
  console.error(
    "Actor policy activation failed",
    error instanceof pg.DatabaseError ? error.code : error.name,
  );
  process.exitCode = 1;
});

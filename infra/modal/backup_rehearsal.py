"""Verify the application's encrypted pre-migration backup against disposable PostgreSQL."""

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
from urllib.parse import quote

import modal

ROOT = Path(__file__).resolve().parents[2] if modal.is_local() else Path("/app")
DB = ROOT / "packages/db"
app = modal.App("wekruit-recruiting-backup-rehearsal")
config = modal.Secret.from_name("wekruit-recruiting-config", environment_name="main")
volume = modal.Volume.from_name("wekruit-recruiting-files", environment_name="main")
image = (
    modal.Image.from_registry("node:24.22.0-bookworm-slim", add_python="3.11")
    .apt_install("ca-certificates", "curl", "gnupg", "postgresql-common")
    .run_commands(
        "install -d /usr/share/postgresql-common/pgdg && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc",
        "echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' > /etc/apt/sources.list.d/pgdg.list",
        "apt-get update -qq && apt-get install -y -qq postgresql-17 postgresql-contrib && rm -rf /var/lib/apt/lists/*",
    )
    .pip_install("psycopg2-binary")
    .workdir("/rehearse")
    .run_commands("npm install --no-audit --no-fund prisma@7.10.0 dotenv@17.2.3")
    .add_local_file(DB / "prisma.config.ts", "/rehearse/prisma.config.ts", copy=True)
    .add_local_dir(DB / "prisma", "/rehearse/prisma", copy=True)
)

SENTINELS = ("user", "threads", "messages", "runs", "bots", "artifacts", "received_file_receipts", "recruiting_roles",
             "conversation_sessions", "recruiting_candidates", "recruiting_candidate_occurrences",
             "recruiting_replies", "recruiting_inbox_messages")
PG_BIN = "/usr/lib/postgresql/17/bin"
GPG = ["gpg", "--batch", "--yes", "--no-symkey-cache", "--pinentry-mode", "loopback", "--passphrase-fd", "0"]


def checked(args, env, stdin=None):
    result = subprocess.run(args, input=stdin, cwd="/rehearse", env=env, capture_output=True)
    if result.returncode:
        # Database errors can contain product data or a connection URI.
        stderr = (result.stderr + result.stdout).decode(errors="replace").lower()
        causes = ("permission denied", "statement timeout", "lock timeout", "server closed the connection",
                  "invalid snapshot", "does not exist", "could not connect", "connection refused",
                  "connection timed out", "temporary failure", "no space left", "deadlock", "already exists",
                  "idle-in-transaction timeout", "query canceled", "unexpected end of file")
        category = next((cause for cause in causes if cause in stderr), "unclassified error")
        code = re.search(r"(?:error code|database error code|code):\s*([0-9a-z]{5})\b", stderr)
        relation = re.search(r"permission denied for (?:schema|table|relation|sequence|function) [\"]?([a-z_][a-z_0-9]{0,62})", stderr)
        migrations = re.findall(r'applying migration [`"]([0-9]{14}_[a-z_0-9]+)', stderr)
        detail = ", ".join(item for item in (
            category, code.group(1) if code else None, relation.group(1) if relation else None,
            migrations[-1] if migrations else None,
        ) if item)
        raise RuntimeError(f"Backup rehearsal failed at {Path(args[0]).name} ({detail}, exit {result.returncode})")
    return result.stdout


def row_counts(connection, tables):
    from psycopg2 import sql

    with connection.cursor() as cursor:
        result = {}
        for table in tables:
            cursor.execute(sql.SQL("SELECT count(*) FROM public.{}").format(sql.Identifier(table)))
            result[table] = cursor.fetchone()[0]
        return result


def verify_recruiter_isolation(local_dsn, migration_dsn, password):
    """Validate the release policy files and both sides of a real account boundary on loopback."""
    import psycopg2

    with psycopg2.connect(local_dsn) as admin:
        with admin.cursor() as cursor:
            cursor.execute("SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor'")
            if not cursor.fetchone():
                cursor.execute("CREATE ROLE rakazo_actor NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS")
            cursor.execute("ALTER ROLE rakazo_actor LOGIN PASSWORD %s", (password,))
    with psycopg2.connect(migration_dsn) as owner:
        with owner.cursor() as cursor:
            for script in ("first-batch.sql", "recruiting-grants.sql"):
                cursor.execute((Path("/rehearse/prisma/rls") / script).read_text())
            cursor.execute("""SELECT DISTINCT ON (r."userId") r."userId",r."spaceId",r.id FROM public.recruiting_roles r
                              JOIN public."user" u ON u.id=r."userId"
                              JOIN public.space_members sm ON sm."userId"=r."userId" AND sm."spaceId"=r."spaceId"
                              WHERE lower(u.email) LIKE '%@wekruit.com' ORDER BY r."userId",r.id""")
            identities = cursor.fetchmany(2)
    if len(identities) != 2:
        raise RuntimeError("The snapshot needs two internal accounts for the recruiting isolation check")
    actor_dsn = f"postgresql://rakazo_actor:{password}@127.0.0.1:55432/rehearsal"
    for user, space, role in identities:
        with psycopg2.connect(actor_dsn) as actor:
            with actor.cursor() as cursor:
                cursor.execute("SELECT set_config('app.user_id',%s,true),set_config('app.space_id',%s,true)", (user, space))
                cursor.execute("SELECT id FROM public.recruiting_roles WHERE id=ANY(%s)", ([it[2] for it in identities],))
                if cursor.fetchall() != [(role,)]:
                    raise RuntimeError("Recovered recruiter could not read exactly its own role")
    return len(identities)


@app.function(image=image, secrets=[config], volumes={"/vault": volume}, region="us-west",
              timeout=3600, memory=6144)
def verify():
    import psycopg2
    from psycopg2 import sql
    from psycopg2.extensions import parse_dsn

    os.umask(0o077)
    clean = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    dsn = os.environ["REALTIME_DATABASE_URL"]
    live = parse_dsn(dsn)
    pg_env = {**clean, "PGDATABASE": live["dbname"], "PGAPPNAME": "rakazo-pre-migration",
              "PGOPTIONS": "-c default_transaction_read_only=on -c lock_timeout=3000"}
    pg_env.update({"PG" + k.upper(): live[k] for k in ("user", "host", "port", "sslmode", "password") if k in live})
    backup_dir = Path("/vault/.release-snapshots")
    backup_dir.mkdir(mode=0o700, exist_ok=True)
    name = f"cutover-{secrets.token_hex(12)}.pgdump.gpg"
    encrypted = backup_dir / name
    passphrase = (os.environ["ENCRYPTION_KEY"] + "\n").encode()
    dump = Path(tempfile.mkdtemp()) / "recruiting.pgdump"
    with psycopg2.connect(dsn, application_name="rakazo-pre-migration",
                          options="-c default_transaction_read_only=on -c statement_timeout=90000") as source:
        source.set_session(readonly=True, isolation_level="REPEATABLE READ")
        with source.cursor() as cursor:
            cursor.execute("SELECT pg_export_snapshot()")
            snapshot = cursor.fetchone()[0]
            cursor.execute("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename=ANY(%s)", (list(SENTINELS),))
            tables = [r[0] for r in cursor.fetchall()]
            cursor.execute("SELECT rolname, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname <> 'postgres' AND rolname NOT LIKE 'pg_%'")
            roles = cursor.fetchall()
            cursor.execute("SELECT current_user, datdba::regrole::text FROM pg_database WHERE datname=current_database()")
            migration_user, db_owner = cursor.fetchone()
            cursor.execute("SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='graphile_worker')")
            queue = cursor.fetchone()[0]
        before = row_counts(source, tables)
        checked([f"{PG_BIN}/pg_dump", "--format=custom", "--lock-wait-timeout=3s",
                 "--schema=public", *(["--schema=graphile_worker"] if queue else []),
                 f"--snapshot={snapshot}", f"--file={dump}"], pg_env)
    checked([*GPG, "--symmetric", "--cipher-algo", "AES256", "-o", str(encrypted), str(dump)], clean, passphrase)
    # Database ownership is a global privilege. pg_dump only captures the selected schemas.
    # Persist the needed role properties without exporting any authentication credentials.
    manifest = {"roles": roles, "databaseOwner": db_owner, "migrationUser": migration_user,
                "rowCounts": before, "includesJobQueue": queue}
    manifest_file = dump.with_suffix(".json")
    manifest_file.write_text(json.dumps(manifest))
    encrypted_manifest = encrypted.with_suffix(".manifest.gpg")
    checked([*GPG, "--symmetric", "--cipher-algo", "AES256", "-o", str(encrypted_manifest), str(manifest_file)], clean, passphrase)
    volume.commit()
    print("Encrypted database and role manifest committed to the release volume", flush=True)
    manifest_file.unlink()
    restored = json.loads(checked([*GPG, "--decrypt", str(encrypted_manifest)], clean, passphrase))
    dump.unlink()
    checked([*GPG, "-o", str(dump), "--decrypt", str(encrypted)], clean, passphrase)
    password = secrets.token_urlsafe(20)
    checked(["pg_createcluster", "17", "rehearsal", "--port=55432", "--start"], clean)
    checked(["runuser", "-u", "postgres", "--", "psql", "-p", "55432", "-v", "ON_ERROR_STOP=1", "-q"],
            clean, f"ALTER USER postgres PASSWORD '{password}'; CREATE DATABASE rehearsal;".encode())
    local_dsn = f"postgresql://postgres:{password}@127.0.0.1:55432/rehearsal"
    with psycopg2.connect(local_dsn) as local:
        with local.cursor() as cursor:
            for role, superuser, bypass, inherit in restored["roles"]:
                flags = " ".join(("SUPERUSER" if superuser else "NOSUPERUSER", "BYPASSRLS" if bypass else "NOBYPASSRLS",
                                  "INHERIT" if inherit else "NOINHERIT"))
                cursor.execute(sql.SQL("CREATE ROLE {} NOLOGIN {}").format(sql.Identifier(role), sql.SQL(flags)))
            cursor.execute(sql.SQL("ALTER DATABASE rehearsal OWNER TO {}").format(sql.Identifier(restored["databaseOwner"])))
            cursor.execute(sql.SQL("ALTER ROLE {} LOGIN PASSWORD %s").format(sql.Identifier(restored["migrationUser"])), (password,))
            cursor.execute("DROP SCHEMA public CASCADE")
    checked([f"{PG_BIN}/pg_restore", "--exit-on-error", f"--dbname={local_dsn}", str(dump)], clean)
    with psycopg2.connect(local_dsn) as local:
        if row_counts(local, tables) != before:
            raise RuntimeError("Restored product counts differ from the original read-only snapshot")
    migration_dsn = f"postgresql://{quote(restored['migrationUser'], safe='')}:{password}@127.0.0.1:55432/rehearsal"
    print("Restore and row-count checks passed; applying migrations as the original database owner in the copy", flush=True)
    local_env = {**clean, "DATABASE_URL": migration_dsn}
    migrations = checked(["node_modules/.bin/prisma", "migrate", "deploy"], local_env)
    checked(["node_modules/.bin/prisma", "migrate", "status"], local_env)
    # Only legacy run-context artifacts are retired by this release.
    stable = [t for t in tables if t != "artifacts"]
    with psycopg2.connect(local_dsn) as local:
        if row_counts(local, stable) != {k: before[k] for k in stable}:
            raise RuntimeError("A durable business record count changed during the rehearsal")
    accounts = verify_recruiter_isolation(local_dsn, migration_dsn, password)
    return {"isolatedAccountsChecked": accounts, "snapshot": name, "restoredTables": sorted(tables), "jobQueueIncluded": queue,
            "appliedInCopy": migrations.count(b"Applying migration")}


@app.local_entrypoint()
def main():
    print(json.dumps(verify.remote()))

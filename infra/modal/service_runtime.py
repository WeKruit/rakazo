"""Shared local process lifecycle; no Modal calls or resources are created here."""
import contextlib
import datetime
import json
import os
import signal
import socket
import subprocess
import threading
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from infra.modal.release_config import (public_origin, staging_environment, staging_database_environment,
                                        reject_staging_dotenv, check_staging_database)

PRISMA = "node_modules/.bin/prisma"
# What makes later `migrate deploy` runs fail with P3009: a migration that started and never finished.
FAILED_MIGRATIONS = """
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000});
await client.connect();
try {
  await client.query('begin read only');
  const {rows} = await client.query(
    "select migration_name from _prisma_migrations where finished_at is null and rolled_back_at is null order by started_at");
  console.log(JSON.stringify(rows.map((row) => row.migration_name)));
} catch (error) {
  if (error.code !== '42P01') throw error;
  console.log('[]');  // A new database has no ledger yet.
} finally { await client.end(); }
"""


def session_environment(env):
    """Prisma migrate holds a session advisory lock, so it needs the session (or direct) connection."""
    return {**env, "DATABASE_URL": env.get("REALTIME_DATABASE_URL") or env["DATABASE_URL"]}


def release_migrate(root, release_profile, environ, *, activate_actor_policies=False):
    """The release step: apply pending migrations once, before new containers start.

    Refuses while a failed migration is present; resolving one is a person's decision.
    """
    if release_profile == "staging":
        env = staging_database_environment(environ)
        Path(env["HOME"]).mkdir(parents=True, exist_ok=True)
        reject_staging_dotenv(root)
        check_staging_database(env, root)
    else:
        env = dict(environ)
    if activate_actor_policies and not env.get("ACTOR_DATABASE_URL"):
        raise RuntimeError("Actor policy activation requires the restricted database connection")
    env = session_environment(env)
    ledger = subprocess.run(["node", "--input-type=module", "-e", FAILED_MIGRATIONS], cwd=root / "packages/db",
                            env=env, capture_output=True, text=True, timeout=60)
    if ledger.returncode:
        raise RuntimeError("Could not read the migration ledger; nothing was migrated")
    failed = json.loads(ledger.stdout.strip().splitlines()[-1])
    if failed:
        return {"failed": failed}
    started = time.monotonic()
    # No timeout: a killed `migrate deploy` leaves a committed migration unrecorded (P3009).
    result = subprocess.run([PRISMA, "migrate", "deploy"], cwd=root / "packages/db", env=env)
    if activate_actor_policies and result.returncode == 0:
        result = subprocess.run(["../../node_modules/.bin/tsx", "prisma/rls/activate.ts"], cwd=root / "packages/db", env=env)
    return {"failed": [], "exit_code": result.returncode, "migrate_ms": int((time.monotonic() - started) * 1000)}


class ServiceRuntime:
    def start(self, public_url, services=("api", "worker"), check_migrations=True, commit_volume=None, extra_env=None):
        boot = time.monotonic()

        def phase(name, **fields):
            extra = "".join(f" {k}={v}" for k, v in fields.items())
            stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
            print(f"{stamp} boot.phase {name} elapsed_ms={int((time.monotonic() - boot) * 1000)}{extra}", flush=True)

        phase("boot.start")
        self.stopping = threading.Event()
        self.processes = []
        origin, modal_host = public_origin(os.environ, public_url.rstrip("/"))
        env = {
            **os.environ,
            "NODE_ENV": "production",
            "DATA_DIR": "/data",
            "BETTER_AUTH_URL": origin,
            "WEB_ORIGIN": origin,
            "API_URL": origin,
            "RAKAZO_HOST": urlsplit(origin).hostname,
            "RAKAZO_ALLOWED_HOSTS": modal_host,
            "API_HOST": "127.0.0.1",
            "API_PORT": "3100",
            "WEB_PORT": "8000",
            "API_PROXY_TARGET": "http://127.0.0.1:3100",
        }
        if self.release_profile == "staging":
            env = staging_environment(os.environ, origin, os.environ.get("RAKAZO_GIT_SHA", ""))
            Path(env["HOME"]).mkdir(parents=True, exist_ok=True)
            # Prisma loads dotenv independently. Verify isolation before reading migration status.
            reject_staging_dotenv(self.root)
            check_staging_database(env, self.root)
        if self.release_profile == "production":
            # Model admission in the API and the worker must describe the same hosted recruiter.
            env.update(PI_DEFAULT_PROVIDER="anthropic", PI_DEFAULT_MODEL="claude-sonnet-5-5")
        env["WEB_STATIC_DIR"] = "/app/apps/web/dist"
        env.update(extra_env or {})
        # These siblings share one local socket namespace for the lifetime of this container.
        # Only the account's SDK transcripts live on the durable /data volume.
        runtime_parent = "/run" if os.access("/run", os.W_OK) else None
        self.peer_runtime = tempfile.TemporaryDirectory(prefix="kruit-", dir=runtime_parent)
        env["XDG_RUNTIME_DIR"] = self.peer_runtime.name
        self.commit_volume = commit_volume
        # Migrations run once in the release step (infra/modal/migrate.py) before this container
        # starts, like Heroku's release phase and Fly.io's release_command. Boot only reads status.
        if check_migrations:
            phase("migrations.check")
            result = subprocess.run([PRISMA, "migrate", "status"], cwd="/app/packages/db",
                                    env=session_environment(env), timeout=60)
            phase("migrations.checked", exit_code=result.returncode)
            if result.returncode:
                print("boot.refused database migrations are pending or failed (prisma output above); boot never "
                      "migrates. Run the release step `modal run infra/modal/migrate.py` for this build, then redeploy.",
                      flush=True)
                raise RuntimeError("Database migrations are pending or failed")
        services = [(package, ["node", "--enable-source-maps", "dist/index.mjs"]) for package in services]
        for package, command in services:
            phase(f"{package}.spawn")
            # The session-mode pooler admits 15 clients in total, and a recreate can briefly run
            # two containers. With everything on it: API 6 + worker 5 + one realtime LISTEN each
            # = 13, so an overlapping container or a stale client fills it. With queries on the
            # transaction-mode pooler, each container holds only 6 session clients (two LISTEN,
            # graphile's runner pool of 4 with its LISTEN and the reconciler's lock), 12 for two.
            # Each job slot holds a whole run, mostly waiting on the model, so slots, not
            # connections, set how many recruiters run at once.
            service_env = {**env, **self.service_budget(env).get(package, {})}
            self.processes.append(subprocess.Popen(
                command, cwd=f"/app/apps/{package}", env=service_env, start_new_session=True,
            ))
            if package == "worker":
                Path("/tmp/rakazo-worker.pid").write_text(str(self.processes[-1].pid))

        def supervise():
            while not self.stopping.wait(2):
                if any(process.poll() is not None for process in self.processes):
                    # A live Web with a dead worker is not a healthy chat service.
                    os.kill(os.getpid(), signal.SIGTERM)
                    return

        threading.Thread(target=supervise, daemon=True).start()
        deadline = time.monotonic() + 150
        for port in ((3100, 8000) if any(package == "api" for package, _ in services) else (int(env["WORKER_HEALTH_PORT"]),)):
            while True:
                if any(process.poll() is not None for process in self.processes):
                    raise RuntimeError("A native Rakazo service exited during startup")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        phase("ready.probe.ok", port=port)
                        break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Native Rakazo port {port} did not become ready")
                    time.sleep(0.5)

    def stop(self):
        self.stopping.set()
        for process in reversed(self.processes):
            if process.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
        # Inside Modal's documented 30 s for exit handlers: room for the worker's 20 s turn quiesce.
        deadline = time.monotonic() + 25
        for process in self.processes:
            try:
                process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                pass
        for process in self.processes:
            if process.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
        for process in self.processes:
            process.wait()
        self.peer_runtime.cleanup()
        if self.commit_volume:
            self.commit_volume()

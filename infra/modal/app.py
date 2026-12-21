"""Deploy the native Rakazo Web/API/worker with external Postgres and sandbox.

Requires Modal >=1.6. Secrets and files belong to this App only; no local Docker.
"""

import os
import sys
from pathlib import Path

import modal

ROOT = Path(__file__).resolve().parents[2] if modal.is_local() else Path("/app")
# The container runs this file outside the checkout; its source copy lives in /app.
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from infra.modal.release_config import release_profile  # noqa: E402
from infra.modal.topology import split_database_budget  # noqa: E402
RELEASE_PROFILE = release_profile(os.environ)
APP_NAME = os.environ.get("MODAL_APP_NAME", "rakazo-recruiting")
SECRET_NAME = os.environ.get("MODAL_SECRET_NAME", f"{APP_NAME}-config")
VOLUME_NAME = os.environ.get("MODAL_VOLUME_NAME", f"{APP_NAME}-files")
# The test environment is a full copy of production with its own App, Volume, Secret and database,
# so development and test runs never touch production. Its database URL lives in its own Secret.
MODAL_ENVIRONMENT = os.environ.get("MODAL_ENVIRONMENT", "main")
TEST_ENVIRONMENT = MODAL_ENVIRONMENT == "test"
# Per-service database pool and worker slots; the budget is explained where the services start.
SERVICE_ENV = {
    "api": {"DB_POOL_MAX": "6"},
    "worker": {"DB_POOL_MAX": "5", "GRAPHILE_WORKER_CONCURRENCY": "10"},
}


def service_budget(environ):
    """Session URL separate from DATABASE_URL means queries go through a transaction-mode pooler."""
    session = environ.get("REALTIME_DATABASE_URL")
    return split_database_budget(environ) if session and session != environ.get("DATABASE_URL") else SERVICE_ENV

app = modal.App(APP_NAME)


def source_revision() -> str:
    """The deployed source revision: the archive marker, else the local git HEAD, else unknown."""
    marker = ROOT / ".wekruit-source-revision"
    if marker.exists():
        return marker.read_text().strip()
    try:
        import subprocess
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, timeout=5).stdout.strip() or "unknown"
    except Exception:
        return "unknown"


SOURCE_REVISION = source_revision() if modal.is_local() else "unknown"
files = modal.Volume.from_name(VOLUME_NAME, create_if_missing=False)
config = modal.Secret.from_name(SECRET_NAME)
# Later Secrets win, so the test database URL overrides anything in the shared config.
secrets = [config, modal.Secret.from_name(f"{APP_NAME}-db")] if TEST_ENVIRONMENT else [config]
# The shared token between the product and its page renderer; the renderer gets nothing else.
page_render_secret = modal.Secret.from_name(f"{APP_NAME}-page-render")
secrets = [*secrets, page_render_secret]
image = (
    modal.Image.from_registry("node:24.22.0-bookworm-slim", add_python="3.11")
    .apt_install("ca-certificates", "git", "openssl", "poppler-utils", "libjemalloc2")
    .run_commands("corepack enable", "corepack prepare pnpm@9.15.0 --activate")
    .workdir("/app")
    .add_local_file(ROOT / "package.json", "/app/package.json", copy=True)
    .add_local_file(ROOT / "pnpm-lock.yaml", "/app/pnpm-lock.yaml", copy=True)
    .add_local_file(ROOT / "pnpm-workspace.yaml", "/app/pnpm-workspace.yaml", copy=True)
    .add_local_file(ROOT / ".npmrc", "/app/.npmrc", copy=True)
    .add_local_dir(ROOT / "patches", "/app/patches", copy=True)
    .run_commands("pnpm fetch --frozen-lockfile")
    .add_local_dir(
        ROOT,
        "/app",
        copy=True,
        ignore=modal.FilePatternMatcher(
            *(ROOT / ".dockerignore").read_text().splitlines(),
            "**/__pycache__", "**/__pycache__/**",
        ),
    )
    .run_commands(
        "pnpm install --offline --frozen-lockfile",
        "pnpm --filter @rakazo/db generate",
        "pnpm --filter @rakazo/web check",
        "RAKAZO_ALLOW_DEV_SECRETS=1 VITE_DEFAULT_UI_LOCALE=en pnpm --filter @rakazo/web build",
        # Precompiled API/worker entrypoints: cold start runs JavaScript, not tsx.
        "node scripts/bundle-server.mjs api worker",
    )
    .run_commands(
        "python -c \"import urllib.request; urllib.request.urlretrieve("
        "'https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt',"
        "'/usr/local/share/ca-certificates/supabase.crt')\"",
        "update-ca-certificates",
    )
    # Node resolves hostnames on a 4-thread pool by default; a few slow lookups then hold up every
    # new database and model connection in the process.
    # glibc's allocator keeps memory freed by many threads (sharp/libvips image work on that pool),
    # so the worker's resident size only grew: 2.5 GB with a 0.65 GB JavaScript heap, until the
    # container hit its limit. jemalloc returns it, as sharp's documentation recommends on glibc.
    .env({"NODE_EXTRA_CA_CERTS": "/usr/local/share/ca-certificates/supabase.crt", "UV_THREADPOOL_SIZE": "32",
          "LD_PRELOAD": "/usr/lib/x86_64-linux-gnu/libjemalloc.so.2"})
)


render_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("playwright==1.66.0", "fastapi[standard]==0.168.1")
    .run_commands("playwright install --with-deps chromium")
    .add_local_file(ROOT / "infra/modal/page_render.py", "/root/page_render.py")
    # The renderer's container imports this file too: the modules it imports and the file it reads
    # (stage 12-15: without them the renderer crash-looped on "No module named 'infra'").
    .add_local_file(ROOT / "infra/modal/release_config.py", "/app/infra/modal/release_config.py")
    .add_local_file(ROOT / "infra/modal/topology.py", "/app/infra/modal/topology.py")
    .add_local_file(ROOT / ".dockerignore", "/app/.dockerignore")
)


@app.function(image=render_image, secrets=[page_render_secret], region="us-west", cpu=1.0, memory=2048,
              timeout=60, max_containers=4, scaledown_window=300)
@modal.fastapi_endpoint(method="POST")
def render_page(body: dict):
    """A script-built public page as a browser shows it (infra/modal/page_render.py)."""
    from fastapi import HTTPException
    from page_render import authorized, render

    if not authorized(str(body.get("token", ""))):
        raise HTTPException(status_code=401)
    try:
        return render(str(body.get("url", "")), int(body.get("maxChars", 8000)))
    except Exception as error:
        raise HTTPException(status_code=422, detail=str(error)[:300])


@app.server(
    image=image,
    secrets=secrets,
    volumes={"/data": files},
    env={"MODAL_APP_NAME": APP_NAME, "MODAL_SECRET_NAME": SECRET_NAME, "MODAL_VOLUME_NAME": VOLUME_NAME,
         "MODAL_ENVIRONMENT": MODAL_ENVIRONMENT,
         "RAKAZO_INTERNAL_DELIVERY_ONLY": "true" if TEST_ENVIRONMENT or RELEASE_PROFILE == "staging" else "false",
         "RAKAZO_RELEASE_PROFILE": RELEASE_PROFILE, "RAKAZO_GIT_SHA": SOURCE_REVISION,
         # The test environment runs Kruit as the Console-built managed agent (infra/managed-agents/).
         "RAKAZO_MANAGED_KRUIT": "/app/infra/managed-agents/kruit-stage" if TEST_ENVIRONMENT else "",
         # Only the test environment lets the owner inject a network blip for reliability plays.
         "FAULT_INJECTION": "true" if MODAL_ENVIRONMENT == "test" else "false",
         # Parallel plays sign in many test accounts, so the test environment has no sign-in limit.
         "AUTH_RATE_LIMIT": "off" if MODAL_ENVIRONMENT == "test" else "on"},
    port=8000,
    compute_region="us-west",
    unauthenticated=True,  # Native Better Auth protects application/API routes.
    min_containers=1,
    # A rolling deploy (release-cloud.sh RELEASE_STRATEGY=rolling) needs room for the new container
    # beside the old one; Modal's Servers guide: max_containers=1 prevents that replacement. Two
    # containers share /data only once artifacts live in object storage (ARTIFACT_STORAGE_*).
    max_containers=int(os.environ.get("RAKAZO_MODAL_MAX_CONTAINERS", "1")),
    # Modal answers 429 "Server is at capacity" past this many open requests. Every open live
    # stream and long poll holds one, so 128 refused reads with only 6-8 plays open (11-16).
    max_concurrency=1000,
    # Test may be preempted and reserves less memory; it only serves development and test runs.
    nonpreemptible=not TEST_ENVIRONMENT,
    # Request is the idle reservation; the limit lets the cold start burst.
    cpu=(0.125, 4.0),
    # The limit holds the web server, job worker and each open agent session (a Claude Code
    # subprocess, ~580 MB). Stage 12-09: eight sessions filled 4 GiB and the container restarted
    # mid-turn. Both environments hold 8 GiB (about ten open sessions).
    memory=(1024 if TEST_ENVIRONMENT else 2048, 8192),
    startup_timeout=180,
    # A stop lets each live agent turn finish (session host quiesce, 20 s) and the job worker
    # release its locks; ServiceRuntime.stop waits up to 25 s of this before SIGKILL. Modal
    # documents 30 s for exit handlers (lifecycle-functions guide), on preemption too.
    exit_grace_period=30,
)
class Recruiting:
    @modal.enter()
    def start(self):
        from infra.modal.service_runtime import ServiceRuntime
        self.runtime = ServiceRuntime()
        self.runtime.root = ROOT
        self.runtime.release_profile = RELEASE_PROFILE
        self.runtime.service_budget = service_budget
        self.runtime.start(Recruiting.get_url(), commit_volume=files.commit,
                           extra_env={"RAKAZO_PAGE_RENDER_URL": render_page.get_web_url()})

    @modal.exit()
    def stop(self):
        self.runtime.stop()

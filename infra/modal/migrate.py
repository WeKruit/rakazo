"""Release step: apply database migrations once, before `modal deploy` starts the new container.

Containers never migrate on boot; they only check `prisma migrate status` and refuse to start
while anything is pending or failed. This follows Heroku's release phase and Fly.io's
release_command: one migration run per release, separate from instance start, with no short
timeout. A failed migration in the ledger stops the release until a person resolves it.

  modal run --detach -q infra/modal/migrate.py   # same MODAL_* variables as the deploy

Uses the deploy's own image (so the deploy reuses the build) and the same Secrets, in its own
short-lived App: the server is never started, so the single-writer bound is kept.
"""

import os
import sys
from pathlib import Path

import modal

ROOT = Path(__file__).resolve().parents[2] if modal.is_local() else Path("/app")
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from infra.modal.app import APP_NAME, MODAL_ENVIRONMENT, RELEASE_PROFILE, SECRET_NAME, VOLUME_NAME, image, secrets  # noqa: E402

app = modal.App(f"{APP_NAME}-migrate")


@app.function(
    image=image,
    secrets=secrets,
    env={"MODAL_APP_NAME": APP_NAME, "MODAL_SECRET_NAME": SECRET_NAME, "MODAL_VOLUME_NAME": VOLUME_NAME,
         "MODAL_ENVIRONMENT": MODAL_ENVIRONMENT, "RAKAZO_RELEASE_PROFILE": RELEASE_PROFILE},
    region="us-west",  # where the server runs, so the migration has the same database latency
    # Bounds only a hung run; the data migrations that broke boot took a little over 2 minutes.
    timeout=3600,
)
def migrate(activate_actor_policies: bool = False):
    from infra.modal.service_runtime import release_migrate
    return release_migrate(ROOT, RELEASE_PROFILE, os.environ, activate_actor_policies=activate_actor_policies)


@app.local_entrypoint()
def main(activate_actor_policies: bool = False):
    outcome = migrate.remote(activate_actor_policies)
    if outcome["failed"]:
        print("MIGRATE REFUSED: the database has failed migration(s): " + ", ".join(outcome["failed"]))
        print("Resolve each one first: check what it changed, then run `prisma migrate resolve --applied <name>` "
              "if it fully applied or `--rolled-back <name>` if it was undone. This step never resolves one.")
        raise SystemExit(1)
    if outcome["exit_code"]:
        print(f"MIGRATE FAILED: release database step exited {outcome['exit_code']}; nothing was deployed")
        raise SystemExit(1)
    print(f"migrations applied ({outcome['migrate_ms']} ms)")

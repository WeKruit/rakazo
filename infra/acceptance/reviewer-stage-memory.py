"""Read one consenting, freshly minted canary account's current role on the test service."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

def main():
    request = json.load(sys.stdin)
    if not re.fullmatch(r"kruit-sim-[a-z0-9-]+-\d{13}-[a-z0-9]{1,4}@example\.com", request["email"]):
        raise ValueError()
    if not re.fullmatch(r"role-[a-z0-9-]{8,100}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", request["groupId"]):
        raise ValueError()
    if not re.fullmatch(r"[a-f0-9]{64}", request["sessionProof"]) or not isinstance(request["startedAt"], int):
        raise ValueError()
    program = Path(__file__).with_name("reviewer-stage-memory.cjs").read_text()
    sandbox_id = os.environ.get("RAKAZO_SIM_REVIEW_SANDBOX")
    if sandbox_id:
        import modal
        from pathlib import Path as LocalPath
        sys.path.insert(0, str(LocalPath(__file__).resolve().parents[1] / "modal"))
        from branch_backend import DATABASE_URL
        sandbox = modal.Sandbox.from_id(sandbox_id)
        task = sandbox.exec("env", "DATABASE_URL=" + DATABASE_URL, "node", "-e", program, json.dumps(request),
                            workdir="/app/packages/db", timeout=30)
        result = task.stdout.read()
        if task.wait() != 0:
            raise ValueError("Branch role observation unavailable")
        print(json.dumps(json.loads(result)))
        return
    cli = os.environ.get("RAKAZO_SIM_REVIEW_MODAL_BIN", "modal")
    containers = json.loads(subprocess.check_output([cli, "container", "list", "-e", "test", "--json"], timeout=10))
    cid = next(row["container_id"] for row in containers if row["app_name"] == "wekruit-recruiting-test")
    result = subprocess.run(
        [cli, "container", "exec", "--", cid, "sh", "-c",
         'cd /app/packages/db && exec node -e "$1" "$2"', "sh", program, json.dumps(request)],
        capture_output=True, text=True, timeout=28, check=True,
    )
    # The transport can emit a banner; the only serialized record is the observer's final line.
    print(json.dumps(json.loads(next(line for line in result.stdout.splitlines() if line.startswith("{")))))
if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Scoped staging observation unavailable")

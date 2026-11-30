"""Verify that the SDK resumes one pending send after replacing its Modal worker.

modal run -e test infra/modal/native_deferred_workers.py::main --output /private/results
"""
import json
import os
from pathlib import Path
import socket
import sys
from uuid import uuid4

import modal

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sdk_bakeoff import IMAGE, ROOT

app = modal.App("kruit-native-deferred-worker")
FIXTURE = "infra/acceptance/fixtures/claude-deferred-worker.mjs"


@app.function(image=IMAGE, cpu=2, memory=4096, timeout=100, single_use_containers=True,
              serialized=True, include_source=False)
def worker(source, stage, account, role, lead, clicked, storage):
    import pwd
    import subprocess
    import tempfile

    storage.reload()
    user = pwd.getpwnam("node")
    root = Path("/account") / account
    root.mkdir(mode=0o700, exist_ok=True)
    os.chown(root, user.pw_uid, user.pw_gid)
    runtime = tempfile.mkdtemp(prefix="kruit-peer-", dir="/run")
    os.chown(runtime, user.pw_uid, user.pw_gid)
    code = Path("/tmp/deferred-worker.mjs")
    code.write_text(source)

    result = subprocess.run(
        ["node", str(code), stage, str(root), role, lead, clicked],
        capture_output=True, timeout=60, cwd="/app/apps/sdk-proto", user=user.pw_uid,
        group=user.pw_gid, extra_groups=[],
        env={"HOME": str(root), "PATH": os.environ["PATH"], "XDG_RUNTIME_DIR": runtime,
             "SDK_PROTO_SRC": "/app/apps/sdk-proto"},
    )
    if result.returncode:
        return {"error": result.stderr.decode(errors="replace")[-1400:], "code": result.returncode}

    report = json.loads(result.stdout)
    report["workerId"] = os.environ.get("MODAL_TASK_ID") or socket.gethostname()
    storage.commit()
    return report


@app.local_entrypoint()
def main(output: str):
    account, role, lead = (str(uuid4()) for _ in range(3))
    source = (ROOT / FIXTURE).read_text()
    receipt = {"account": account, "role": role, "lead": lead}
    dest = Path(output)
    dest.mkdir(parents=True, exist_ok=True, mode=0o700)
    report = dest / f"deferred-worker-{account}.json"

    with modal.Volume.ephemeral(environment_name="test") as storage:
        isolated = worker.with_options(volumes={"/account": storage})
        first = isolated.remote(source, "suspend", account, role, lead, "", storage)
        receipt["first"] = first
        report.write_text(json.dumps(receipt, indent=2))
        deferred = next(e["deferred"] for e in first["results"] if e.get("stop") == "tool_deferred")
        print(f"Suspended on {first['workerId']} with original call {deferred['id']}", flush=True)
        second = isolated.remote(source, "resume", account, role, lead, deferred["id"], storage)
        receipt["second"] = second

    report.write_text(json.dumps(receipt, indent=2))
    assert first["workerId"] != second["workerId"], "The same worker was reused"
    assert not first["mailAfter"] and not second["mailBefore"] and len(second["mailAfter"]) == 1, "Unexpected deliveries"
    assert len(second["hooks"]) == 1, "Expected one approval on resume"
    decision = second["hooks"][0]
    assert (decision["session"], decision["toolUseId"], decision["name"], decision["input"], decision["decision"]) == (
        role, deferred["id"], deferred["name"], deferred["input"], "allow"
    ), "Approval identity mismatch"
    assert second["timeline"][0] == f"pretool:allow:{deferred['id']}", "A model turn ran before the original tool replayed"
    delivered = second["mailAfter"][0]["id"]
    assert any(m["tag"] == "supervisor" and m["pid"] and delivered in m["body"] for m in second["messages"]), "Missing supervisor peer receipt"
    assert any(m["tag"] == "supervisor" and delivered in m["text"] for m in second["results"]), "Missing supervisor answer"
    print(f"Resumed on {second['workerId']} with one test delivery and supervisor receipt {delivered}")
    print(report)

#!/usr/bin/env python3
"""Apply a Claude Console agent export (the zip the Console's "Export" gives) to its managed agent.

    python3 infra/managed-agents/apply.py path/to/kruit-stage.zip [--dry-run]

The zip holds <name>/agents/<agent>.md (YAML front matter = the body of POST /v1/agents, the
Markdown under it = the system prompt) and <name>/claude-lock.json (the agent id). This copies
the files into infra/managed-agents/<name>/ (keeping that folder's session.json) and updates the
agent with POST /v1/agents/{id}, the same update `ant apply` makes
(https://platform.claude.com/docs/en/cli-sdks-libraries/cli/scripting). New conversations start
on the new version; an open conversation keeps the version it started with.

Credentials: ANTHROPIC_API_KEY when set; otherwise the update runs inside the running stage
container (`modal container exec`), whose own key never leaves it.
"""

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
API = "https://api.anthropic.com"
HEADERS = {"anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01",
           "content-type": "application/json"}


def unpack(source: Path) -> Path:
    if source.is_dir():
        return source
    out = Path(tempfile.mkdtemp(prefix="managed-agent-"))
    with zipfile.ZipFile(source) as archive:
        for member in archive.infolist():
            target = (out / member.filename).resolve()
            if member.is_dir() or not str(target).startswith(str(out) + os.sep) or ".git" in Path(member.filename).parts:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(member))
    return out


def find_root(folder: Path) -> Path:
    locks = list(folder.rglob("claude-lock.json"))
    if len(locks) != 1:
        sys.exit(f"Expected one claude-lock.json in the export, found {len(locks)}.")
    return locks[0].parent


def agent_body(path: Path) -> dict:
    text = path.read_text()
    if not text.startswith("---"):
        sys.exit(f"{path} has no YAML front matter.")
    _, front, system = text.split("---", 2)
    body = yaml.safe_load(front) or {}
    body["system"] = system.strip()
    return body


def update_direct(agent_id: str, body: dict) -> dict:
    request = urllib.request.Request(f"{API}/v1/agents/{agent_id}", data=json.dumps(body).encode(),
                                     headers={**HEADERS, "x-api-key": os.environ["ANTHROPIC_API_KEY"]},
                                     method="POST")
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def update_via_stage(agent_id: str, body: dict) -> dict:
    listing = json.loads(subprocess.check_output(["modal", "container", "list", "-e", "test", "--json"]))
    container = next((c["container_id"] for c in listing if c["app_name"] == "wekruit-recruiting-test"), None)
    if not container:
        sys.exit("No running stage container, and ANTHROPIC_API_KEY is not set.")
    payload = base64.b64encode(json.dumps({"id": agent_id, "body": body, "headers": HEADERS}).encode()).decode()
    script = (
        "const p=JSON.parse(Buffer.from(process.argv[1],'base64').toString());"
        "fetch('" + API + "/v1/agents/'+p.id,{method:'POST',headers:{...p.headers,'x-api-key':process.env.ANTHROPIC_API_KEY},"
        "body:JSON.stringify(p.body)}).then(async r=>{const t=await r.text();if(!r.ok){console.error(r.status,t);process.exit(1)}"
        "const a=JSON.parse(t);console.log(JSON.stringify({id:a.id,version:a.version}))})"
    )
    result = subprocess.run(["modal", "container", "exec", container, "--", "node", "-e", script, payload],
                            capture_output=True, text=True)
    if result.returncode:
        sys.exit(f"Agent update failed: {result.stderr.strip()[-800:]}")
    return json.loads(result.stdout.strip().splitlines()[-1])


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 1:
        sys.exit(__doc__)
    root = find_root(unpack(Path(args[0])))
    lock = json.loads((root / "claude-lock.json").read_text())
    agents = [(path, r) for path, r in lock["resources"].items() if r.get("kind") == "agent"]
    if len(agents) != 1:
        sys.exit("Expected one agent in claude-lock.json.")
    rel, resource = agents[0]
    body = agent_body(root / rel)
    print(f"Agent {resource['id']}: {body.get('name')} on {body.get('model', {}).get('id')}, "
          f"{len(body.get('tools', []))} tool entries, {len(body.get('mcp_servers', []))} MCP servers.")
    if "--dry-run" in sys.argv:
        return
    dest = HERE / root.name
    dest.mkdir(exist_ok=True)
    for item in root.iterdir():
        target = dest / item.name
        if item.is_dir():
            shutil.copytree(item, target, dirs_exist_ok=True)
        else:
            shutil.copy2(item, target)
    updated = update_direct(resource["id"], body) if os.environ.get("ANTHROPIC_API_KEY") else \
        update_via_stage(resource["id"], body)
    resource["version"] = str(updated["version"])
    (dest / "claude-lock.json").write_text(json.dumps(lock, indent=2) + "\n")
    print(f"Updated {updated['id']} to version {updated['version']}; files in {dest.relative_to(HERE.parent.parent)}.")


if __name__ == "__main__":
    main()

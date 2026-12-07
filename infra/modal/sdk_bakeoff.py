"""Run the shared SDK player on one disposable Postgres 16 container per journey.

modal run -e test infra/modal/sdk_bakeoff.py::main --module 7 --legs openai,dsh,kimi --output /private/reports
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import modal

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bakeoff_verdict import UI_ONLY, verdict_status
from agentic_bakeoff_review import app as review_app, review_record
from branch_backend import DATABASE_URL, ROOT, postgres_image

TEST_ENV = "test"
SRC = Path("/app/apps/sdk-proto")
DOC = Path("docs/wekruit/handoff-2026-11-30/bakeoff")
CONFIG = "wekruit-recruiting-test-config"
MODEL = "gpt-6.2-sol"
app = modal.App("kruit-sdk-bakeoff")
app.include(review_app)


def player_image():
    image = postgres_image().apt_install("procps", "bubblewrap")
    for file in ("package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc"):
        image = image.add_local_file(ROOT / file, f"/app/{file}", copy=True)
    image = image.add_local_dir(ROOT / "patches", "/app/patches", copy=True)
    for manifest in sorted((ROOT / "packages").glob("*/package.json")) + [ROOT / "apps/sdk-proto/package.json"]:
        image = image.add_local_file(manifest, "/app/" + str(manifest.relative_to(ROOT)), copy=True)
    image = image.run_commands("pnpm --filter @rakazo/sdk-proto... install --frozen-lockfile")
    ignore = modal.FilePatternMatcher("**/node_modules", "**/node_modules/**", "**/dist/**", "**/.env*", "**/src/generated/**")
    for directory in ("packages", "apps/sdk-proto"):
        image = image.add_local_dir(ROOT / directory, f"/app/{directory}", copy=True, ignore=ignore)
    for file in ("AGENTS.md", "tsconfig.base.json", "infra/acceptance/simulated-journeys.mjs", "infra/acceptance/candidate-mail-journeys.mjs"):
        image = image.add_local_file(ROOT / file, f"/app/{file}", copy=True)
    return image.env({"DATABASE_URL": DATABASE_URL}).run_commands(
        "pnpm --filter @rakazo/db generate",
        "service postgresql start && pnpm --filter @rakazo/db migrate && service postgresql stop",
    )


# Local model checks and test reports never need the staging DB, live mail, or control-plane credentials.
credentials = [modal.Secret.from_name(CONFIG, environment_name=TEST_ENV, required_keys=["OPENAI_API_KEY", "EXA_API_KEY"]),
               modal.Secret.from_name("wekruit-jev-test", environment_name=TEST_ENV, required_keys=["TYPESAFE_API_KEY"])]
if os.environ.get("ANTHROPIC_API_KEY"):
    credentials.append(modal.Secret.from_dict({"ANTHROPIC_API_KEY": os.environ["ANTHROPIC_API_KEY"]}))
elif os.environ.get("BAKEOFF_CLAUDE_SECRET"):
    credentials.append(modal.Secret.from_name(os.environ["BAKEOFF_CLAUDE_SECRET"], environment_name=TEST_ENV))


IMAGE = player_image()


@app.function(image=IMAGE, secrets=credentials, single_use_containers=True,
              cpu=2, memory=4096, timeout=2700, max_containers=16, include_source=False, serialized=True)
def play(leg: str, journey: str, seed: bytes | None, search_limit: int):
    import pwd
    import tempfile
    user = pwd.getpwnam("node")
    home = Path(tempfile.mkdtemp(prefix="kruit-"))
    os.chown(home, user.pw_uid, user.pw_gid)
    if seed is not None:
        fixture = home / "batch-seed.json"
        fixture.write_bytes(seed)
        os.chown(fixture, user.pw_uid, user.pw_gid)
        fixture.chmod(0o400)
    env = {k: os.environ[k] for k in ["OPENAI_API_KEY", "EXA_API_KEY", "TYPESAFE_API_KEY",
                                      "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] if os.environ.get(k)}
    if leg != "claude":
        env.pop("ANTHROPIC_API_KEY", None)
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
    if leg == "claude" and not (env.get("ANTHROPIC_API_KEY") or env.get("CLAUDE_CODE_OAUTH_TOKEN")):
        raise ValueError("Claude test credentials missing")
    env.update(HOME=str(home), PATH=f"{SRC}/node_modules/.bin:" + os.environ["PATH"],
               LANG="C.UTF-8", DATABASE_URL=DATABASE_URL, PROTO_ROOT=str(home),
               PROTO_BATCH_SEED=str(home / "batch-seed.json"), MCP_TOOL_TIMEOUT="600000",
               PROTO_MODEL="claude-sonnet-5-5" if leg == "claude" else MODEL, PROTO_SIM_MODEL=MODEL,
               PROTO_PRICE="2,10", KIMI_PRICE_PER_MTOK="2,0.1,10",
               PROTO_PRICES=json.dumps({MODEL: [2, 0.1, 2.5, 10]}), PROTO_PROVIDER="openai",
               PROTO_SEARCH_USD=str(min(search_limit * 0.025, 0.10) if leg == "kimi" else min(search_limit * 0.10, 1)),
               PROTO_MAX_SEARCH_RUNS=str(search_limit), OPENAI_AGENTS_DISABLE_TRACING="1")
    if leg == "claude":
        # The SDK verifies every ancestor of its Unix socket. Modal's /tmp can be
        # world-writable without the sticky bit. Give this account a private /run directory.
        runtime_dir = tempfile.mkdtemp(prefix="kruit-peer-", dir="/run")
        os.chown(runtime_dir, user.pw_uid, user.pw_gid)
        env["XDG_RUNTIME_DIR"] = runtime_dir
        for key in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"):
            env[key] = env["PROTO_MODEL"]
        env["PROTO_REQUIRE_CLAUDE_MODEL"] = env["PROTO_MODEL"]
    subprocess.run(["service", "postgresql", "start"], check=True, stdout=subprocess.DEVNULL)
    entry = {"steer-live-input": "src/steer-probe.ts",
             "native-coordination": "src/native-openai-coordination.ts" if leg == "openai" else "src/native-coordination.ts",
             "native-role-peer": "src/native-role-peer.ts"}.get(journey, "src/play.ts")
    args = [str(SRC / "node_modules/.bin/tsx"), entry, journey, leg]
    import time
    started = time.monotonic()
    with tempfile.TemporaryFile() as log:
        try:
            proc = subprocess.run(args, cwd=SRC, env=env, user=user.pw_uid, group=user.pw_gid, extra_groups=[],
                                  stdout=log, stderr=subprocess.STDOUT, timeout=2450)
            code = proc.returncode
        except subprocess.TimeoutExpired:
            code = 124
        reports = list(home.glob("play-*.json"))
        if len(reports) != 1:
            log.seek(0, 2)
            log.seek(max(0, log.tell() - 6000))
            raw = log.read().decode(errors="replace")
            report = {"error": raw, "exit": code}
        else:
            report = json.loads(reports[0].read_bytes())
            if code:
                report["playerExit"] = code
    digest = hashlib.sha256()
    project = SRC.parents[1]
    sources = [*sorted((SRC / "src").glob("*.ts")), *sorted((SRC / "reference").glob("*.md")),
               project / "packages/core/src/recruiting-defaults.ts", project / "infra/acceptance/simulated-journeys.mjs",
               project / "infra/acceptance/candidate-mail-journeys.mjs", project / "packages/adapters/src/instantly-emulator.ts",
               project / "AGENTS.md", project / "pnpm-lock.yaml"]
    for source in sources:
        digest.update(str(source.relative_to(project)).encode() + b"\0" + source.read_bytes())
    report["execution"] = {"sourceSha256": digest.hexdigest(), "seedSha256": hashlib.sha256(seed).hexdigest() if seed else None,
                           "elapsedSeconds": round(time.monotonic() - started, 2), "environment": TEST_ENV}
    # Scrub credential echoes from SDK errors before they leave the container.
    text = json.dumps(report)
    for key, value in env.items():
        if key.endswith(("_KEY", "_TOKEN")) and value:
            text = text.replace(value, "[redacted]")
    return journey, leg, gzip.compress(text.encode())


@app.local_entrypoint()
def main(module: int, legs: str, output: str, journeys: str = "", seed_file: str = "", search_limit: int = 0):
    rows = [row.split("\t") for row in (ROOT / DOC / "kimi-code-run/modules.tsv").read_text().splitlines()]
    data = json.loads(subprocess.check_output(["node", "--input-type=module", "-e",
        "import {JOURNEYS} from './infra/acceptance/simulated-journeys.mjs';"
        "import {CANDIDATE_MAIL_JOURNEYS as mail} from './infra/acceptance/candidate-mail-journeys.mjs';"
        "console.log(JSON.stringify({original:JOURNEYS,mail}))"], cwd=ROOT))
    if module == 10:
        rows = [("10", j["name"], "free") for j in data["mail"]]
        if search_limit:
            raise ValueError("Candidate correspondence tests do not use paid search")
    if module == 11:
        if search_limit != 2:
            raise ValueError("The steering experiment requires a budget of two Exa calls")
        rows = [("11", "steer-live-input", "paid")]
        data["mail"].append({"name": "steer-live-input", "goals": ["Steer the unfinished search batch"]})
    if module == 12:
        if not set(legs.split(",")) <= {"claude", "openai"} or search_limit:
            raise ValueError("This native supervisor test supports Claude and OpenAI and uses no searches")
        rows = [("12","native-coordination","free")]
        data["mail"].append({"name":"native-coordination","goals":["Delegate two distinct native subagents and preserve approvals"]})
    if module == 13:
        if legs != "claude" or search_limit:
            raise ValueError("The persistent role peer test uses Claude only and zero searches")
        rows = [("13", "native-role-peer", "free")]
        data["mail"].append({"name": "native-role-peer", "goals": [
            "A live Kruit lead receives the stored hiring criterion and reference from a resumed role via native peer messages."
        ]})
    selected = [row for row in rows if row[0].split(".")[0] == str(module)]
    if journeys:
        names = set(journeys.split(","))
        selected = [row for row in selected if row[1] in names]
        if {r[1] for r in selected} != names:
            raise ValueError("Unknown journey for this module")
    harnesses = legs.split(",")
    if not selected or len(set(harnesses)) != len(harnesses) or set(harnesses) - {"claude", "kimi", "openai", "dsh"}:
        raise ValueError("Choose module 1–13 and a unique list of harnesses")
    if not 0 <= search_limit <= 12:
        raise ValueError("Per-play paid search cap must be 0–12")
    by_name = {j["name"]: j for j in data["original"] + data["mail"]}
    batch = [name for _, name, _ in selected if by_name[name].get("account") == "batch"]
    seed = Path(seed_file).read_bytes() if seed_file and batch else None
    if batch and not seed:
        raise ValueError("Batch fixture required for " + ", ".join(batch))
    dest = Path(output)
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    work = [(h, name, seed if name in batch else None, search_limit)
            for _, name, paid in selected for h in harnesses]
    work = [item for item in work if not (dest / f"{item[0]}-{item[1]}.json").exists()]
    if not work:
        return
    def run_one(item):
        leg, name, *_ = item
        handle = dest / f"{leg}-{name}.call"
        import fcntl
        with open(handle, "a+", opener=lambda p, flags: os.open(p, flags, 0o600)) as journal:
            fcntl.flock(journal, fcntl.LOCK_EX)
            journal.seek(0)
            call_id = journal.read().strip()
            if call_id:
                call = modal.FunctionCall.from_id(call_id)
            else:
                call = play.spawn(*item)
                journal.write(call.object_id)
                journal.flush()
                os.fsync(journal.fileno())
        case_name, harness_name, payload = call.get()
        report = json.loads(gzip.decompress(payload))
        goals = report.get("naturalVariantGoals") or ([report["goal"]] if "goal" in report else by_name[case_name]["goals"])
        try:
            report["agenticReview"] = review_record(report, goals, UI_ONLY.get(case_name, ()))
        except Exception as error:
            # Keep the run evidence if the separate read-only reviewer needs a retry.
            report["reviewError"] = type(error).__name__
        return case_name, harness_name, report

    incomplete = 0
    with ThreadPoolExecutor(max_workers=min(16, len(work))) as workers:
        pending = {workers.submit(run_one, item): item[:2] for item in work}
        for future in as_completed(pending):
            try:
                name, leg, report = future.result()
            except Exception as error:
                leg, name = pending[future]
                report = {"infraError": type(error).__name__}
            if report.get("naturalVariantGoals"):
                print(f"{leg} {name} standard premise not exercised; saving natural variant separately", flush=True)
                status = save_result(dest, name + "-natural-variant", leg, report, report["naturalVariantGoals"])
            else:
                status = save_result(dest, name, leg, report, by_name[name]["goals"])
            incomplete += status in {"unjudged", "transfer-incomplete"}
    if incomplete:
        raise RuntimeError(f"{incomplete} plays returned without a complete verdict")



def save_result(dest, name, leg, report, expected):
    file = dest / f"{leg}-{name}.json"
    import tempfile
    with tempfile.NamedTemporaryFile(mode="w", dir=dest, delete=False) as out:
        json.dump(report, out, ensure_ascii=False)
    try:
        os.link(out.name, file)
    except FileExistsError:
        report = json.loads(file.read_bytes())
    finally:
        os.unlink(out.name)
    records = report.get("records", {})
    if records.get("requiredNativeRoundTrip") and (
        records.get("nativeRoundTrip") is not True or records.get("contentComplete") is not True
    ):
        # A behavioural judgment remains available in the saved report. A missing original
        # input or return leg cannot establish that the recruiting state machine was exercised.
        status = "transfer-incomplete"
    elif "agenticReview" in report:
        status = report["agenticReview"]["verdict"]["status"]
    elif "reviewError" in report:
        status = "unjudged"
    else:
        status = verdict_status(report, expected)
    print(f"{leg} {name} {status}", flush=True)
    return status


@app.function(image=IMAGE, cpu=2, memory=4096,
              timeout=600, include_source=False, serialized=True)
def database_checks():
    """Run the repository's PostgreSQL contention and mail-receipt tests in a fresh database."""
    import tempfile
    subprocess.run(["service", "postgresql", "start"], check=True, stdout=subprocess.DEVNULL)
    env = dict(os.environ, DATABASE_URL=DATABASE_URL, VERIFY_DATABASE="1",
               SEQUENCE_TEST_DATABASE_URL=DATABASE_URL)
    files = ["packages/db/src/mail-replies.postgres.test.ts", "packages/db/src/recruiting-crm-workspace.postgres.test.ts",
             "packages/db/src/recruiting-sequences.postgres.test.ts",
             "packages/adapters/src/agent-session/tools/connector/sends.postgres.test.ts",
             "packages/adapters/src/child-jobs.postgres.test.ts",
             "packages/adapters/src/recruiting/roles/role-start.postgres.test.ts",
             "packages/adapters/src/agent-session/run-projection.postgres.test.ts",
             "packages/db/src/conversation-session.postgres.test.ts",
             "packages/adapters/src/agent-session/postgres-session-storage.postgres.test.ts"]
    with tempfile.TemporaryDirectory() as dest:
        result = Path(dest) / "vitest.json"
        config = Path(dest) / "vitest.config.mjs"
        config.write_text("export default { test: { setupFiles: ['/app/packages/testkit/src/pin-test-env.ts'] } }")
        vitest = ["/app/packages/db/node_modules/.bin/vitest", "run", "--root", "/app", "--config", str(config)]
        proc = subprocess.run([*vitest, "--no-file-parallelism", "--reporter=json", "--outputFile", str(result), *files],
                              cwd="/app", env=env, capture_output=True, text=True)
        if not result.exists():
            raise RuntimeError((proc.stdout + proc.stderr)[-2000:])
        report = json.loads(result.read_text())
        for suite in report["testResults"]:
            for test in suite.get("assertionResults", []):
                print(test["status"], test["title"], flush=True)
                if test["status"] == "failed":
                    print(str(test.get("failureMessages", [""])[0])[:350])
        print("Tests", report["numPassedTests"], "passed,", report["numFailedTests"], "failed,", report["numPendingTests"], "pending", flush=True)
        if proc.returncode or report["numPendingTests"] or not report["numPassedTests"]:
            raise RuntimeError("Postgres verification was incomplete")

        subprocess.run([*vitest, "--reporter=json",
                        "--outputFile", str(result), "packages/db/src/recruiting.postgres.test.ts", "-t",
                        "creates an independent identity, revision one|CAS appends one immutable revision"],
                       cwd="/app", env=env, check=True)
        cases = [case for suite in json.loads(result.read_text())["testResults"]
                 for case in suite["assertionResults"] if case["status"] == "passed"]
        if len(cases) != 2:
            raise RuntimeError("The role revision contention assertions did not both run")
        for case in cases:
            print("passed", case["title"], flush=True)

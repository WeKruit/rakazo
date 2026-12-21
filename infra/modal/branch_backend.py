"""A branch's own backend for the simulated customer, so a change is played before it merges.

A Modal Sandbox runs the testkit harness in --serve mode on this checkout: a fresh database, the
emulated email and connectors, the real model. It receives only the model setting from the test
environment's Secret, can reach only the model host, and stops itself after --minutes.

  pnpm sim:branch [--runtime claude|pi] [--minutes 60] [--search] [--web] [--env RAKAZO_NAME=value ...] [-- <simulated-customer args>]

--search also passes staging's people-search key and lets the backend reach only that service, for
the paid plays (feedback rounds, long searches). --web builds and serves this branch's web pages
through a second tunnel, for --ui and page plays. A second fresh account stands in for staging's
copied "batch" account, so its plays start empty here.

--deployed plays an existing deployment instead (RAKAZO_URL, RAKAZO_ORIGIN, RAKAZO_EMAIL and
RAKAZO_PASSWORD from the caller); only the simulated recruiter's model calls use the Sandbox.

--env RAKAZO_LANGUAGE_CHECK_URL=<url> (with --search) gives the judge the deployment's language check.
--env RAKAZO_SIM_PAGE_HOSTS=<hosts> (with --search) lets the backend read public pages a play links to.
--env RAKAZO_SIM_SANDBOX=desktop runs the agent's shell commands inside this Sandbox (default: fake).
--exa-record <file> (with --search) saves one play's paid search answers; --exa-replay <file> plays
the same journey again from them, so only the model runs live (a call past the recording goes live).

Without simulated-customer args it plays the free journeys that need no mailbox, copied account or
paid search. Each send play gets a new account whose mailbox is on the emulated mail service. Results land where the simulated customer writes them (--out, else simulated-<time>/).
Needs MODAL_TOKEN_ID/MODAL_TOKEN_SECRET. The simulated recruiter and its judge call the same model
the backend uses, through this Sandbox and its Secret (so a play spends the product's model account,
not the caller's), unless RAKAZO_SIM_MODEL_COMMAND names another command.
"""

import os
import secrets
import subprocess
import sys
import time
import urllib.request
import json
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ENVIRONMENT = "test"
CONFIG_SECRET = "wekruit-recruiting-test-config"
# The only settings taken from the Secret: everything else in it (email, lookup, search, OAuth
# keys) stays out of the process, and the network allowlist below backs that up.
MODEL_ENV = ("OPENAI_API_KEY", "PI_DEFAULT_PROVIDER", "PI_DEFAULT_MODEL")
MODEL_HOSTS = ["api.openai.com"]
# --search: staging's people-search key and its host, plus the public profile pages the
# per-requirement check reads (contact lookups and email stay out).
SEARCH_ENV = ("EXA_API_KEY", "TYPESAFE_API_KEY")
SEARCH_HOSTS = ["mcp.exa.ai", "api.exa.ai", "www.linkedin.com", "api.typesafe.ai"]
# --search also takes the judge's key, from its own Secret, so found people are checked as on staging.
JUDGE_SECRET = "wekruit-jev-test"
WEB_PORT = 5180
CASSETTE_FILE = "/tmp/exa-cassette.jsonl"
WEB_ORIGIN_FILE = "/tmp/web-origin"
PORT = 3110
DATABASE_URL = "postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo"
ORIGIN = "http://127.0.0.1:5180"  # the harness's web origin, which sign-in checks
# The emulated outreach mail service's mailboxes (added in the harness's serve mode) and the inbox the
# send plays write to; neither reaches real mail.
MAILBOX = "sender{n}@branch-mail.example.test"
# Not "inbox+…": Kruit read "Ethan Park inbox+noah…@" as the word inbox and dropped it (11-20).
RECIPIENT = "noah-sim@branch-mail.example.test"
PLAYS = ",".join([
    "change-mind-mid-run", "did-you-really-send", "progress-and-where", "one-off-email",
    "korean-recruiter-template", "template-sign-with-my-name", "two-asks-one-message",
    "no-made-up-details", "cannot-do-that-honestly", "switch-language-midway",
    "template-then-send", "verify-musthave-evidence-list",
])


def search_access(settings, enabled, runtime):
    profile_judge = settings.get("RAKAZO_LAUNCH_PROFILE_JUDGE") == "1"
    if profile_judge and not (enabled and runtime == "claude" and settings.get("RAKAZO_LAUNCH_TOTAL_TARGETS")):
        raise ValueError("The profile evaluator requires a bounded Claude search")
    if not enabled:
        return (), []
    if "RAKAZO_LAUNCH_TOTAL_TARGETS" not in settings:
        return SEARCH_ENV, SEARCH_HOSTS + language_hosts(settings)
    # Only the Claude budget proxy accounts for the optional per-profile evaluator.
    hosts = ["mcp.exa.ai", "api.exa.ai"]
    if profile_judge:
        hosts.append("api.typesafe.ai")
    return (SEARCH_ENV if profile_judge else ("EXA_API_KEY",)), hosts + language_hosts(settings)


def inside():
    """In the sandbox: start the harness with the model setting and the caller's RAKAZO_* only."""
    search = os.environ.get("BRANCH_SEARCH") == "1"
    runtime = os.environ["BRANCH_AGENT_RUNTIME"]
    search_env, search_hosts = search_access(os.environ, search, runtime)
    keep = {"PATH", "HOME", "LANG", "NODE_VERSION", "SIGNUP_ALLOWLIST", "FAULT_INJECTION", *MODEL_ENV,
            *(("ANTHROPIC_API_KEY",) if runtime == "claude" else ()), *search_env}
    env = {k: v for k, v in os.environ.items() if k in keep or k.startswith("RAKAZO_")}
    env.update(INTEGRATION_DATABASE_URL=DATABASE_URL, API_PORT=str(PORT), HARNESS_HOST="0.0.0.0",
               WEB_PORT=str(WEB_PORT))
    if search:
        env["HARNESS_LIVE_HOSTS"] = ",".join(search_hosts)
    os.chdir("/app")
    if os.environ.get("BRANCH_WEB") == "1":
        # The caller writes the web tunnel's URL once the Sandbox is up; sign-in checks that origin.
        for _ in range(120):
            if os.path.exists(WEB_ORIGIN_FILE):
                break
            time.sleep(1)
        env["HARNESS_WEB_ORIGIN"] = Path(WEB_ORIGIN_FILE).read_text().strip()
    # --sandbox desktop: the agent's shell commands run in this Sandbox instead of the fake one.
    sandbox = os.environ.get("RAKAZO_SIM_SANDBOX", "fake")
    if runtime == "claude":
        import pwd
        user = pwd.getpwnam("node")
        reports = Path("/app/test-report")
        reports.mkdir(exist_ok=True)
        os.chown(reports, user.pw_uid, user.pw_gid)
        from tempfile import mkdtemp
        # Native SDK peer sockets require a trusted parent; Modal's /tmp is world-writable.
        runtime_dir = mkdtemp(prefix="kruit-", dir="/run")
        os.chown(runtime_dir, user.pw_uid, user.pw_gid)
        env.update(HOME=user.pw_dir, PI_DEFAULT_PROVIDER="anthropic", PI_DEFAULT_MODEL="claude-sonnet-5-5",
                   BRANCH_IMAGE_PREBUILT="1", NODE_ENV="test", XDG_RUNTIME_DIR=runtime_dir)
        budget = float(env.setdefault("RAKAZO_LAUNCH_MODEL_BUDGET_USD", "2"))
        if budget <= 0:
            raise ValueError("The normal-product replay budget must be positive")
        os.execvpe("runuser", ["runuser", "-u", "node", "--", "node", "--import", "tsx",
                             "infra/acceptance/fixtures/claude-budget-proxy.mjs", "--serve",
                             "--runtime=claude", f"--sandbox={sandbox}"], env)
    os.execvpe("pnpm", ["pnpm", "exec", "tsx", "packages/testkit/src/cli/harness.ts", "--serve",
                        f"--runtime={runtime}", f"--sandbox={sandbox}"], env)


def postgres_image():
    import modal
    return (
        modal.Image.from_registry("node:24.22.0-bookworm-slim", add_python="3.11")
        .apt_install("ca-certificates", "git", "openssl", "curl", "gnupg", "poppler-utils",
                     "chromium", "fonts-liberation", "fonts-noto-cjk")
        # Postgres 16 like the harness's own container: the role saves use 16's IS JSON.
        .run_commands(
            "curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg",
            "echo 'deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt"
            " bookworm-pgdg main' > /etc/apt/sources.list.d/pgdg.list",
            "apt-get update && apt-get install -y --no-install-recommends postgresql-16",
            "corepack enable", "corepack prepare pnpm@9.15.0 --activate",
            "service postgresql start && su postgres -c \"psql -c \\\"CREATE ROLE rakazo LOGIN SUPERUSER"
            " PASSWORD 'rakazo'\\\"\" && su postgres -c 'createdb -O rakazo rakazo' && service postgresql stop",
        )
        .workdir("/app")
    )


def image(web):
    import modal
    ignore = (ROOT / ".dockerignore").read_text().splitlines()
    return (
        postgres_image()
        .add_local_file(ROOT / "package.json", "/app/package.json", copy=True)
        .add_local_file(ROOT / "pnpm-lock.yaml", "/app/pnpm-lock.yaml", copy=True)
        .add_local_file(ROOT / "pnpm-workspace.yaml", "/app/pnpm-workspace.yaml", copy=True)
        .add_local_file(ROOT / ".npmrc", "/app/.npmrc", copy=True)
        .run_commands("pnpm fetch --frozen-lockfile")
        .add_local_dir(ROOT, "/app", copy=True,
                       ignore=modal.FilePatternMatcher(*ignore, "**/__pycache__", "**/__pycache__/**"))
        .run_commands("pnpm install --offline --frozen-lockfile", "pnpm --filter @rakazo/db generate",
                      *(["pnpm --filter @rakazo/web build"] if web else []))
    )


def sign_up(url, origin, email, password, name):
    """Creates a verified account: sign up, then follow the link the emulated mailbox received."""
    request = urllib.request.Request(
        f"{url}/api/auth/sign-up/email", method="POST",
        data=json.dumps({"email": email, "password": password, "name": name}).encode(),
        headers={"content-type": "application/json", "origin": origin})
    urllib.request.urlopen(request, timeout=60).read()
    mails = json.load(urllib.request.urlopen(f"{url}/__e2e/emails", timeout=60))
    link = next((word for mail in reversed(mails) if email in json.dumps(mail.get("to", ""))
                 for word in mail.get("text", "").split() if "verify" in word and word.startswith("http")), None)
    if not link:
        print(f"no verification link for {email} among {len(mails)} email(s)", flush=True)
        return
    path = link.split("/", 3)[3]
    try:  # it then redirects to the web origin
        urllib.request.urlopen(urllib.request.Request(f"{url}/{path}", headers={"origin": origin}), timeout=60)
    except OSError:
        pass


# Runs inside the Sandbox: one Responses call with the backend's own model setting.
MODEL_CALL = """
import fcntl, json, os, sys, urllib.request
budget = os.environ.get("RAKAZO_SIM_ACTOR_BUDGET_USD")
model = "gpt-6.2-sol" if budget else os.environ["PI_DEFAULT_MODEL"]
prompt = sys.stdin.read()
maximum = 8192
def change(amount, reserve=False):
    if not budget:
        return
    with open("/tmp/recruiting-sim-actors.usd", "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        total = float(f.read() or 0) + amount
        if reserve and total > float(budget):
            sys.exit("Test actor budget reached")
        f.seek(0)
        f.truncate()
        f.write(str(total))
        f.flush()
body = json.dumps({"model": model, "max_output_tokens": maximum, "reasoning": {"effort": "low"}, "store": False, "input": prompt}).encode()
# Reserve using the UTF-8 byte length as an upper bound on input tokens plus protocol overhead.
reservation = ((len(prompt.encode()) + 256) * 2 + maximum * 10) / 1e6
change(reservation, True)
request = urllib.request.Request("https://api.openai.com/v1/responses", data=body, headers={
    "authorization": "Bearer " + os.environ["OPENAI_API_KEY"], "content-type": "application/json"})
reply = json.load(urllib.request.urlopen(request, timeout=600))
usage = reply.get("usage", {})
if isinstance(usage.get("input_tokens"), int) and isinstance(usage.get("output_tokens"), int):
    cached = usage.get("input_tokens_details", {}).get("cached_tokens", 0)
    cost = ((usage["input_tokens"] - cached) * 2 + cached * .1 + usage["output_tokens"] * 10) / 1e6
    change(cost - reservation)
print("".join(part.get("text", "") for item in reply.get("output", []) if item.get("type") == "message"
              for part in item.get("content", [])))
"""


# The one test mailbox of our own that answers as a candidate on stage (user decision 2026-12-17,
# P17). The mail service key stays in the Sandbox: this code lists only mail to or from that
# mailbox and replies only from it, to an email it received.
INSTANTLY_CALL = """
import html, json, os, re, sys, urllib.parse, urllib.request
mailbox = sys.argv[1].strip().lower()
call = json.load(sys.stdin)
def rest(method, path, body=None):
    request = urllib.request.Request("https://api.instantly.ai/api/v2" + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"authorization": "Bearer " + os.environ["INSTANTLY_API_KEY"], "content-type": "application/json",
                 # The service's edge refuses Python's default client name (error 1010).
                 "user-agent": "rakazo-acceptance/1.0"})
    return json.load(urllib.request.urlopen(request, timeout=60))
KEEP = ("id", "eaccount", "lead", "ue_type", "from_address_email", "to_address_email_list", "subject",
        "timestamp_created", "campaign_id", "thread_id", "body")
def short(email):
    out = {key: email.get(key) for key in KEEP}
    body = email.get("body") or {}
    # A campaign email's listed copy can carry only HTML; the candidate reads it as text.
    text = body.get("text") or re.sub(r"\\s*\\n\\s*", "\\n", html.unescape(re.sub(r"<(br|/p|/div)[^>]*>", "\\n", re.sub(r"<(?!br|/p|/div)[^>]+>", "", body.get("html") or "")))).strip()
    out["body"] = {"text": text}
    return out
if call["op"] == "list":
    field = call["by"]
    if field not in ("lead", "eaccount"):
        sys.exit("list by lead or eaccount")
    query = urllib.parse.urlencode({field: mailbox, "limit": 50})
    items = rest("GET", "/emails?" + query).get("items", [])
    print(json.dumps([short(email) for email in items if mailbox in (str(email.get("lead", "")).lower(), str(email.get("eaccount", "")).lower())]))
elif call["op"] == "answer":
    # The candidate answers the role's email it was sent: in its own copy's thread when the mail
    # service lists that copy, else as a single send back to the role mailbox with "Re:" subject.
    role_email = rest("GET", "/emails/" + urllib.parse.quote(call["role_email_id"]))
    if str(role_email.get("lead", "")).lower() != mailbox or role_email.get("ue_type") not in (1, 3):
        sys.exit("answer only an email the role sent to this mailbox")
    role_mailbox = str(role_email["eaccount"]).lower()
    subject = "Re: " + str(role_email.get("subject") or "").removeprefix("Re: ")
    text = call["text"]
    html = "<p>" + text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\\n", "<br />") + "</p>"
    own = [email for email in rest("GET", "/emails?" + urllib.parse.urlencode({"eaccount": mailbox, "limit": 50})).get("items", [])
           if email.get("ue_type") == 2 and str(email.get("eaccount", "")).lower() == mailbox
           and str(email.get("from_address_email", "")).lower() == role_mailbox
           and str(email.get("subject") or "").removeprefix("Re: ") == str(role_email.get("subject") or "").removeprefix("Re: ")]
    if own:
        rest("POST", "/emails/reply", {"reply_to_uuid": own[0]["id"], "eaccount": mailbox, "subject": subject,
                                       "body": {"text": text, "html": html}})
        print(json.dumps({"path": "reply"}))
    else:
        rest("POST", "/emails/test", {"eaccount": mailbox, "to_address_email_list": role_mailbox, "subject": subject,
                                      "body": {"html": html}})
        print(json.dumps({"path": "send"}))
else:
    sys.exit("unknown operation")
"""


def instantly_call(sandbox_id, mailbox):
    """The candidate mailbox command: one JSON call on stdin, its JSON answer on stdout."""
    import modal
    process = modal.Sandbox.from_id(sandbox_id).exec("python3", "-c", INSTANTLY_CALL, mailbox)
    process.stdin.write(sys.stdin.read().encode())
    process.stdin.write_eof()
    process.stdin.drain()
    out = process.stdout.read()
    if process.wait() != 0:
        sys.exit(process.stderr.read()[-300:])
    sys.stdout.write(out)
    return 0


def model_call(sandbox_id):
    """The simulated customer's model command: the prompt on stdin, the reply on stdout."""
    import modal
    process = modal.Sandbox.from_id(sandbox_id).exec("python3", "-c", MODEL_CALL)
    process.stdin.write(sys.stdin.read().encode())
    process.stdin.write_eof()
    process.stdin.drain()
    out = process.stdout.read()
    if process.wait() != 0:
        sys.exit(process.stderr.read()[-300:])
    sys.stdout.write(out)
    return 0


FAILED_STEPS = """select count(*), payload->>'name', left(regexp_replace(payload->>'error', '\\s+', ' ', 'g'), 160)
from events where type = 'agent.tool.completed' and coalesce(payload->>'error', '') <> ''
group by 2, 3 order by 1 desc"""


def language_hosts(settings):
    """The host of the deployment's language check, when --env RAKAZO_LANGUAGE_CHECK_URL names it,
    and the public page hosts a play links to (--env RAKAZO_SIM_PAGE_HOSTS=a.example,b.example)."""
    from urllib.parse import urlparse
    host = urlparse(settings.get("RAKAZO_LANGUAGE_CHECK_URL", "")).hostname
    pages = [h.strip() for h in settings.get("RAKAZO_SIM_PAGE_HOSTS", "").split(",") if h.strip()]
    return ([host] if host else []) + pages


def verify_restart_cards(output, limit, scenario="restart-cards"):
    """One disposable product API, independent OS workers, PG16 and an internal mailbox."""
    import modal
    if scenario not in ("restart-cards", "candidate-mail", "candidate-injection", "candidate-reschedule", "hiring-handoff", "hiring-post-interview") or (scenario in ("hiring-handoff", "hiring-post-interview") and not 0.30 < limit <= 2) or not 0 < limit or (scenario in ("candidate-mail", "candidate-injection") and limit > 3) or (scenario == "candidate-reschedule" and limit > 2):
        raise ValueError("Unknown product test or candidate-mail spending cap")
    app = modal.App.lookup("rakazo-branch-plays", create_if_missing=True, environment_name=ENVIRONMENT)
    secrets_for_play = [modal.Secret.from_name(CONFIG_SECRET, environment_name=ENVIRONMENT)]
    if os.environ.get("ANTHROPIC_API_KEY"):
        secrets_for_play.append(modal.Secret.from_dict({"ANTHROPIC_API_KEY": os.environ["ANTHROPIC_API_KEY"]}))
    sandbox = modal.Sandbox.create("sleep", "840", app=app, image=image(False), secrets=secrets_for_play,
                                   outbound_domain_allowlist=["api.anthropic.com", "api.openai.com"],
                                   timeout=900, cpu=2.0, memory=4096)
    try:
        task = sandbox.exec("python3", "/app/infra/modal/branch_backend.py", "--inside-"+scenario, str(limit))
        status = task.wait()
        data = sandbox.exec("cat", "/tmp/product-card-result.json").stdout.read()
        if not data:
            # Diagnostic types/locations identify setup failures without printing any config.
            notes = [line for line in task.stderr.read().splitlines()
                     if line.startswith(("Error:", "TypeError:", "ModuleNotFoundError:"))]
            raise RuntimeError("Product fixture setup failed: " + " ".join(notes)[-250:])
        report = json.loads(data)
        Path(output).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print("normal API "+scenario+" gate:", report.get("failure", {}).get("message", "completed"),
              "sandbox", sandbox.object_id, flush=True)
        return status
    finally:
        sandbox.terminate()


def inside_restart_cards(limit, scenario="restart-cards"):
    import pwd
    user = pwd.getpwnam("node")
    env = {k: os.environ[k] for k in ("PATH", "OPENAI_API_KEY", "ANTHROPIC_API_KEY")}
    database = DATABASE_URL.rsplit("/", 1)[0] + "/product_role_launch"
    env.update(DATABASE_URL=database, REALTIME_DATABASE_URL=database, NODE_ENV="test", LANG="C.UTF-8",
               HOME=user.pw_dir, LOG_LEVEL="error", DATA_DIR="/tmp/product-launch-files",
               LAUNCH_MODEL_BUDGET_USD=str(limit), LAUNCH_SCENARIO=scenario, LAUNCH_REPORT="/tmp/product-card-result.json", XDG_RUNTIME_DIR="/run/product-launch-sdk")
    subprocess.run(["service", "postgresql", "start"], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(["runuser", "-u", "postgres", "--", "createdb", "-O", "rakazo", "product_role_launch"], check=True)
    subprocess.run(["node_modules/.bin/prisma", "migrate", "deploy"], env=env, cwd="/app/packages/db", check=True,
                   stdout=subprocess.DEVNULL)
    os.mkdir(env["XDG_RUNTIME_DIR"], 0o700)
    os.chown(env["XDG_RUNTIME_DIR"], user.pw_uid, user.pw_gid)
    entry = {"restart-cards": "infra/acceptance/product-card-restart.mjs", "candidate-mail": "infra/acceptance/product-candidate-correspondence.mjs", "candidate-injection": "infra/acceptance/product-candidate-correspondence.mjs", "candidate-reschedule": "infra/acceptance/product-candidate-correspondence.mjs", "hiring-handoff": "infra/acceptance/fixtures/handoff-model-gateways.mjs", "hiring-post-interview": "infra/acceptance/fixtures/handoff-model-gateways.mjs"}[scenario]
    cmd = ["runuser", "-u", "node", "--", "node", "--import", "tsx", entry]
    return subprocess.run(cmd, cwd="/app", env=env, stdout=subprocess.DEVNULL).returncode


def branch_revision():
    # The uploaded working tree excludes .git. Never label local edits as HEAD.
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT):
        return ""
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()


def branch_context():
    import modal
    sandbox = modal.Sandbox.from_id(os.environ["RAKAZO_SIM_REVIEW_SANDBOX"])
    if sandbox.tunnels()[PORT].url.rstrip("/") != os.environ["RAKAZO_URL"].rstrip("/"):
        return 2
    task = sandbox.exec("env", "DATABASE_URL=" + DATABASE_URL, "node", *json.load(sys.stdin), timeout=30)
    rows = task.stdout.read()
    if task.wait() != 0:
        return 2
    sys.stdout.write(rows)
    return 0


def main(argv):
    import modal
    split = argv.index("--") if "--" in argv else len(argv)
    own, plays = argv[:split], argv[split + 1:] or ["--journeys", PLAYS]
    # One play per scenario on a branch unless asked for more: a branch replay is a quick check, not the gate.
    if "--samples" not in plays:
        plays += ["--samples", "1"]
    minutes = int(own[own.index("--minutes") + 1]) if "--minutes" in own else 60
    extra = dict(own[i + 1].split("=", 1) for i, a in enumerate(own) if a == "--env")
    if any(not name.startswith("RAKAZO_") for name in extra):
        sys.exit("--env takes RAKAZO_* settings only")
    if "--judge-saved" in own or "--deployed" in own:
        # Only the model calls run in a Sandbox: re-judging a saved play, or playing the deployment
        # that RAKAZO_URL/RAKAZO_EMAIL/RAKAZO_PASSWORD name (staging after a release).
        app = modal.App.lookup("rakazo-branch-plays", create_if_missing=True, environment_name=ENVIRONMENT)
        seconds = 360 if "--judge-saved" in own else minutes * 60
        # A stage play whose candidate is the named test mailbox also reaches the mail service.
        mailbox = os.environ.get("RAKAZO_SIM_CANDIDATE_MAILBOX", "").strip()
        sandbox = modal.Sandbox.create(
            "sleep", str(seconds), app=app, image=modal.Image.debian_slim(python_version="3.11"),
            timeout=seconds + 60,
            outbound_domain_allowlist=MODEL_HOSTS + (["api.instantly.ai"] if mailbox and "--deployed" in own else []),
            secrets=[modal.Secret.from_name(CONFIG_SECRET, environment_name=ENVIRONMENT)])
        try:
            env = {**os.environ, "RAKAZO_SIM_MODEL_COMMAND":
                   f"python3 {Path(__file__).resolve()} --model-call {sandbox.object_id}"}
            if mailbox and "--deployed" in own:
                env["RAKAZO_SIM_CANDIDATE_MAIL_COMMAND"] = (
                    f"python3 {Path(__file__).resolve()} --instantly-call {sandbox.object_id} {mailbox}")
            if "--judge-saved" in own:
                source = Path(own[own.index("--judge-saved") + 1]).resolve(strict=True)
                plays = ["--judge-saved", str(source), "--out", str(source.parent)]
            return subprocess.call(["node", str(ROOT / "infra/acceptance/simulated-customer.mjs"), *plays],
                                   cwd=ROOT, env=env)
        finally:
            sandbox.terminate()
    if "--sha" in plays or "RAKAZO_GIT_SHA" in extra:
        sys.exit("Branch revision is determined by the uploaded checkout.")
    revision = branch_revision()
    extra["RAKAZO_GIT_SHA"] = revision
    search, web = "--search" in own, "--web" in own
    qualified_search = search and "exa-qualified-recruiting" in plays
    if qualified_search:
        total_targets = int(extra.setdefault("RAKAZO_LAUNCH_TOTAL_TARGETS", "25"))
        if not 0 <= total_targets <= 25:
            sys.exit("The full acceptance round permits at most twenty-five requested people")
    runtime = own[own.index("--runtime") + 1] if "--runtime" in own else "pi"
    if runtime not in ("claude", "pi"):
        sys.exit("--runtime requires claude or pi")
    search_env, search_hosts = search_access(extra, search, runtime)
    # --exa-record/--exa-replay <file>: one play's paid search answers are recorded to, or replayed
    # from, a cassette (infra/acceptance/fixtures/exa-cassette.mjs). Calls are matched by kind and
    # order within the play, so a cassette holds exactly one play.
    cassette = next(((flag[6:], Path(own[own.index(flag) + 1]).resolve())
                     for flag in ("--exa-record", "--exa-replay") if flag in own), None)
    if cassette:
        journeys = plays[plays.index("--journeys") + 1].split(",") if "--journeys" in plays else []
        if runtime != "claude" or not search or len(journeys) != 1 or plays[plays.index("--samples") + 1] != "1":
            sys.exit("--exa-record/--exa-replay take --runtime claude --search and one journey with --samples 1")
        if cassette[0] == "replay" and not cassette[1].is_file():
            sys.exit(f"no cassette at {cassette[1]}")
        extra.update(RAKAZO_EXA_CASSETTE=cassette[0], RAKAZO_EXA_CASSETTE_FILE=CASSETTE_FILE)
        if cassette[0] == "record" and journeys[0].startswith("big-find-"):
            # The approved big-ask set (2026-12-08) is recorded like its staging rounds run: no 25-person test cap.
            extra["RAKAZO_EXA_BIG_ASK_RECORD"] = "1"
    # Keep any supplied test credential in this one sandbox. A configured test
    # secret can supply the same field without copying it to the local caller.
    claude_key = os.environ.get("ANTHROPIC_API_KEY") if runtime == "claude" else None
    owner, password = "branch-owner@example.com", f"Branch-{secrets.token_urlsafe(18)}"
    batch, batch_password = "branch-batch@example.com", f"Branch-{secrets.token_urlsafe(18)}"

    app = modal.App.lookup("rakazo-branch-plays", create_if_missing=True, environment_name=ENVIRONMENT)
    print("building the branch image (cached after the first run)", flush=True)
    sandbox = modal.Sandbox.create(
        "bash", "-c", "service postgresql start >/dev/null && exec python3 /app/infra/modal/branch_backend.py --inside",
        app=app, image=image(web),
        secrets=[modal.Secret.from_name(CONFIG_SECRET, environment_name=ENVIRONMENT),
                 *([modal.Secret.from_dict({"ANTHROPIC_API_KEY": claude_key})] if claude_key else []),
                 *([modal.Secret.from_name(JUDGE_SECRET, environment_name=ENVIRONMENT)] if "TYPESAFE_API_KEY" in search_env else []),
                 modal.Secret.from_dict({**extra, "SIGNUP_ALLOWLIST": "@example.com",
                                         "BRANCH_AGENT_RUNTIME": runtime,
                                         "BRANCH_SEARCH": "1" if search else "0", "BRANCH_WEB": "1" if web else "0"})],
        outbound_domain_allowlist=MODEL_HOSTS + (["api.anthropic.com"] if runtime == "claude" else [])
        + search_hosts,
        encrypted_ports=[PORT, *([WEB_PORT] if web else [])],
        timeout=minutes * 60, cpu=2.0, memory=4096,
    )
    try:
        if branch_revision() != revision:
            print("Branch checkout changed during launch. Evidence unavailable.", file=sys.stderr)
            return 2
        if cassette and cassette[0] == "replay":
            upload = sandbox.exec("bash", "-c", f"cat > {CASSETTE_FILE} && chmod 644 {CASSETTE_FILE}")
            upload.stdin.write(cassette[1].read_bytes())
            upload.stdin.write_eof()
            upload.stdin.drain()
            upload.wait()
        origin = ORIGIN
        if web:
            origin = sandbox.tunnels()[WEB_PORT].url
            sandbox.exec("bash", "-c", f"echo {origin} > {WEB_ORIGIN_FILE}").wait()
        report_dir = Path(plays[plays.index("--out") + 1]).resolve() if "--out" in plays else Path(tempfile.gettempdir())
        report_dir.mkdir(parents=True, exist_ok=True)
        log_path = report_dir / "rakazo-branch-backend.log"
        log = open(log_path, "w")
        needs_judge = extra.get("RAKAZO_LAUNCH_PROFILE_JUDGE") == "1"
        for line in sandbox.stdout:
            log.write(line)
            if line.strip() == "judge saved":
                needs_judge = False
            if "SERVING" in line:
                break
        else:
            sys.exit(f"the branch backend stopped before serving; see {log_path}\n{sandbox.stderr.read()[-2000:]}")
        if needs_judge:
            sys.exit("The requested profile evaluator did not verify. No search was started.")
        # Keep the backend's own log for the rest of the run, to see why a play failed.
        def keep_log():
            try:
                for line in sandbox.stdout:
                    log.write(line)
                    log.flush()
            except Exception:  # the stream closes when the Sandbox stops
                pass
        threading.Thread(target=keep_log, daemon=True).start()
        url = sandbox.tunnels()[PORT].url
        sign_up(url, origin, owner, password, "Branch Owner")
        sign_up(url, origin, batch, batch_password, "Batch Recruiter")
        print(f"branch backend up at {url}{f' (web {origin})' if web else ''}; playing {' '.join(plays)}", flush=True)
        # Mailbox, copied-account and recipient settings point at staging accounts, not this backend.
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("RAKAZO_MAILBOX_", "RAKAZO_BATCH_", "RAKAZO_SIM_RECIPIENTS"))}
        env.update(RAKAZO_URL=url, RAKAZO_ORIGIN=origin, RAKAZO_EMAIL=owner, RAKAZO_PASSWORD=password,
                   RAKAZO_SIM_BRANCH_REVISION=revision, RAKAZO_SIM_REVIEW_SANDBOX=sandbox.object_id, RAKAZO_SIM_REVIEW_PYTHON=sys.executable,
                   RAKAZO_BATCH_EMAIL=batch, RAKAZO_BATCH_PASSWORD=batch_password,
                   RAKAZO_SIM_RECIPIENTS=RECIPIENT,
                   # Each send play gets a new account holding the next emulated mailbox, so plays
                   # never share an account's roles or sends.
                   RAKAZO_FRESH_SENDER=MAILBOX)
        # 11-24: the plays' own model calls had used the caller's Claude account and ran it out.
        env.setdefault("RAKAZO_SIM_MODEL_COMMAND",
                       f"{sys.executable} {Path(__file__).resolve()} --model-call {sandbox.object_id}")
        started = time.time()
        code = subprocess.call(["node", str(ROOT / "infra/acceptance/simulated-customer.mjs"), *plays], env=env, cwd=ROOT)
        if "RAKAZO_SIM_ACTOR_BUDGET_USD" in extra:
            spend = sandbox.exec("cat", "/tmp/recruiting-sim-actors.usd").stdout.read().strip()
            if spend:
                (report_dir / "actor-cost-usd.txt").write_text(str(float(spend)))
        if cassette:
            answers = sandbox.exec("cat", CASSETTE_FILE).stdout.read()
            if cassette[0] == "record":
                cassette[1].parent.mkdir(parents=True, exist_ok=True)
                cassette[1].write_text(answers)
            misses = [line for line in log_path.read_text().splitlines() if "exa-cassette" in line]
            print(f"search cassette {cassette[0]}: {len(answers.splitlines())} answers"
                  f"{f', last miss {misses[-1]}' if misses else ', no misses'}", flush=True)
        # The test database too (fake accounts only), to read what a play's tools returned.
        dump_path = log_path.with_suffix(".dump")
        dump = sandbox.exec("bash", "-c", f"pg_dump -Fc {DATABASE_URL}", text=False)
        dump_path.write_bytes(dump.stdout.read())
        # Every step that failed in the plays, counted by tool and reason, beside the play reports.
        failed = sandbox.exec("psql", DATABASE_URL, "-At", "-F", " | ", "-c", FAILED_STEPS).stdout.read().strip()
        print(f"failed steps (count | tool | reason):\n{failed or 'none'}", flush=True)
        if "--out" in plays:
            out = Path(plays[plays.index("--out") + 1])
            out.mkdir(parents=True, exist_ok=True)
            (out / "failed-steps.txt").write_text(f"count | tool | reason\n{failed or 'none'}\n")
        print(f"plays finished in {round((time.time() - started) / 60)} min, exit {code}; backend log {log_path},"
              f" database {dump_path} (pg_restore it to inspect)", flush=True)
        return code
    finally:
        sandbox.terminate()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--run-context"]:
        sys.exit(branch_context())
    if sys.argv[1:2] == ["--hiring-post-interview"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]), "hiring-post-interview"))
    if sys.argv[1:2] == ["--inside-hiring-post-interview"]:
        sys.exit(inside_restart_cards(float(sys.argv[2]), "hiring-post-interview"))
    if sys.argv[1:2] == ["--hiring-handoff"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]), "hiring-handoff"))
    if sys.argv[1:2] == ["--inside-hiring-handoff"]:
        sys.exit(inside_restart_cards(float(sys.argv[2]), "hiring-handoff"))
    if sys.argv[1:2] == ["--candidate-reschedule"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]), "candidate-reschedule"))
    if sys.argv[1:2] == ["--inside-candidate-reschedule"]:
        sys.exit(inside_restart_cards(float(sys.argv[2]), "candidate-reschedule"))
    if sys.argv[1:2] == ["--candidate-mail"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]) if len(sys.argv) > 3 else 1.10, "candidate-mail"))
    if sys.argv[1:2] == ["--inside-candidate-mail"]:
        sys.exit(inside_restart_cards(float(sys.argv[2]), "candidate-mail"))
    if sys.argv[1:2] == ["--candidate-injection"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]) if len(sys.argv) > 3 else 1.10, "candidate-injection"))
    if sys.argv[1:2] == ["--inside-candidate-injection"]:
        sys.exit(inside_restart_cards(float(sys.argv[2]), "candidate-injection"))
    if sys.argv[1:2] == ["--restart-cards"]:
        sys.exit(verify_restart_cards(sys.argv[2], float(sys.argv[3]) if len(sys.argv) > 3 else 1.75))
    if sys.argv[1:2] == ["--inside-restart-cards"]:
        sys.exit(inside_restart_cards(float(sys.argv[2])))
    if sys.argv[1:] == ["--inside"]:
        inside()
    if sys.argv[1:2] == ["--instantly-call"]:
        sys.exit(instantly_call(sys.argv[2], sys.argv[3]))
    if sys.argv[1:2] == ["--model-call"]:
        sys.exit(model_call(sys.argv[2]))
    sys.exit(main(sys.argv[1:]))

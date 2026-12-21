#!/usr/bin/env node
// Checks a pull request against the development standard in AGENTS.md ("Development standard").
// Each rule catches a pattern that has already cost this project a bad release or a wasted day.
// A PR may skip one rule on purpose with a line in its description:
//   Standard-Exception: <rule> — <why>
//
//   node scripts/check-dev-standard.mjs --base origin/main [--head HEAD] [--body-file pr.md]
//
// Needs only git and Node; no install.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** Files this big take new code in a focused module of their own, not more lines. */
export const LARGE_FILE_LINES = 3000;
/** A file that did not exist before this change stays within this many lines. */
export const NEW_FILE_LINES = 800;
export const LARGE_FILE_MAX_GROWTH = 150;
/** A diff that deletes this share of an existing file's lines is a rewrite or a reformat. */
export const REWRITE_SHARE = 0.5;
export const REWRITE_MIN_LINES = 200;
/** Where agent instructions live; a change here is a behaviour fix and needs an eval. */
export const AGENT_TEXT_FILES = [
  "packages/core/src/recruiting-defaults.ts",
  "packages/core/src/recruiting-playbook.ts",
];
/** Code that decides what Kruit does in a turn; a change here also needs an eval (pnpm sim:branch). */
export const AGENT_BEHAVIOUR_PREFIXES = [
  "packages/adapters/src/executor",
  "packages/adapters/src/turn-end-guard",
  "packages/adapters/src/recruiting/roles/global-role-writes",
  "packages/adapters/src/group-handoff",
  "packages/adapters/src/pi-",
  "packages/core/src/recruiting-",
];
const isAgentBehaviour = (path) =>
  AGENT_TEXT_FILES.includes(path) ||
  (AGENT_BEHAVIOUR_PREFIXES.some((prefix) => path.startsWith(prefix)) &&
    !/\.test\.[cm]?[jt]s$/.test(path));
/**
 * Product code, where a person's or the agent's own words pass through. P9: human-written text
 * goes only to the model; code handles structured facts. A new pattern that looks for words in
 * text is how code starts deciding what someone meant.
 */
export const PRODUCT_CODE = /^(?:packages|apps)\/.+\.(?:[cm]?[jt]sx?)$/;
/**
 * Code that talks to the database, scripts and probes included: the app reaches Postgres through
 * a transaction pooler, where a session-level SET stays on a shared server connection and changes
 * other requests (12-10: a probe's SET default_transaction_read_only failed ~1,200 app writes).
 */
const DB_CLIENT_CODE = /^(?:(?:packages|apps)\/.+\.[cm]?[jt]sx?|(?:scripts|infra)\/.+\.(?:[cm]?[jt]sx?|py|sh))$/;
const SESSION_SET =
  /\bSET\s+(?:SESSION\s+)?(?:default_transaction_\w+|transaction_read_only|statement_timeout|lock_timeout|idle_in_transaction_session_timeout|search_path|session_authorization|work_mem|plan_cache_mode|jit|synchronous_commit|session_replication_role|enable_\w+|"?[a-z_]+\.[a-z_]+"?)\s*(?:=|TO\b)|\bset_config\s*\([^)]*,\s*false\s*\)/i;
const MIGRATION_FILE = /^packages\/db\/prisma\/migrations\/[^/]+\/migration\.sql$/;
const LIFTS_TIMEOUT = /^\s*set\s+statement_timeout\s*=\s*0\s*;/im;
const ACTOR_POLICY = /create\s+policy\s+"?rakazo_actor_isolation"?\s+on\s+(?:public\.)?"?(\w+)"?/gi;

export function actorPolicyTables(sql) {
  return [...new Set([...sql.matchAll(ACTOR_POLICY)].map((match) => match[1].toLowerCase()))];
}

export function grantsActor(sql, table) {
  const grant = new RegExp(
    `grant\\s+[^;]*\\bon\\s+(?:table\\s+)?[^;]*\\b"?${table}"?\\b[^;]*\\bto\\s+rakazo_actor\\b`,
    "i",
  );
  return grant.test(sql);
}
const TEST_CODE = /\.test\.[cm]?[jt]sx?$|\/e2e\/|^packages\/testkit\//;
/**
 * Who counts toward a find-N request is decided in one place (gap board K13, prod walk 12-13: two
 * formulas and two ownership marks disagreed). Elsewhere code reads that count, never decides it.
 */
const COUNT_HOMES = [
  "packages/domain/search/recruiting-request-count.ts",
  "packages/domain/search/recruiting-request-progress.ts",
  "packages/domain/search/recruiting-request-ownership.ts",
  "packages/domain/roles/recruiting-role-people.ts",
];
const COUNT_DECISION = /\bafterRound\b|\bcreditedRequestId\b|\bstate\s*===?\s*["']verified["']|\bcounted\s*(?:\+\+|\+=)/;
/**
 * A read of a tool result's or request's JSON fields in SQL (`result->>'…'`, `args->'…'`): state
 * derived per read. Data-access standard D4: state a page shows is stored when it changes.
 */
const EFFECT_JSON_READ = /\b(?:result|args|request)"?\s*->>?\s*'/;
const REGEX_LITERAL =
  /(?<![\w)\]])\/(?![/*\s])((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+)\/[dgimsuvy]*/g;
const REGEXP_CALL = /new RegExp\(\s*(["'`])((?:\\.|(?!\1).)*)\1/g;
/** Chinese, Japanese or Korean characters, or two or more whole words offered as alternatives. */
const WORDS = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[a-z]{4,}[^|()]*\|[^|()]*[a-z]{4,}/i;
/** The word-matching patterns a line of code adds: the patterns' own text. */
export function wordPatterns(line) {
  if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return [];
  const bodies = [
    ...[...line.matchAll(REGEX_LITERAL)].map((match) => match[1]),
    ...[...line.matchAll(REGEXP_CALL)].map((match) => match[2]),
  ];
  // Escapes (\\b, \\s, \\p{L}) are not words.
  return bodies.filter((body) => WORDS.test(body.replace(/\\(?:[pP]\{[^}]*\}|.)/g, " ")));
}
/**
 * The agent runtime: code that drives the agent SDK (AGENTS.md, Development standard 10). A change
 * here uses the SDK's documented mechanism and links its page; business tools (./tools) do not.
 */
const RUNTIME_DIR = "packages/agent/src/runtime/";
const isRuntime = (path) =>
  (path.startsWith(RUNTIME_DIR) || path.startsWith("packages/agent/src/hooks/")) &&
  !TEST_CODE.test(path) &&
  /\.[cm]?[jt]sx?$/.test(path);
/** The fixed list of operations product code may ask of the agent SDK. */
export const RUNTIME_CONTRACT = `${RUNTIME_DIR}contract.ts`;
/** The only code that imports an agent SDK: its implementation behind the contract. */
const SDK_IMPLEMENTATION = [
  `${RUNTIME_DIR}claude/`,
  `${RUNTIME_DIR}openai/`,
  `${RUNTIME_DIR}claude-`,
  // The 11-30 bake-off prototype.
  "apps/sdk-proto/",
];
const SDK_IMPORT =
  /(?:from|import)\s*\(?\s*["'](?:@anthropic-ai\/claude-agent-sdk|@openai\/agents(?:-[a-z]+)?)(?:\/[^"']*)?["']/;
const SDK_DOC_LINE =
  /^\s*(\*\*)?sdk-doc(\*\*)?\s*:.*https:\/\/(?:code\.claude\.com\/docs\/en\/agent-sdk\/|openai\.github\.io\/openai-agents-js\/)\S+/im;
const CONTRACT_APPROVAL = /^\s*Runtime-Contract-Approved:\s*\S+/im;
/**
 * Where how-to-act text belongs: instructions, skills, the system prompt and tool descriptions.
 * Everything else the model reads from code (wakes, tool results, run facts, per-turn notes)
 * states facts only (Development standard 7): 12-13, a check-in wake's "report… ask only for a
 * decision" overrode the reply skill's "the card is the decision" and the role asked instead.
 */
const INSTRUCTION_HOMES =
  /(?:recruiting-defaults|system-prompt|builtin-skills|builtin-tools|platform-tool-text|task-catalog)\.ts$/;
/** A sentence in a string that tells the agent what to say, ask or do next in the conversation. */
const STEERING =
  /["'`][^"'`]*\b(?:(?:Tell|Ask|Answer|Report|Reply to|Respond to) (?:the recruiter|the user|only|once|questions)|Do not (?:dispatch|repeat|replay|ask|report|tell|reply)|Before ending|Complete (?:this|the) (?:handoff|turn|request)|Your (?:final )?(?:response|reply|answer) (?:must|should))\b/;
export function steeringText(line) {
  if (/^\s*(?:\/\/|\*|\/\*)/.test(line) || /\bdescri(?:ption|be)\b/.test(line)) return undefined;
  return line.match(STEERING)?.[0];
}
/**
 * A gate on a recruiter request: a hook that denies or blocks, a tool refusal (AGENTS.md,
 * Development standard 12; user 12-19 "不允许任何拦截"). Only the allowed kinds may add one, and the
 * line names its kind: the one send confirmation, the account's monthly spend cap, the shared
 * stage's delivery restriction, or security (isolation, secrets, unsafe addresses).
 */
const GATE =
  /\b(?:permissionDecision|behavior)\s*:\s*["']deny["']|\bdecision\s*:\s*["']block["']|["'`](?:Not run|Nothing was (?:sent|saved|booked|changed)|Not (?:done|sent|saved))\b/;
const ALLOWED_GATE = /\/\/\s*allowed-gate:\s*(?:send-confirmation|spend-cap|stage-delivery|security)\b/;
export function newGate(line) {
  if (/^\s*(?:\/\/|\*|\/\*)/.test(line) || ALLOWED_GATE.test(line)) return undefined;
  return line.match(GATE)?.[0];
}
/** Where reusable test and ops entry points live; a new one must be wired in, not left orphaned. */
export const ENTRY_POINT_DIRS = ["infra/acceptance/", "scripts/"];

const TESTING_HEADING =
  /^#{1,6}\s*(testing|how (it was |this was )?tested|verification|tested)\b/im;
const EVAL_LINE = /^\s*(\*\*)?eval(\*\*)?\s*:\s*\S.*$/gim;
/** A run's result (6/10, 9/12) and a link to its report: an Eval line names a run, not a plan. */
const RUN_RESULT = /\b\d+\s*\/\s*\d+\b/;
const RUN_LINK = /https?:\/\/\S+|\]\([^)\s]+\)/;
const carriesRun = (body) =>
  [...body.matchAll(EVAL_LINE)].some(([line]) => RUN_RESULT.test(line) && RUN_LINK.test(line));

export function exceptions(body) {
  const rules = new Set();
  for (const match of body.matchAll(/^\s*Standard-Exception:\s*([a-z-]+)\s*\S/gim)) {
    rules.add(match[1].toLowerCase());
  }
  return rules;
}

/**
 * @param {object} pr
 * @param {{path: string, oldPath?: string, status: string, added: number, deleted: number, baseLines: number, addedLines?: string[], text?: string}[]} pr.files
 * @param {string | undefined} pr.body PR description; undefined when checking a local branch.
 * @param {(path: string) => boolean} pr.isReferenced whether another tracked file names this file.
 * @returns {{rule: string, message: string}[]}
 */
export function evaluate({ files, body, isReferenced }) {
  const failures = [];
  const skip = exceptions(body ?? "");
  const fail = (rule, message) => {
    if (!skip.has(rule)) failures.push({ rule, message });
  };

  if (body !== undefined && !TESTING_HEADING.test(body)) {
    fail(
      "testing",
      "The description has no Testing section. Say what you ran and what it showed, and say " +
        '"not run" for anything you did not run (verification-before-completion).',
    );
  }

  // A script that does not parse fails every run that loads it; unit CI does not load them all.
  for (const file of files) {
    if (!file.syntaxError) continue;
    fail("syntax", `${file.path} does not parse: ${file.syntaxError}`);
  }

  for (const file of files) {
    if (
      file.status === "A" &&
      !file.renamed &&
      /\.(?:[cm]?[jt]sx?)$/.test(file.path) &&
      file.added > NEW_FILE_LINES
    ) {
      fail(
        "new-file-size",
        `${file.path} is a new file of ${file.added} lines. New files stay within ${NEW_FILE_LINES} lines; split it by operation.`,
      );
    }
    if (file.status !== "M") continue;
    if (file.baseLines > LARGE_FILE_LINES && file.added - file.deleted > LARGE_FILE_MAX_GROWTH) {
      fail(
        "large-file",
        `${file.path} already has ${file.baseLines} lines and this adds ${file.added - file.deleted} ` +
          "more. Put the new code in a focused module and call it from here.",
      );
    }
    if (file.baseLines >= REWRITE_MIN_LINES && file.deleted >= file.baseLines * REWRITE_SHARE) {
      fail(
        "rewrite",
        `${file.path} has ${file.deleted} of its ${file.baseLines} lines replaced. Other threads ` +
          "edit this file too: keep the diff to the lines you mean to change (format only what you touched).",
      );
    }
  }

  // The database's statement_timeout (2 min) cancels a long statement mid-migration and leaves a
  // failed ledger row; the pooler drops a URL's options, so only a SET in the file lifts it.
  for (const file of files) {
    if (file.status !== "A" || !MIGRATION_FILE.test(file.path)) continue;
    // A CONCURRENTLY or VACUUM statement must be the file's only statement (Postgres runs a multi-statement
    // file in one implicit transaction, which both refuse).
    if (/\b(concurrently|vacuum)\b/i.test(file.text ?? "")) continue;
    if (!LIFTS_TIMEOUT.test(file.text ?? "")) {
      fail(
        "migration-timeout",
        `${file.path} has no "SET statement_timeout = 0;". Start every migration with it, so a ` +
          "long statement is never cancelled halfway through a release.",
      );
    }
  }

  // Production's actor role holds only what migrations grant it (staging and tests grant it every
  // table), so a policy the actor reads or writes through needs its grant in the same migration.
  for (const file of files) {
    if (file.status !== "A" || !MIGRATION_FILE.test(file.path)) continue;
    for (const table of actorPolicyTables(file.text ?? "")) {
      if (!grantsActor(file.text ?? "", table)) {
        fail(
          "actor-grant",
          `${file.path} gives ${table} the actor isolation policy but no "GRANT ... ON ${table} TO ` +
            'rakazo_actor". Production\'s actor role has only migration grants; without it every ' +
            "read or write through the policy is refused there (and passes on staging).",
        );
      }
    }
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path)) continue;
    const patterns = (file.addedLines ?? []).flatMap(wordPatterns);
    if (patterns.length > 0) {
      fail(
        "human-text-regex",
        `${file.path} adds a pattern that looks for words in text (/${patterns[0].slice(0, 60)}/). ` +
          "Code never reads a person's or the agent's words to decide anything (AGENTS.md P9): give " +
          "the model the text and let it pass a structured field, and check that field. If this " +
          "pattern reads a structured value (a mime type, a URL, a tool name), say so in the exception.",
      );
    }
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path)) continue;
    const line = (file.addedLines ?? []).find((added) => EFFECT_JSON_READ.test(added));
    if (line) {
      fail(
        "read-model",
        `${file.path} reads a tool result's JSON fields in SQL (${line.trim().slice(0, 80)}). State ` +
          "a page or tool shows is stored when it changes (a read model or a column written with " +
          "the result), not derived from JSON on every read (data-access standard D4). If this is " +
          "a one-time backfill or a write path, say so in the exception.",
      );
    }
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path) || COUNT_HOMES.includes(file.path)) continue;
    const line = (file.addedLines ?? []).find((added) => COUNT_DECISION.test(added));
    if (line) {
      fail(
        "count-source",
        `${file.path} decides who counts toward a request (${line.trim().slice(0, 80)}). The one ` +
          "count is requestPeople in packages/domain/search/recruiting-request-count.ts; read it (or a " +
          "number derived from it) instead. If this writes the request's scope, say so in the exception.",
      );
    }
  }

  for (const file of files) {
    if (!DB_CLIENT_CODE.test(file.path) || TEST_CODE.test(file.path)) continue;
    const line = (file.addedLines ?? []).find((added) => SESSION_SET.test(added));
    if (line) {
      fail(
        "pooled-session-set",
        `${file.path} sets a session-level database setting (${line.trim().slice(0, 80)}). Through ` +
          "the transaction pooler it stays on a shared connection and changes other requests. Use " +
          "SET LOCAL, set_config(..., true) or BEGIN READ ONLY inside a transaction.",
      );
    }
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path) || INSTRUCTION_HOMES.test(file.path)) continue;
    const found = (file.addedLines ?? []).map(steeringText).find(Boolean);
    if (found) {
      fail(
        "steering-notice",
        `${file.path} adds text the model reads that tells it what to do (${found.slice(0, 80)}). ` +
          "Code-written wakes, tool results and run facts state facts only; how to act lives in the " +
          "instructions, skills or tool description, where it cannot override them. If this is the " +
          "system prompt or a Stop-hook reason, say so in the exception.",
      );
    }
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path)) continue;
    const found = (file.addedLines ?? []).map(newGate).find(Boolean);
    if (found) {
      fail(
        "no-new-gate",
        `${file.path} adds a gate on a recruiter request (${found.slice(0, 60)}). The recruiter's word ` +
          "is final: a check gives the agent its result as a fact and the work goes ahead (AGENTS.md, " +
          "Development standard 12). Only the send confirmation, the monthly spend cap, the stage " +
          "delivery restriction and security may refuse; mark such a line \"// allowed-gate: <kind>\". " +
          "Anything else needs the maintainer's approval first, linked in a Standard-Exception line.",
      );
    }
  }

  const agentText = files.filter((file) => isAgentBehaviour(file.path));
  if (agentText.length > 0 && body !== undefined && !carriesRun(body)) {
    fail(
      "eval",
      `This changes how Kruit behaves (${agentText.map((file) => file.path).join(", ")}). Add an ` +
        '"Eval:" line naming the simulated journey or eval case that failed before and passes after, ' +
        "with both results and a link to the run's report; `pnpm sim:branch` plays this branch " +
        "before it merges. Fix the mechanism first; instruction text is the last resort.",
    );
  }

  for (const file of files) {
    if (!PRODUCT_CODE.test(file.path) || TEST_CODE.test(file.path)) continue;
    if (SDK_IMPLEMENTATION.some((prefix) => file.path.startsWith(prefix))) continue;
    const line = (file.addedLines ?? []).find((added) => SDK_IMPORT.test(added));
    if (line) {
      fail(
        "sdk-boundary",
        `${file.path} imports an agent SDK (${line.trim().slice(0, 80)}). Product code reaches the ` +
          `SDK only through ${RUNTIME_CONTRACT}; the SDK's own implementation lives under ` +
          `${RUNTIME_DIR}runtime/<sdk>/ (AGENTS.md, Development standard 10).`,
      );
    }
  }

  const runtime = files.filter((file) => file.status !== "D" && isRuntime(file.path));
  if (runtime.length > 0 && body !== undefined && !SDK_DOC_LINE.test(body)) {
    fail(
      "sdk-doc",
      `This changes the agent runtime (${runtime.map((file) => file.path).join(", ")}). Read the ` +
        "agent SDK's documentation first and use the mechanism it documents, then add an " +
        '"SDK-Doc: <url>" line linking the page (https://code.claude.com/docs/en/agent-sdk/...). ' +
        "If the SDK documents nothing for this need, ask the maintainer before building it.",
    );
  }

  const contract = files.find((file) => file.path === RUNTIME_CONTRACT || file.oldPath === RUNTIME_CONTRACT);
  if (contract && body !== undefined && !CONTRACT_APPROVAL.test(body)) {
    fail(
      "runtime-contract",
      `This changes the fixed list of agent runtime operations (${RUNTIME_CONTRACT}). Adding, ` +
        "changing or removing an operation needs the maintainer's approval first: add a " +
        '"Runtime-Contract-Approved: <link to their message>" line.',
    );
  }

  for (const file of files) {
    if (file.status !== "A") continue;
    const dir = ENTRY_POINT_DIRS.find((entry) => file.path.startsWith(entry));
    // Only entry points directly in these folders; a subfolder is a tool's own module.
    if (!dir || file.path.slice(dir.length).includes("/")) continue;
    if (/\.test\.[cm]?[jt]s$/.test(file.path) || file.path.endsWith(".md")) continue;
    if (!isReferenced(file.path)) {
      fail(
        "orphan-script",
        `${file.path} is new and nothing calls it. Extend an existing entry point instead, or wire ` +
          "this one in (package.json, a workflow, or the index in infra/acceptance/README.md).",
      );
    }
  }

  return failures;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** `prefix/{old => new}/suffix` or `old => new` from git's rename numstat. */
function renamePaths(spec) {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(spec);
  if (braced) {
    return { oldPath: `${braced[1]}${braced[2]}${braced[4]}`, path: `${braced[1]}${braced[3]}${braced[4]}` };
  }
  const plain = /^(.*) => (.*)$/.exec(spec);
  if (plain) return { oldPath: plain[1], path: plain[2] };
  return { oldPath: spec, path: spec };
}

function changedFiles(base, head) {
  const statuses = new Map();
  for (const line of git("diff", "-M", "--name-status", `${base}...${head}`).split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 2 || !parts[0]) continue;
    if (parts[0].startsWith("R") || parts[0].startsWith("C")) {
      statuses.set(parts[2], { status: "M", renamed: true, oldPath: parts[1] });
    } else {
      statuses.set(parts[1], { status: parts[0][0], renamed: false, oldPath: parts[1] });
    }
  }
  const mergeBase = git("merge-base", base, head).trim();
  const files = [];
  for (const line of git("diff", "-M", "--numstat", `${base}...${head}`).split("\n")) {
    const [added, deleted, spec] = line.split("\t");
    if (!spec || added === "-") continue;
    const { oldPath, path } = renamePaths(spec);
    const meta = statuses.get(path) ?? { status: "M", renamed: false, oldPath };
    const status = meta.status;
    let baseLines = 0;
    if (status === "M") {
      baseLines = git("show", `${mergeBase}:${meta.oldPath}`).split("\n").length - 1;
    }
    const addedLines =
      status === "D" || !DB_CLIENT_CODE.test(path)
        ? []
        : git(
            "diff",
            "-M",
            "-U0",
            `${base}...${head}`,
            "--",
            meta.oldPath,
            path,
          )
            .split("\n")
            .filter((row) => row.startsWith("+") && !row.startsWith("+++"))
            .map((row) => row.slice(1));
    files.push({
      path,
      oldPath: meta.oldPath,
      status,
      renamed: meta.renamed,
      added: Number(added),
      deleted: Number(deleted),
      baseLines,
      addedLines,
      syntaxError: status === "D" ? undefined : syntaxError(head, path),
      text: status === "A" && MIGRATION_FILE.test(path) ? git("show", `${head}:${path}`) : undefined,
    });
  }
  return files;
}

/** Node's parse error for a plain JavaScript file as it stands at `head`, or undefined. */
function syntaxError(head, path) {
  if (!/\.[cm]?js$/.test(path)) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "standard-"));
  try {
    const copy = join(dir, basename(path));
    writeFileSync(copy, git("show", `${head}:${path}`));
    const result = spawnSync(process.execPath, ["--check", copy], { encoding: "utf8" });
    if (result.status === 0) return undefined;
    return (result.stderr.match(/^SyntaxError: .*$/m) ?? [result.stderr.trim()])[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function referencedAt(head) {
  return (path) => {
    const name = basename(path);
    let hits = "";
    try {
      hits = git("grep", "-l", "-F", name, head, "--");
    } catch {
      return false;
    }
    const self = new Set([path, path.replace(/\.([cm]?[jt]s)$/, ".test.$1")]);
    return hits
      .split("\n")
      .map((hit) => hit.replace(`${head}:`, ""))
      .some((hit) => hit && !self.has(hit));
  };
}

function main(argv) {
  const arg = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const base = arg("--base") ?? "origin/main";
  const head = arg("--head") ?? "HEAD";
  const bodyFile = arg("--body-file");
  const body = bodyFile ? readFileSync(bodyFile, "utf8") : undefined;
  const failures = evaluate({
    files: changedFiles(base, head),
    body,
    isReferenced: referencedAt(head),
  });
  const skipLayers = argv.includes("--skip-layers");
  const layers = skipLayers
    ? { status: 0 }
    : spawnSync("pnpm", ["check:layers"], { stdio: "inherit" });
  if ((layers.status ?? 1) !== 0) failures.push({ rule: "layers", message: "pnpm check:layers failed" });
  if (failures.length === 0) {
    console.log("Development standard: pass");
    return 0;
  }
  for (const { rule, message } of failures) console.log(`✗ ${rule}: ${message}`);
  console.log(
    "\nSee AGENTS.md, Development standard. To skip a rule on purpose, add to the PR description:\n" +
      "  Standard-Exception: <rule> — <why>",
  );
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));

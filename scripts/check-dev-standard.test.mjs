import { describe, expect, it } from "vitest";
import { evaluate } from "./check-dev-standard.mjs";

const TESTED = "## Why\nx\n## Testing\nUnit tests pass.";
const nobodyCalls = () => false;
const rules = (input) =>
  evaluate({ isReferenced: nobodyCalls, body: TESTED, files: [], ...input }).map((f) => f.rule);
const modified = (path, baseLines, added, deleted) => ({
  path,
  status: "M",
  baseLines,
  added,
  deleted,
});
const added = (path) => ({ path, status: "A", baseLines: 0, added: 40, deleted: 0 });

describe("development standard", () => {
  it("keeps a new source file within 800 lines", () => {
    expect(rules({ files: [{ ...added("packages/domain/src/roles/open.ts"), added: 801 }] })).toEqual([
      "new-file-size",
    ]);
    expect(rules({ files: [added("packages/domain/src/roles/open.ts")] })).toEqual([]);
  });

  it("passes a small, tested change", () => {
    expect(rules({ files: [modified("packages/core/src/ask.ts", 400, 12, 3)] })).toEqual([]);
  });

  it("asks for a Testing section, accepting the headings PRs already use", () => {
    expect(rules({ body: "## Why\nx\n## What changed\ny" })).toEqual(["testing"]);
    expect(rules({ body: "## How tested\nLint clean." })).toEqual([]);
    expect(rules({ body: "### Verification\nScreenshot." })).toEqual([]);
    // A local branch check has no description to read.
    expect(rules({ body: undefined })).toEqual([]);
  });

  it("asks every new migration to lift the statement timeout", () => {
    const file = "packages/db/prisma/migrations/20261201000000_x/migration.sql";
    expect(rules({ files: [{ ...added(file), text: "UPDATE t SET a = 1;" }] })).toEqual([
      "migration-timeout",
    ]);
    expect(
      rules({ files: [{ ...added(file), text: "SET statement_timeout = 0;\nUPDATE t SET a = 1;" }] }),
    ).toEqual([]);
    const index = "CREATE INDEX CONCURRENTLY i ON t (a);";
    expect(rules({ files: [{ ...added(file), text: index }] })).toEqual([]);
  });

  it("asks a migration that adds the actor policy to grant the actor the table", () => {
    const file = "packages/db/prisma/migrations/20261201000000_x/migration.sql";
    const policy =
      "SET statement_timeout = 0;\nCREATE POLICY rakazo_actor_isolation ON message_feedback FOR ALL USING (true);";
    expect(rules({ files: [{ ...added(file), text: policy }] })).toEqual(["actor-grant"]);
    const granted = `${policy}\nGRANT SELECT, INSERT, UPDATE, DELETE ON message_feedback TO rakazo_actor;`;
    expect(rules({ files: [{ ...added(file), text: granted }] })).toEqual([]);
  });

  it("fails a script that does not parse", () => {
    expect(
      rules({
        files: [{ ...modified("infra/acceptance/x.mjs", 10, 1, 1), syntaxError: "SyntaxError: x" }],
      }),
    ).toEqual(["syntax"]);
  });

  it("stops a very large file from growing", () => {
    const file = modified("apps/api/src/app.ts", 20314, 220, 10);
    expect(rules({ files: [file] })).toEqual(["large-file"]);
    expect(rules({ files: [modified("apps/api/src/app.ts", 20314, 85, 20)] })).toEqual([]);
  });

  it("flags a whole-file rewrite or reformat of a shared file", () => {
    expect(rules({ files: [modified("apps/web/src/lib/thread.ts", 900, 905, 880)] })).toEqual([
      "rewrite",
    ]);
    expect(rules({ files: [modified("apps/web/src/lib/small.ts", 60, 60, 60)] })).toEqual([]);
  });

  it("asks an agent-instruction change for the eval that proves it", () => {
    const files = [modified("packages/core/src/recruiting-defaults.ts", 552, 6, 1)];
    expect(rules({ files })).toEqual(["eval"]);
    const body = `${TESTED}\nEval: one-off-email journey, 6/10 before, 9/10 and 9/10 after ([report](https://example.test/runs/1/summary.md)).`;
    expect(rules({ files, body })).toEqual([]);
    // An Eval line carries the run: its result and a link to the run's report.
    expect(
      rules({ files, body: `${TESTED}\nEval: one-off-email journey, 6/10 before, 9/10 after.` }),
    ).toEqual(["eval"]);
    expect(
      rules({ files, body: `${TESTED}\nEval: one-off-email, see https://example.test/runs/1.` }),
    ).toEqual(["eval"]);
    expect(
      rules({
        files,
        body: `${TESTED}\nEval: one-off-email, not run.\nStandard-Exception: eval — runs in the final gate`,
      }),
    ).toEqual([]);
    expect(
      rules({ files: [modified("packages/core/src/recruiting-playbook.ts", 900, 4, 4)] }),
    ).toEqual(["eval"]);
  });

  it("asks a change to the code that decides Kruit's turns for the branch plays that prove it", () => {
    const files = [modified("packages/adapters/src/turn-end-guard.ts", 400, 10, 3)];
    expect(rules({ files })).toEqual(["eval"]);
    const body = `${TESTED}\nEval: pnpm sim:branch, 9/12 on stage before, 10/12 after, https://example.test/plays/2/summary.md`;
    expect(rules({ files, body })).toEqual([]);
    expect(
      rules({ files: [modified("packages/adapters/src/turn-end-guard.test.ts", 400, 10, 3)] }),
    ).toEqual([]);
  });

  it("refuses a new script that nothing calls", () => {
    expect(rules({ files: [added("infra/acceptance/one-off-check.mjs")] })).toEqual([
      "orphan-script",
    ]);
    expect(
      rules({
        files: [added("infra/acceptance/one-off-check.mjs")],
        isReferenced: () => true,
      }),
    ).toEqual([]);
    // Tests, docs and a tool's own modules in a subfolder are not entry points.
    expect(
      rules({
        files: [
          added("infra/acceptance/one-off-check.test.mjs"),
          added("infra/acceptance/playtest/judge-v2.mjs"),
          added("scripts/README.md"),
        ],
      }),
    ).toEqual([]);
  });

  it("refuses a new per-read derivation from tool result JSON", () => {
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 3, 0), addedLines });
    expect(
      rules({
        files: [withLines("packages/db/src/roles.ts", "WHERE e.result->>'campaignId' = ${id}")],
      }),
    ).toEqual(["read-model"]);
    expect(
      rules({ files: [withLines("packages/adapters/src/x.ts", `AND (e."args" -> 'target')`)] }),
    ).toEqual(["read-model"]);
    // A stored column, a test, a migration backfill and an exception pass.
    expect(
      rules({ files: [withLines("packages/db/src/roles.ts", 'WHERE g."campaignId" = ${id}')] }),
    ).toEqual([]);
    expect(
      rules({ files: [withLines("packages/db/src/roles.test.ts", "e.result->>'x'")] }),
    ).toEqual([]);
    expect(
      rules({
        files: [withLines("packages/db/src/roles.ts", "e.result->>'x'")],
        body: "## Testing\nran\nStandard-Exception: read-model — one-time backfill",
      }),
    ).toEqual([]);
  });

  it("refuses a count decision outside the one request count", () => {
    // Prod walk 12-13: two formulas and two ownership marks decided who counts, and chat, Results
    // and the stop condition disagreed (gap board K13).
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 1, 0), addedLines });
    const at = (path, line) => rules({ files: [withLines(path, line)] });
    expect(at("packages/adapters/src/x.ts", 'const found = people.filter((p) => p.state === "verified").length;')).toEqual([
      "count-source",
    ]);
    expect(at("packages/db/src/x.ts", 'WHERE s.first_round > q."afterRound"')).toEqual(["count-source"]);
    expect(at("apps/api/src/x.ts", "if (row.creditedRequestId === id) total++;")).toEqual(["count-source"]);
    // The count module, a test and an exception pass.
    expect(at("packages/domain/search/recruiting-request-count.ts", 'facts.candidates.get(key)?.state === "verified"')).toEqual([]);
    expect(at("packages/db/src/x.test.ts", 'p.state === "verified"')).toEqual([]);
    expect(
      rules({
        files: [withLines("packages/db/src/x.ts", 'q."afterRound"')],
        body: "## Testing\nran\nStandard-Exception: count-source — writes the request scope",
      }),
    ).toEqual([]);
  });

  it("refuses code-written model text that steers the agent", () => {
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 1, 0), addedLines });
    const at = (path, line) => rules({ files: [withLines(path, line)] });
    expect(at("packages/adapters/src/x.ts", '"Report only what changed for the senders listed."')).toEqual([
      "steering-notice",
    ]);
    expect(at("packages/db/src/x.ts", "`Answer the recruiter using this result. Do not dispatch it again.`")).toEqual([
      "steering-notice",
    ]);
    expect(at("packages/adapters/src/x.ts", 'additionalContext: "Delivery is confirmed. Complete this handoff with one sentence."')).toEqual([
      "steering-notice",
    ]);
    // Facts, instruction homes, tool descriptions, comments and tests pass.
    expect(at("packages/adapters/src/x.ts", '"This arrival covers only its listed senders."')).toEqual([]);
    expect(at("packages/core/src/recruiting-defaults.ts", '"Answer the recruiter in plain words."')).not.toContain(
      "steering-notice",
    );
    expect(at("packages/adapters/src/x.ts", 'description: "Ask the user for a required decision."')).toEqual([]);
    expect(at("packages/adapters/src/x.ts", "// Tell the recruiter nothing here.")).toEqual([]);
    expect(at("packages/adapters/src/x.test.ts", '"Report only what changed."')).toEqual([]);
  });

  it("refuses a new gate on a recruiter request outside the allowed list", () => {
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 1, 0), addedLines });
    const at = (path, line) => rules({ files: [withLines(path, line)] });
    expect(at("packages/adapters/src/x.ts", 'permissionDecision: "deny",')).toEqual(["no-new-gate"]);
    expect(at("packages/adapters/src/x.ts", 'return { decision: "block" as const, reason };')).toEqual(["no-new-gate"]);
    expect(at("packages/adapters/src/x.ts", 'behavior: "deny",')).toEqual(["no-new-gate"]);
    expect(at("packages/db/src/x.ts", 'throw new Error("Nothing was sent: the emails use a blank.");')).toEqual([
      "no-new-gate",
    ]);
    expect(at("packages/adapters/src/x.ts", 'return `Not run: this run reached its limit.`;')).toEqual(["no-new-gate"]);
    // An allowed gate names its kind; facts, comments and tests pass.
    expect(at("packages/adapters/src/x.ts", 'permissionDecision: "deny", // allowed-gate: security')).toEqual([]);
    expect(at("packages/adapters/src/x.ts", '"Not run: the monthly spend cap is reached." // allowed-gate: spend-cap')).toEqual([]);
    expect(at("packages/adapters/src/x.ts", '"Not run: x" // allowed-gate: because I said so')).toEqual(["no-new-gate"]);
    expect(at("packages/adapters/src/x.ts", '"Sent to 3 people; 2 were already emailed."')).toEqual([]);
    expect(at("packages/adapters/src/x.ts", "// Nothing was sent before this line."))
      .toEqual([]);
    expect(at("packages/adapters/src/x.test.ts", 'permissionDecision: "deny",')).toEqual([]);
  });

  it("refuses a session-level SET that would stick to a pooled connection", () => {
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 1, 0), addedLines });
    const at = (path, line) => rules({ files: [withLines(path, line)] });
    expect(at("packages/db/src/x.ts", "await tx.$executeRaw`SET default_transaction_read_only = on`;")).toEqual([
      "pooled-session-set",
    ]);
    expect(at("infra/probe.mjs", 'await c.query("SET statement_timeout TO 0");')).toEqual([
      "pooled-session-set",
    ]);
    expect(at("scripts/x.py", "cur.execute(\"SELECT set_config('rakazo.user', $1, false)\")")).toEqual([
      "pooled-session-set",
    ]);
    // Transaction-scoped settings, an UPDATE's SET, shell options and tests pass.
    expect(at("packages/db/src/x.ts", "SET LOCAL statement_timeout = '280s'")).toEqual([]);
    expect(at("packages/db/src/x.ts", "await tx.$executeRaw`SET TRANSACTION READ ONLY`;")).toEqual([]);
    expect(at("packages/db/src/x.ts", "SELECT set_config('rakazo.user', ${id}, true)")).toEqual([]);
    expect(at("packages/db/src/x.ts", 'UPDATE runs SET "status" = ${status}')).toEqual([]);
    expect(at("infra/run.sh", "set -eu")).toEqual([]);
    expect(at("packages/db/src/x.test.ts", "SET statement_timeout = 0")).toEqual([]);
  });

  it("refuses new product code that looks for words in text", () => {
    const withLines = (path, ...addedLines) => ({ ...modified(path, 400, 3, 0), addedLines });
    const file = (line) => withLines("packages/adapters/src/role-start.ts", line);
    expect(rules({ files: [file("const FIND = /\\b(?:find|search|source)\\b|找人/i;")] })).toEqual([
      "human-text-regex",
    ]);
    expect(rules({ files: [file("if (/发吧|发送/.test(text)) send();")] })).toEqual([
      "human-text-regex",
    ]);
    expect(rules({ files: [file('const SEND = new RegExp("send it|go ahead", "i");')] })).toEqual([
      "human-text-regex",
    ]);
    // Structure, not words: ids, whitespace, a single token, a comment, a test file.
    expect(rules({ files: [file("const ID = /^role-[0-9a-f]{24}$/;")] })).toEqual([]);
    expect(rules({ files: [file("text.replace(/\\s+/g, ' ').split(/[,;]/);")] })).toEqual([]);
    expect(rules({ files: [file("// was /find|search/ before")] })).toEqual([]);
    expect(
      rules({
        files: [withLines("packages/adapters/src/role-start.test.ts", "expect(/find|search/)")],
      }),
    ).toEqual([]);
    expect(rules({ files: [withLines("scripts/x.mjs", "const A = /find|search/;")] })).toEqual([]);
  });

  it("keeps agent SDK imports inside the SDK's implementation", () => {
    const importing = (path, line) => ({
      ...modified(path, 300, 1, 0),
      addedLines: [line],
    });
    const claude = 'import { query } from "@anthropic-ai/claude-agent-sdk";';
    const openai = 'import { run } from "@openai/agents";';
    expect(rules({ files: [importing("packages/adapters/src/executor-x.ts", claude)] })).toContain(
      "sdk-boundary",
    );
    expect(rules({ files: [importing("apps/api/src/agent.ts", openai)] })).toEqual(["sdk-boundary"]);
    expect(
      rules({ files: [importing("packages/agent/src/runtime/openai/run.ts", openai)] }),
    ).not.toContain("sdk-boundary");
    expect(
      rules({ files: [importing("packages/agent/src/runtime/claude-driver.ts", claude)] }),
    ).not.toContain("sdk-boundary");
  });

  it("asks a runtime change for the SDK page it follows, and a contract change for approval", () => {
    const driver = modified("packages/agent/src/runtime/session-driver.ts", 600, 5, 2);
    expect(rules({ files: [driver] })).toEqual(["sdk-doc"]);
    const docs = `${TESTED}\nSDK-Doc: https://code.claude.com/docs/en/agent-sdk/hooks`;
    expect(rules({ files: [driver], body: docs })).toEqual([]);
    // Business tools are not the runtime.
    const tool = modified("packages/agent/src/tools/recruiting/send.ts", 300, 5, 2);
    expect(rules({ files: [tool] })).toEqual([]);
    const contract = modified("packages/agent/src/runtime/contract.ts", 190, 6, 0);
    expect(rules({ files: [contract], body: docs })).toEqual(["runtime-contract"]);
    const approved = `${docs}\nRuntime-Contract-Approved: https://example.invalid/approval`;
    expect(rules({ files: [contract], body: approved })).toEqual([]);
    // Deleting or moving the operations away is a contract change too.
    const removed = {
      path: "packages/agent/src/runtime/contract.ts",
      status: "D",
      baseLines: 200,
      added: 0,
      deleted: 200,
    };
    expect(rules({ files: [removed], body: docs })).toEqual(["runtime-contract"]);
    const moved = {
      ...modified("packages/agent/src/runtime/ops.ts", 200, 0, 0),
      oldPath: "packages/agent/src/runtime/contract.ts",
    };
    expect(rules({ files: [moved], body: docs })).toEqual(["runtime-contract"]);
    expect(rules({ files: [removed, moved], body: approved })).toEqual([]);
  });

  it("lets a PR skip one named rule with a reason, and only that rule", () => {
    const files = [modified("apps/api/src/app.ts", 20314, 400, 0), added("scripts/backfill.mjs")];
    const body = `${TESTED}\nStandard-Exception: large-file — moving the round guidance out next.`;
    expect(rules({ files, body })).toEqual(["orphan-script"]);
    // A bare rule name without a reason does not count.
    expect(rules({ files, body: `${TESTED}\nStandard-Exception: large-file` })).toEqual([
      "large-file",
      "orphan-script",
    ]);
  });
});

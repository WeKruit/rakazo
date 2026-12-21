import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";

const root = path.join(import.meta.dirname, "..");

function lines(file) {
  return fs.readFileSync(file, "utf8").split("\n").length;
}

const required = [
  "AGENTS.md",
  "apps/api/AGENTS.md",
  "apps/web/AGENTS.md",
  "apps/worker/AGENTS.md",
  "apps/mobile/AGENTS.md",
  "apps/www/AGENTS.md",
  "packages/agent/AGENTS.md",
  "packages/agent/tools/AGENTS.md",
  "packages/domain/AGENTS.md",
  "packages/providers/AGENTS.md",
  "packages/db/AGENTS.md",
  "packages/contracts/AGENTS.md",
  "packages/core/AGENTS.md",
  "packages/auth/AGENTS.md",
  "packages/adapters/AGENTS.md",
  "packages/adapter-kit/AGENTS.md",
];

test("the root map stays within 150 lines and each package note within 60", () => {
  assert.ok(lines(path.join(root, "AGENTS.md")) <= 150, "root AGENTS.md");
  for (const rel of required.slice(1)) {
    const file = path.join(root, rel);
    assert.ok(fs.existsSync(file), rel);
    assert.ok(lines(file) <= 60, rel);
  }
});

test("P1 through P27 stay in the product principles file", () => {
  const text = fs.readFileSync(path.join(root, "docs/product/principles.md"), "utf8");
  for (let n = 1; n <= 27; n += 1) assert.match(text, new RegExp(`\\*\\*P${n}\\.`));
});

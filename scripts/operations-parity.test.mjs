import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { procedureNames, toolNames } from "./operations-inventory.mjs";

const doc = fs.readFileSync(path.join(import.meta.dirname, "../docs/operations.md"), "utf8");

function listed(label) {
  const match = doc.match(new RegExp(`\`\`\`${label}\\n([\\s\\S]*?)\\n\`\`\``));
  assert.ok(match, `operations.md has a ${label} list`);
  return match[1].split("\n").filter(Boolean);
}

test("every tool in the snapshot is listed once", () => {
  assert.deepEqual(listed("tools"), toolNames());
});

test("every API procedure is listed once", () => {
  assert.deepEqual(listed("procedures"), procedureNames());
});

test("the shared writes name the shortlist, the send card, and the confirmation", () => {
  for (const marker of [
    "setCandidateShortlistInTransaction",
    "recruiting_shortlist",
    "send_email",
    "dry_run",
    "adoptCardConfirmation",
  ]) {
    assert.ok(doc.includes(marker), marker);
  }
});

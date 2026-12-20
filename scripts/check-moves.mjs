#!/usr/bin/env node
// Proves a restructure PR only moves code: across every file the diff touches, the lines that are
// not imports are the same before and after. A file split in two, a file renamed or moved to
// another package, and an `export` added so the other half can import it all pass; a changed
// word in a tool description, prompt or condition fails and is listed.
//
//   node scripts/check-moves.mjs --base origin/main [--head HEAD]
//
// Normalised away before comparing: import statements, `export … from` re-exports, a leading
// `export ` keyword, relative and workspace module paths inside other string literals (vi.mock,
// dynamic import), trailing whitespace and blank lines. Everything else must match line for line,
// counted as a multiset, so moved blocks may land in any file and any order.
import { execFileSync } from "node:child_process";

const CODE = /\.(?:[cm]?[jt]sx?|json|md|sql|py|css)$/;

const IMPORT =
  /^[ \t]*import\b(?:[^"'`;]|\n)*?\bfrom[ \t]*["'][^"']+["'][ \t]*(?:with[ \t]*\{[^}]*\}[ \t]*)?;?[ \t]*$/gm;
const BARE_IMPORT = /^[ \t]*import[ \t]*["'][^"']+["'][ \t]*;?[ \t]*$/gm;
const REEXPORT =
  /^[ \t]*export[ \t]+(?:type[ \t]+)?(?:\*(?:[ \t]+as[ \t]+\w+)?|\{(?:[^}]|\n)*?\})[ \t]*from[ \t]*["'][^"']+["'][ \t]*;?[ \t]*$/gm;
const MODULE_PATH = /(["'`])(?:\.{1,2}\/|@rakazo\/)[^"'`\s]*\1/g;

/** The lines of a file that must survive a move, in order. */
export function movedLines(text) {
  return text
    .replace(IMPORT, "")
    .replace(BARE_IMPORT, "")
    .replace(REEXPORT, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^([ \t]*)export[ \t]+(?!default\b|\{|\*)/, "$1")
        .replace(MODULE_PATH, '"<module>"')
        .trimEnd(),
    )
    .filter((line) => line.trim() !== "");
}

/** Lines present on one side more often than on the other. */
export function unmatched(before, after) {
  const count = new Map();
  for (const line of before) count.set(line, (count.get(line) ?? 0) + 1);
  for (const line of after) count.set(line, (count.get(line) ?? 0) - 1);
  const removed = [];
  const added = [];
  for (const [line, n] of count) {
    for (let i = 0; i < n; i++) removed.push(line);
    for (let i = 0; i < -n; i++) added.push(line);
  }
  return { removed, added };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });
}

function show(rev, path) {
  try {
    return git("show", `${rev}:${path}`);
  } catch {
    return "";
  }
}

function main(argv) {
  const arg = (name, fallback) => {
    const index = argv.indexOf(name);
    return index === -1 ? fallback : argv[index + 1];
  };
  const base = git("merge-base", arg("--base", "origin/main"), arg("--head", "HEAD")).trim();
  const head = arg("--head", "HEAD");
  const before = [];
  const after = [];
  let files = 0;
  for (const row of git("diff", "--name-status", "-M", base, head).split("\n").filter(Boolean)) {
    const [status, from, to] = row.split("\t");
    const oldPath = from;
    const newPath = status.startsWith("R") || status.startsWith("C") ? to : from;
    if (!CODE.test(oldPath) && !CODE.test(newPath)) continue;
    files++;
    if (!status.startsWith("A")) before.push(...movedLines(show(base, oldPath)));
    if (!status.startsWith("D")) after.push(...movedLines(show(head, newPath)));
  }
  const { removed, added } = unmatched(before, after);
  if (removed.length === 0 && added.length === 0) {
    console.log(`Moves only: pass (${files} files, ${before.length} lines)`);
    return 0;
  }
  const list = (label, lines) => {
    if (!lines.length) return;
    console.log(`${label} (${lines.length}):`);
    for (const line of lines.slice(0, 40)) console.log(`  ${line.trim()}`);
    if (lines.length > 40) console.log(`  … ${lines.length - 40} more`);
  };
  console.log(`✗ moves-only: ${removed.length + added.length} lines differ beyond imports`);
  list("Only before", removed);
  list("Only after", added);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));

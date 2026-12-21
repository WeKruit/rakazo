// Knip baseline. A new unused file or export fails. An issue that leaves the
// baseline is fine. The baseline may only shrink.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const baselinePath = path.join(root, ".knip-baseline.json");

function fingerprint(report) {
  const rows = [];
  const files = Array.isArray(report) ? report : Object.values(report?.issues ?? report ?? {});
  const visit = (file, issue) => {
    if (!issue || typeof issue !== "object") return;
    for (const [kind, items] of Object.entries(issue)) {
      if (kind === "file") continue;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const name =
          typeof item === "string" ? item : (item?.name ?? item?.symbol ?? JSON.stringify(item));
        rows.push(`${file} ${kind} ${name}`);
      }
    }
  };
  if (Array.isArray(report?.files)) {
    for (const file of report.files) rows.push(`${file} file`);
  }
  if (Array.isArray(files)) {
    for (const issue of files) {
      const file = issue.file ?? issue.filePath ?? "";
      if (issue.file && !issue.exports && !issue.types) rows.push(`${issue.file} file`);
      visit(file, issue);
    }
  } else if (report && typeof report === "object") {
    for (const [file, issue] of Object.entries(report)) {
      if (file === "issues" || file === "files") continue;
      visit(file, issue);
    }
  }
  return [...new Set(rows)].sort();
}

const run = spawnSync(
  "pnpm",
  ["--package=knip@5.82.1", "dlx", "knip", "--reporter", "json", "--no-progress", "--no-exit-code"],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
if (run.status !== 0 && !run.stdout) {
  console.error(run.stderr || "knip did not run");
  process.exit(run.status || 1);
}
const marker = run.stdout.indexOf('{"files"');
if (marker < 0) {
  console.error((run.stdout || run.stderr || "knip returned no JSON").slice(0, 500));
  process.exit(1);
}
const report = JSON.parse(run.stdout.slice(marker));
const current = fingerprint(report);
if (process.argv.includes("--write-baseline")) {
  fs.writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`baseline ${current.length}`);
  process.exit(0);
}
const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
const known = new Set(baseline);
const added = current.filter((row) => !known.has(row));
if (added.length) {
  console.error(`unused files or exports not in the baseline (${added.length}):`);
  for (const row of added.slice(0, 40)) console.error(row);
  process.exit(1);
}
console.log(`unused baseline holds (${current.length} current, ${baseline.length} known)`);

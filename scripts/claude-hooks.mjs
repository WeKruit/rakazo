// Dev tooling for Claude Code. It formats a file after an edit and, when a turn
// stops, re-checks the layer rules. It does not run on the recruiter's path.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const mode = process.argv[2];
let payload = {};
try {
  const raw = fs.readFileSync(0, "utf8");
  payload = raw ? JSON.parse(raw) : {};
} catch {
  payload = {};
}

const root = process.cwd();

function repoFile(file) {
  if (!file || typeof file !== "string") return undefined;
  const abs = path.resolve(file);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || rel.includes("node_modules")) return undefined;
  return rel;
}

if (mode === "post-edit") {
  const rel = repoFile(payload.tool_input?.file_path ?? payload.tool_input?.path);
  if (!rel || !/\.(?:[cm]?[jt]sx?)$/.test(rel)) process.exit(0);
  // These files are owned by the conversation-behavior branch. Do not rewrite them from a hook.
  const handsOff = ["instantly-native-writes.ts", "claude-driver.ts", "claude-reply-choice.ts"];
  if (handsOff.some((name) => rel.endsWith(name))) process.exit(0);
  spawnSync("pnpm", ["exec", "biome", "check", "--write", rel], { cwd: root, stdio: "ignore" });
  process.exit(0);
}

if (mode === "stop") {
  const layers = spawnSync("pnpm", ["check:layers"], { cwd: root, stdio: "inherit" });
  if (layers.status) process.exit(2);
  process.exit(0);
}

process.exit(0);

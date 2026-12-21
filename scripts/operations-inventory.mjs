// The operations list and the check that every tool and RPC procedure is on it.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

export function toolNames() {
  const snapshot = JSON.parse(
    fs.readFileSync(path.join(root, "packages/agent/tools/tools.snapshot.json"), "utf8"),
  );
  return snapshot.map((tool) => tool.name).sort();
}

export function procedureNames() {
  const dir = path.join(root, "apps/api/src/routes");
  const names = new Set();
  const pattern = /\b((?:[A-Za-z_][A-Za-z0-9_]*\.){1,6}[A-Za-z_][A-Za-z0-9_]*)\.handler\b/g;
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const text = fs.readFileSync(full, "utf8");
        for (const match of text.matchAll(pattern)) {
          const parts = match[1].split(".");
          const head = parts[0];
          const procedure = ["authed", "ownerOnly", "os"].includes(head) ? parts.slice(1) : parts;
          if (procedure.length) names.add(procedure.join("."));
        }
      }
    }
  };
  walk(dir);
  return [...names].sort();
}

function fence(label, rows) {
  return [`\`\`\`${label}`, ...rows, "```"].join("\n");
}

export function renderOperations() {
  const tools = toolNames();
  const procedures = procedureNames();
  return `# Operations

One row is one business action. The route and the tool call the same function. This list is the check: a tool in \`packages/agent/tools/tools.snapshot.json\` or a procedure in \`apps/api/src/routes\` that is missing here fails \`node --test scripts/operations-parity.test.mjs\`.

## Shared writes

| Operation | Procedure | Tool | Write |
| --- | --- | --- | --- |
| Shortlist | \`recruiting.setCandidateShortlist\` | \`recruiting_shortlist\` | \`setCandidateShortlistInTransaction\` |
| First email | the send card | \`send_email\` | prepare previews with \`dry_run\`; confirm adds people, then sends. Cancel adds nobody. \`adoptCardConfirmation\` is the one confirmation. |
| Count | Results | the search tools | one saved count, read by chat, Results, and the stop condition |

A reply to a candidate is a separate confirmation. An old card does not authorize a draft whose request hash differs. Replaying a used confirmation does not send again.

## Tools

${fence("tools", tools)}

## Procedures

${fence("procedures", procedures)}
`;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename ?? process.argv[1]);
if (isMain) {
  const target = path.join(root, "docs/operations.md");
  fs.writeFileSync(target, renderOperations());
  console.log(`wrote ${target}`);
}

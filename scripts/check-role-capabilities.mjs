import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinAgentTools } from "../packages/agent/tools/registry.ts";
import {
  exposedRoleTools,
  ROLE_CAPABILITIES,
  roleCapabilityDoc,
} from "../packages/agent/tools/role-capabilities.ts";
import {
  ACCOUNT_AUTHORIZED_PROVIDERS,
  PRODUCT_LOOKUP_CREDENTIALS,
  PROVISIONING_LIFECYCLE,
} from "../packages/domain/roles/platform-providers.ts";
import { recruitingMcpServiceSlugs } from "../packages/domain/roles/recruiting-bootstrap.ts";

const root = new URL("..", import.meta.url);
const fail = (message) => {
  console.error(message);
  process.exitCode = 1;
};

const seen = new Map();
for (const capability of ROLE_CAPABILITIES) {
  for (const field of ["selfFill", "onPartial", "receipt", "card"]) {
    if (!capability[field] || capability[field].trim().length < 10)
      fail(`${capability.id} is missing ${field}`);
  }
  if (!capability.failures.length) fail(`${capability.id} has no failure recovery`);
  for (const failure of capability.failures) {
    if (!failure.nextStep || failure.nextStep.trim().length < 20)
      fail(`${capability.id}.${failure.code} has no actionable next step`);
  }
  for (const name of capability.exposed) {
    if (seen.has(name)) fail(`${name} is defined on both ${seen.get(name)} and ${capability.id}`);
    seen.set(name, capability.id);
  }
}

const registry = new Set(builtinAgentTools.map((tool) => tool.name));
if (registry.size !== builtinAgentTools.length) fail("builtin tool registry has a duplicate name");
for (const name of seen.keys()) {
  if (!name.includes("__") && name !== "read_send_receipts" && !registry.has(name))
    fail(`${name} is taught to the role but is not in the tool registry`);
}

const allowed = new Set(exposedRoleTools());
const skillRoot = new URL("packages/agent/skills/", root);
for (const entry of readdirSync(skillRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const text = readFileSync(new URL(`${entry.name}/SKILL.md`, skillRoot), "utf8");
  for (const name of text.match(/\b[a-z][a-z0-9]*__[a-z0-9_]+\b/g) ?? []) {
    if (!allowed.has(name)) fail(`${entry.name} names ${name}, which this role cannot invoke`);
  }
}

const leak =
  /(?:\b(?:EXA|INSTANTLY|FULLENRICH|CONTACTOUT|LEADMAGIC)_API_KEY\b|\b(?:sk-|exa-)[A-Za-z0-9]{12,}\b|configure\s+(?:your\s+)?(?:Exa|Instantly|FullEnrich|ContactOut|LeadMagic)|paste\s+(?:your\s+)?(?:API\s+)?key|\b(?:Exa|FullEnrich|ContactOut|LeadMagic|Instantly)\b|As Outreach,|specialist returns|Sourcer's request)/;
const scanned = [
  "packages/agent/skills",
  "packages/agent/prompts",
  "packages/core/src/recruiting-defaults.ts",
  "packages/core/src/recruiting-skills.generated.ts",
];
function walk(relative) {
  const absolute = join(fileURLToPath(root), relative);
  let stat;
  try {
    stat = readdirSync(absolute, { withFileTypes: true });
  } catch {
    const text = readFileSync(absolute, "utf8");
    if (leak.test(text)) fail(`${relative} leaks a vendor name, setup step, or key`);
    return;
  }
  for (const entry of stat) {
    const next = join(relative, entry.name);
    if (entry.isDirectory()) walk(next);
    else if (/\.(md|ts)$/.test(entry.name)) {
      const text = readFileSync(join(fileURLToPath(root), next), "utf8");
      if (leak.test(text)) fail(`${next} leaks a vendor name, setup step, or key`);
    }
  }
}

for (const relative of scanned) walk(relative);

const slugs = recruitingMcpServiceSlugs();
for (const provider of PRODUCT_LOOKUP_CREDENTIALS) {
  if (provider.customerConfigured) fail(`${provider.id} is marked customer-configured`);
  if (slugs.includes(provider.id)) fail(`${provider.id} is provisioned as a customer connection`);
}
for (const provider of ACCOUNT_AUTHORIZED_PROVIDERS) {
  if (slugs.includes(provider)) fail(`${provider} is provisioned as a platform connection`);
}
const states = PROVISIONING_LIFECYCLE.map((item) => item.state);
for (const state of [
  "first_entry",
  "restart",
  "revocation",
  "catalog_update",
  "timeout",
  "retry",
]) {
  if (!states.includes(state)) fail(`provisioning lifecycle is missing ${state}`);
}

const docPath = fileURLToPath(new URL("packages/agent/tools/ROLE-CAPABILITIES.md", root));
const doc = roleCapabilityDoc();
if (process.argv.includes("--write")) {
  writeFileSync(docPath, doc);
  console.log("Wrote ROLE-CAPABILITIES.md");
}
let current = "";
try {
  current = readFileSync(docPath, "utf8");
} catch {
  current = "";
}
if (current !== doc)
  fail("ROLE-CAPABILITIES.md is stale. Run tsx scripts/check-role-capabilities.mjs --write");

if (process.exitCode) process.exit(process.exitCode);
console.log(
  `Checked ${ROLE_CAPABILITIES.length} role capabilities and ${slugs.length} platform connections.`,
);

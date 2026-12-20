// Layer rules for the restructure (plan: docs/superpowers/plans/2026-12-20-interface-layers.md).
// Imports only go down: UI → input → agent runtime → agent tools → domain → storage / providers.
// contracts, logging and core (pure logic, no IO) may be imported by any layer.
// Today's violations are recorded in .dependency-cruiser-known-violations.json; that list may only
// shrink. Rules for folders that do not exist yet (packages/agent, packages/domain,
// packages/providers) have no violations until code moves there, and guard it from the first move.

const UI = "^(apps/(web|mobile)|packages/(ui-web|ui-tokens|chat-ui))/";
const SERVER_ONLY = "^(apps/(api|worker)|packages/(adapters|db|agent|domain|providers))/";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "ui-imports-server",
      comment:
        "UI code reads state through the API client in packages/contracts, never server packages. Move the shared type into packages/contracts or the pure helper into packages/core.",
      severity: "error",
      from: { path: UI },
      to: { path: SERVER_ONLY },
    },
    {
      name: "contracts-imports-workspace",
      comment:
        "packages/contracts holds shared types and schemas only; it imports no other workspace package except logging.",
      severity: "error",
      from: { path: "^packages/contracts/" },
      to: { path: "^(apps|packages)/", pathNot: "^packages/(contracts|logging)/" },
    },
    {
      name: "core-imports-io",
      comment:
        "packages/core is pure logic shared by UI and server; it must not import storage, providers, the agent or apps.",
      severity: "error",
      from: { path: "^packages/core/" },
      to: { path: "^(apps/|packages/(adapters|db|agent|domain|providers|auth)/)" },
    },
    {
      name: "storage-imports-up",
      comment:
        "packages/db is storage: schema, migrations, client and query helpers. It must not import the agent, providers, domain or apps.",
      severity: "error",
      from: { path: "^packages/db/" },
      to: { path: "^(apps/|packages/(adapters|agent|domain|providers)/)" },
    },
    {
      name: "server-packages-import-apps",
      comment: "Packages never import an app; the app composes the packages.",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "tools-import-storage",
      comment:
        "An agent tool calls a business operation (packages/domain, today packages/db's recruiting operations through their service), not storage directly. See packages/agent/tools/AGENTS.md once it exists.",
      severity: "error",
      from: { path: "^packages/(adapters/src/agent-session/tools|agent/tools)/" },
      to: { path: "^packages/db/" },
    },
    {
      name: "tools-import-providers",
      comment:
        "An agent tool never calls a provider client (Instantly, Gmail, Exa, Google…) directly; the domain operation does, through its port.",
      severity: "error",
      from: { path: "^packages/(adapters/src/agent-session/tools|agent/tools)/" },
      to: {
        path: "^packages/(providers/|adapters/src/(instantly-|gmail-|google-|smtp-|web/exa/|mcp-connector|composio-|pipedream-))",
      },
    },
    {
      name: "providers-import-up",
      comment:
        "A provider adapter returns the provider's answer; it imports only contracts, logging and its own folder, never domain, storage or the agent.",
      severity: "error",
      from: { path: "^packages/providers/" },
      to: { path: "^(apps/|packages/(adapters|db|agent|domain|core|auth)/)" },
    },
    {
      name: "domain-imports-up",
      comment: "Domain operations never import the agent, the API or UI.",
      severity: "error",
      from: { path: "^packages/domain/" },
      to: { path: "^(apps/|packages/(agent|adapters)/)" },
    },
    {
      name: "agent-runtime-skips-tools",
      comment:
        "The agent runtime reaches business operations through the tool registry or packages/domain, never storage or provider clients directly.",
      severity: "error",
      from: { path: "^packages/agent/runtime/" },
      to: { path: "^packages/(providers|db)/" },
    },
    {
      name: "no-circular",
      comment: "Circular imports hide which side owns a type; move the shared part down a layer.",
      severity: "error",
      from: { path: "^(apps|packages)/" },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: {
      path: "(node_modules|/generated/|/dist/|/build/|\\.test\\.tsx?$|\\.test-support\\.tsx?$|/e2e/|\\.d\\.ts$)",
    },
    includeOnly: "^(apps|packages)/",
    parser: "swc",
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["development", "types", "import", "require", "node", "default"],
      extensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
      mainFields: ["module", "main", "types"],
    },
    skipAnalysisNotInRules: true,
  },
};

# Recruiting CI runtime implementation plan

## Goal

Allow the existing release checks to install the locked dependencies with strict engine validation enabled. The locked @deepseek-ai/dsh version requires Node 24.9 or newer.

## Approach

Use [setup-node](https://github.com/actions/setup-node#usage) with Node 24, as in release-validation.yml. Keep the repository pnpm version, lockfile, test commands, trigger rules, credentials and permissions unchanged.

- [x] Reproduce the engine rejection on Node 22 in clean main and on the template branch.
- [x] Update the five install jobs in ci.yml, the reusable Playwright job it calls and the unit-shards job. Keep the development standard job independent of package installation.
- [x] Compare the parsed jobs with their originals, allowing only the seven Node version inputs to differ. Check frozen installation and client generation on Node 24. Run the release safeguards.

The release safeguards also check every relative link on the recruiting board. Point the three unavailable run receipts to the tracked scenario scripts and label them as replay entry points. Keep the original acceptance limits and missing evidence explicit.

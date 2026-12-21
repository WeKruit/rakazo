---
paths:
  - "packages/agent/tools/**"
---

One folder per tool. `registry.ts` is the only list. A new tool is a folder plus a registry line, then `pnpm gen:tools`. Leave `tools.snapshot.json` byte-identical unless the exposed contract changed.

A tool calls the domain operation. It does not import `packages/db` or `packages/providers`, and it does not grow a second copy of the write.

The description is the contract the model sees. Code-written tool results state facts. How to act stays in the skill and in `docs/product/principles.md`.

---
paths:
  - "packages/providers/**"
---

One folder per vendor. The client speaks that vendor's HTTP API and returns the vendor's answer. Business decisions stay in `packages/domain`.

Imports may go to `contracts`, `logging`, and `adapter-kit`. They do not go to `apps`, `db`, `agent`, `domain`, or `adapters`.

Do not add a second client for a vendor that already has a folder. An emulator may test our branching offline. It is not proof that the integration works.

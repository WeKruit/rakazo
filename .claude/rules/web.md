---
paths:
  - "apps/web/**"
  - "apps/mobile/**"
---

The user-facing product name is WeKruit. Keep `@rakazo/*` imports and `RAKAZO_*` environment names as they are.

Web screens live in `apps/web/src/features/<area>` and `apps/web/src/shared`. Mobile is the Expo app. Both call the API through the contracts client. They do not import the API server, the agent, or the database.

Product principles P1–P27 in `docs/product/principles.md` bind recruiting behavior on these screens.

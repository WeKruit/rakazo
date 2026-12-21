# API

`src/router.ts` composes the RPC router. Handlers live in `src/routes/` by area (`roles`, `candidates`, `search`, `outreach`, `mail`, `interviews`, `crm`, `accounts`, `conversations`, `auth`, `settings`, and the rest) and keep the existing procedure names, auth middleware, and replay checks. The recruiting procedures stay one `recruiting` namespace. Provider HTTP webhooks live in `src/webhooks/`.

Handlers call the business operations in `@rakazo/domain`. They do not grow a second copy of those operations.

`capabilities/list` returns only the public capability kinds. An internal routine install stays in the database and out of the response.

Computer, voice, board, and cloud-agent routes stay. The built-in tool list still exposes them, and removing that list would change the tool snapshot.

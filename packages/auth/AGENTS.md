# Auth

Sign-in, sessions, and the authenticated actor. The user-facing app name is WeKruit. Package imports stay `@rakazo/auth`.

The URL scheme `rakazo://` stays. It is the app's registered scheme, not the product title.

Test: `pnpm --filter @rakazo/auth exec tsc --noEmit -p tsconfig.json`.

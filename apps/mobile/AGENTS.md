# Mobile

The Expo app. The display name is WeKruit. The bundle id, URL scheme, and `expo-push` module stay.

It uses the same contracts as the web app. It does not import the API server or the database.

Test: `pnpm --filter @rakazo/mobile exec tsc --noEmit -p tsconfig.json`.

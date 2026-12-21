# Worker

Queue, schedules, and recovery. It calls the same domain operations the API calls. It does not grow a second copy of a write.

Pi stays here until production `AGENT_RUNTIME` is read.

Test: `pnpm --filter @rakazo/worker exec tsc --noEmit -p tsconfig.json`.

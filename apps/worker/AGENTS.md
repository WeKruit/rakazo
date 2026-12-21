# Worker

Queue, schedules, and recovery. It calls the same domain operations the API calls. It does not grow a second copy of a write.

Production uses `AGENT_RUNTIME=pi` (verified 2026-12-20). The session driver selects Claude for recruiting. Keep Pi scheduling and replay separate from the shared operations.

Test: `pnpm --filter @rakazo/worker exec tsc --noEmit -p tsconfig.json`.

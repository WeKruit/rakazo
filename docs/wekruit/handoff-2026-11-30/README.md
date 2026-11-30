# Pi-only harness rebuild: handoff (2026-11-30)

This is the state of the Pi-only harness rebuild at hand-off. The plan is
[docs/superpowers/plans/2026-11-29-pi-only-harness.md](../../superpowers/plans/2026-11-29-pi-only-harness.md).

## Files here

- `row-owners.md`: every plan row with its PR, status, the decisions taken, and the morning list of production steps waiting on the maintainer.
- `expectations-journeys.md`: 107 recruiter expectations (E1–E48, 43 state-machine scenarios, the single-role flow, recruiter-visible principles), each mapped to the journey or eval that checks it.
- `gate-modules.md`: the gate journeys grouped by module, and which ones need the emulated candidate mailbox (`pnpm sim:branch`).
- `test-deploy-audit.md`: where deploy time went, which tests protect something, and practice from other teams.
- `rls-remaining.md`: what still uses the privileged database connection, and why.

## State

- **Code:** every plan row is merged to `stage`. That includes the executor delete (#2075), the frontend projection (#2057, #2063, #2083), RLS on every user table (#2050, #2055, #2064), and the developer-feature removals (#2066, #2071, #2073, #2084).
- **Tests:** units pass, 10,116 tests (#2093). All 74 Postgres files pass on fresh databases (#2089). Tests for removed behaviour are deleted (#2089, #2093).
- **Deploy:** migrations now run as a release step, not at boot (#2041). Every data migration starts with `SET statement_timeout = 0` (#2094). The deploy is migrate, recreate and a health wave (#2091).
- **Staging:** it still serves b1f61e75. The 0b995140 deploy failed: migration `20261130080000_runs_absorb_tasks` deadlocked with the live app (AccessShareLock) and rolled back. The ledger holds one failed row for it. To retry, run `prisma migrate resolve --rolled-back 20261130080000_runs_absorb_tasks`, then deploy again with the app stopped or quiet, because the old build still reads the tasks and attempts tables this migration drops.

## Not verified on staging

- There are **no valid gate results.** From 03:44 to 05:36 UTC a backup run through the transaction pooler left pooled connections with an empty `search_path`. Every result from the a27f198d, 8939a7c8 and b1f61e75 gates falls inside that window and doesn't count. Backups now use COPY.
- The first gate on 5e7c736 found one real bug: tools lost the account identity when a second message arrived. It is fixed in #2053 but not yet confirmed on staging.
- Journeys that need candidate mail don't run on staging, which has no emulated mailbox. Run them with `pnpm sim:branch --search -- --journeys <names>`; see `gate-modules.md`.
- First-reply latency was 14–17 s against a 10 s target. It isn't broken down yet. Start with the config reload before each run (`reloadConfig` → `loadSessionConfig`).
- The removal of the computer sandbox, voice, boards and Composio was approved but not finished. See its branch or draft PR, if one exists.

- The gate's environment check is a draft, #2095. It has the counting rule and its test. Still to do: the check itself (a signed-in DB read, counting 5xx), wiring it into `--gate`, and exit code 2. `/ready` only runs `SELECT 1`, so it would not catch a broken pool.

## Next steps

1. Run the gate by module on a frozen staging (no backups, SQL or deploys while it runs). Check the environment before the gate, between batches and at the end.
2. Fix each failure at its root cause.
3. Production releases need the maintainer's approval for each migration on the morning list (`row-owners.md`). Before each data migration, take a read-only count of the rows it touches.

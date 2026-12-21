# Test value and deploy slowness audit, 2026-11-30

Read-only audit of rakazo `stage` at 4ec3f25 (05:10 UTC). Nothing was deployed, merged or changed.
Sources: `docs/deploy/release-cloud.sh`, `vitest.config.ts`, `.github/workflows/*`, `infra/acceptance/*`,
the release thread's timing lines (copied to `kruit/test-deploy-audit-logs/`), and one full unit run
in this thread's container (4 cores, `--reporter=json`, per-file durations).

## 中文摘要

- **部署本身只要 1 分钟左右**（迁移 2–4 秒，recreate + 冒烟 ~1 分钟）。今晚 staging 从 20:49 到 05:16 花了约 8.5 小时，几乎全耗在流程上：
  - 迁移超时导致 staging 停了 4 小时 41 分（21:15–01:56），其中 3 小时 13 分在等人点卡片；之后又有两次迁移超时，手工补跑约 50 分钟。
  - 单元测试放在部署里跑：7 次部署每次 4.5 分钟，共约 32 分钟；其中 2 次因为“删了功能没删测试”直接卡住部署（cfad770、8939a7c8），再等修测试的 PR。
  - “等没有运行中的任务”空等 2 次（约 9 分钟，一次被扔掉）。
  - 每次迁移前手工备份、导出存储文件清单（一次慢查询 20 分钟）。
  - 部署后的 staging-quick 里已经包含整套模拟客户测试和界面测试，发布线程又再跑一遍，同一批测试跑两次。
- **测试本身**：单元测试 10,214 个、718 个文件，现在 stage 上全部通过，4 核上 4 分钟（GitHub 6 路并行约 2.5 分钟）。时间主要花在加载代码（import ~600 秒 CPU），不是测试本身，所以零散删几个测试几乎不省时间；省时间要删整块功能的测试文件。
- **建议（按收益排）**：
  1. 单元测试移出部署，改成合并到 stage 前的必过检查（GitHub 上的 unit-shards 已经有，只是 11-22 之后没再用）。这样“删功能没删测试”在那个 PR 自己就红了，不会卡部署。
  2. 部署只做：迁移 → recreate → 1 分钟健康检查。整套旅程测试作为部署后的独立任务只跑一次。
  3. 大数据迁移不放在 schema 迁移里：改成分批的后台数据任务；迁移在预检时先对 staging 副本试跑。
  4. 备份改用数据库自带的时间点恢复（PITR），不每次手工 pg_dump。
  5. 删掉：已删功能的测试（计划线程在做）、不在产品里的开发者/供应商功能的测试（电脑沙箱、语音、看板、Composio 等，约 80 个文件，需要你点头删功能本身）、营销网站测试（AGENTS.md 本来就不允许）、从来没人跑的手机/桌面/infra 测试（约 150 个文件，要么删要么放进 PR 检查）。

## 1. Where the night went (staging, 11-29 20:49 → 11-30 05:16)

| Step | Measured | Notes |
|---|---|---|
| Mechanical deploy: migrate + `modal deploy --strategy recreate` + smoke | 02:26:35→02:27:27 (52 s); 03:44:43→03:45:51 (68 s) | Migrations 2.1–4.3 s when they don't time out. Image prebuild runs in parallel and was already done. |
| Unit run inside deploy | 263–284 s each, 7 runs ≈ 32 min | Same code tested again on 5e7c736 attempt 1 and a30545cb. Vitest itself reports import 600–660 s CPU vs tests 256–297 s. |
| Unit run blocking a deploy on a stale test | cfad7703 (21:00, i18n catalog test for deleted bot credentials), 8939a7c8 (04:27, pi-runtime memory `search` test removed by #2070) | Each cost the run plus a fix PR and redeploy (~10–25 min). Both were tests for behaviour another PR had already removed. |
| Boot-time migration timeout → crash loop | 21:15 → 01:56 (4 h 41 m down) | 120 s boot window killed person_assessments. 22:18 → 01:31 (3 h 13 m) was waiting on a user card. #2041 moved migrations out of boot. |
| Pooler `statement_timeout` cancels data migrations | 01:57–02:16 (220000, 230000 by hand: 186 s, 235 s); 04:57–05:15 (090000 by hand, ~15 min) | Same class three times. #2044/#2087 add a preflight that refuses data statements without `SET statement_timeout = 0`. |
| Active-run gap wait | 02:22–02:26 (stopped app, "unknown"; killed), 04:23–04:27 (one leftover gate run; deploy abandoned) | ~9 min, one deploy thrown away. |
| Manual backups / key exports | 20:5x–20:59 full pg_dump 2.6 GB; 03:46–04:19 per-PR table dumps; 04:31–04:51 storage-key export (correlated query hit 20 min, rewritten to <1 min) | Serial, hand-run, before each migration. |
| Post-deploy checks inside the deploy | home-load 2 m 16 s (03:45:51→03:48:07, retries with 30 s sleeps), then staging-quick (smoke, pages, memory, canary, ui, **full simulated --gate**) ~20–50 min | The release thread then starts the gate and ui-regressions again (04:10 message: "staging-quick … simulated still running. Next: the full simulated --gate … then ui-regressions"). The same journeys run twice per deploy. |

Conclusion: the deploy is slow because of process, not machinery. Roughly: approval wait 3 h 13 m, migration failures and hand repairs ~2 h, staging down 4 h 41 m in total, stale tests ~45 min, unit re-runs ~32 min, gap waits ~9 min, duplicated gate runs 20–50 min per deploy.

### What mature teams do instead

| Problem here | Common practice | Source |
|---|---|---|
| Unit tests run inside the deploy, after merge | Tests are a required status check on the PR; the deploy promotes an artifact already tested ("build once, deploy many") | GitHub branch protection required checks; Google SRE book, "Release Engineering"; Continuous Delivery (Humble & Farley), deployment pipeline |
| A PR that removes behaviour leaves its tests, breaking the next deploy | The PR's own required check fails, so it cannot merge | same; this repo already has `unit-shards.yml` (6 shards, ~2.5 min, last run 11-22) |
| Migrations in boot, then hand-repaired | Separate release-phase job before the cut-over (done in #2041) | Heroku release phase, Fly `release_command` |
| Big UPDATE/DELETE inside a schema migration | Schema migration stays small (expand/contract); data changes run as batched background migrations with their own timeouts | GitLab "batched background migrations", strong_migrations, Rails maintenance_tasks |
| Migration surprises found during the deploy | CI dry-runs pending migrations against a recent copy (DB branch or restored snapshot) with the real timeouts | Supabase branching; GitLab migration testing pipeline (`db:migrate` on a production clone) |
| Hand-run pg_dump before each migration | Point-in-time recovery from the managed database; a per-deploy logical dump only for tables a migration drops | Supabase PITR; AWS RDS PITR |
| 20–50 min LLM journey gate inside the deploy | Deploy gate = smoke/health in minutes; long acceptance suites run once as a separate job against the deployed build and report | Google SRE canarying; Spinnaker/Argo Rollouts analysis steps |
| Waiting for "no active runs" | Graceful drain (finish or checkpoint in-flight work on SIGTERM) instead of waiting for a gap | Kubernetes `terminationGracePeriodSeconds`/preStop; Graphile Worker graceful shutdown |

## 2. Test suites: what each protects, cost, verdict

### 2.1 Unit (vitest)

Measured here: **10,214 tests in 718 files, 0 failed, wall 243 s on 4 cores** (install 19 s). Release-thread runs: 263–284 s. Per-file body time sums to 249 s; the rest is import (the `@rakazo/adapters` barrel, see memory `unit-test-speed`). So deleting single tests saves almost nothing; deleting whole files and whole feature areas does.

By area (file time on this run): apps/web 113 s / 1,891 tests; packages/adapters 67 s / 4,055; packages/testkit 24 s / 150; packages/core 16 s / 1,229; apps/api 13 s / 1,229; packages/db 5 s / 927; rest < 10 s.

Heaviest files: `apps/web/src/features/chat/Shell.test.tsx` 47 s (235 tests), `apps/web/src/features/recruiting/RecruitingPanel.test.tsx` 22 s (208), `packages/core/src/node/desktop-runtime.test.ts` 13 s, `packages/testkit/src/evals/cli.test.ts` 11 s, `packages/adapters/src/agent-session/session-host.test.ts` 9 s, `packages/testkit/src/playwright-artifact-publication.test.ts` 7 s, `packages/adapters/src/computer-idle.test.ts` 7 s, `packages/adapters/src/createos-sandbox.test.ts` 6 s.

Verdict: **keep the suite, move it out of the deploy into a required PR check** (`unit-shards.yml` on PRs to stage). Then cut:

| Group | Files / tests / time | Why (dev standard §3, P8/P10, thin-layer decision) | Action |
|---|---|---|---|
| Removed behaviour (executor, auto review, Cal.com, old memory, tidy, agent connections, developer features) | e.g. `packages/adapters/src/executor*.test.ts` 7 files / 118 tests against an `executor.ts` now 405 lines; executor.test.ts alone is 2,371 lines | Protects nothing that ships | **Plan thread is sweeping this; not duplicated here** |
| Computer / sandbox / desktop runtime (`computer-*`, `e2b-*`, `box-sandbox`, `createos-sandbox`, `core/src/node/desktop-runtime`, `infra/sandboxes/**`) | 45 files / 695 tests / 16 s in the unit run, plus 15 infra/sandboxes files never run | Recruiting agents have no shell (§6 decision, step 12a); developer features are owner-only. Not part of "frontend + DB over Claude Code-style agents" | **Cut with the feature if you agree to remove the computer feature; otherwise keep only the lifecycle/recovery shared-mechanism files** |
| Voice / dictation / speech (`dictation`, `speech-text`, `cartesia-voice`, mobile voice settings) | 9 files / 187 tests | Not in the recruiter flow or expectations list | Cut with the feature (needs your yes) |
| Board, child bots / team chat bridge, Composio | 17 files / 240 tests | Composio is "optional, not a prerequisite"; board and teammate bridges are not in the single-role flow | Cut with the feature (needs your yes) |
| Alternate self-host tooling (`testkit/compose-installer-smoke`, `api/cli/secrets-infisical`, `testkit/backup-scripts`) | 3 files, ~8 s | Production is Modal; these protect paths nobody deploys | Cut |
| CI publishing tooling (`testkit/playwright-artifact-publication`, `playwright-pr-screenshot-comment`, `playwright-report-dashboard`, `apps/worker/src/release-staging`) | 5 files / 44 tests / 9 s | Tests of report-publishing scripts for workflows that are manual-only | Cut, or keep only if those workflows come back |
| i18n catalog (`apps/web/src/shared/i18n-catalog.test.ts` and 16 others) | 17 files / 190 tests / 6 s | Pins individual msgids (copy); it broke the cfad7703 deploy. Copy is not a test target (§3) | Keep one check "catalog compiles, no missing keys"; drop msgid pins |
| Marketing site (`apps/www/src/**/*.test.ts`) | 6 files | AGENTS.md: "Marketing pages don't get tests" | Delete |
| Never run anywhere: apps/mobile (105 files), apps/desktop (18), infra/updater (10), infra/sandboxes (15), infra/acceptance `*.test.mjs` (17) | ~165 files | The release and unit-shards run only `packages apps/api apps/worker apps/web`; `ci.yml` is manual-only. Unrun tests protect nothing | For each: put in the PR check or delete. Recommend: mobile `lib/api.test.ts` and other shared-contract files into the PR check; desktop/updater/sandboxes go with the features above; acceptance `*.test.mjs` keep only `journey-gate.test.mjs` and `real-user-checks.test.mjs` (they guard the gate's own pass/fail logic) and run them via `node --test` in the PR check |
| Large UI component suites (`Shell.test.tsx` 6,248 lines, `RecruitingPanel.test.tsx` 7,658 lines) | 2 files, 69 s of 243 s | Many cases overlap the journeys and ui-regressions; but they also hold real regression tests | Not a blind cut: whoever owns the frontend trims cases a journey already covers (§3 "anything a journey or eval already covers"). Largest single time win in the suite |

### 2.2 Postgres suites (`*.postgres.test.ts`, `pnpm test:integration`)

81 files: RLS, migrations, concurrency, pool, send idempotency, scheduling, inbox. This is the shared-mechanism layer the dev standard says to test, and the night's bugs (actor RLS, migrations) live here. **Keep.** Today they run nowhere automatically (the release prints "postgres journeys skipped" every time). 18 fail on stage; the plan thread owns those. Recommend: a Postgres service container in the PR check (the `Postgres journeys` job already exists in `ci.yml`). Run time: **not run** here (no database in this container).

### 2.3 Simulated customer / journeys (`simulated-customer.mjs`, `simulated-journeys.mjs`)

99 journeys, 40 with `gate: true`, 28 paid. This is the only suite that measures the recruiter expectations list (107 rows in `expectations-journeys.md`) and P22. **Keep; it is the product acceptance.** Cost: the 5e7c736 gate ran 38 plays (19 journeys × 2) in ~50 min at concurrency 4, $5.87 of model spend. Problems:
- It runs twice per deploy (inside staging-quick and again by the release thread). Run it once, as its own job after the health check.
- Several expectations map to 3–4 journeys (E1: four). For the gate, pick one journey per expectation plus the canary; keep the rest as on-demand `--journeys`.
- 50 of 69 journeys were skipped on 5e7c736 for missing fixture accounts; the plan thread is fixing account creation.

### 2.4 ui-regressions (`ui-regressions.mjs`)

10 browser checks (ids, multi, people, aftercard, onemail, twochats, title, greeting, reminder, dock), ~20 min, and several of them start Kruit conversations. Overlaps `simulated-customer.mjs --ui` and `home-load.mjs`. **Merge**: page-only checks (ids, dock, greeting, title) stay as fast checks; conversation checks (multi, aftercard, onemail, twochats, reminder) become journeys with `--ui`. Run once, not inside staging-quick and again after it.

### 2.5 staging-quick (`regression.mjs --suite staging-quick`)

Waves: smoke, pages, memory, canary → ui → simulated. In practice it is the whole gate inside the deploy script, so the deploy "fails" (`RELEASE CHECK FAILED … staging-quick journeys failed`) while the new build is already live. **Cut to the health wave** (smoke, pages, canary: a few minutes) as the deploy's pass/fail; move memory/ui/simulated to the single post-deploy gate job.

### 2.6 smoke / home-load

`smoke.mjs` 30–50 s including revision check: **keep**. `home-load.mjs` 2 m 16 s because of retry sleeps on a cold container: **keep**, but measure once after readiness instead of three tries with 30 s sleeps.

### 2.7 Release unit step (inside `release-cloud.sh`)

4.5 min per deploy, re-tests code already tested, and only ever catches tests that a merged PR forgot to update. **Remove from the deploy** once the PR check exists; keep the "tested tree" marker so the deploy refuses an untested tree instead of testing it.

### 2.8 Other

- `infra/release/release.py` + `test_release.py` (1,006 lines) back the GitHub `staging.yml`/`promote-production.yml` flows, while releases actually go through `release-cloud.sh`. Check whether those workflows are still used; if not, delete both (two release paths is P10).
- Paid `contacts` and `global-recruiting` checks are already skipped on most deploys; fine as they are.

## 3. Recommended order

1. Make `unit-shards` (plus Postgres journeys) a required check on PRs to stage; drop the unit run from `release-cloud.sh` (keep the tested-tree refusal). Saves ~4.5 min per deploy and ends the stale-test deploy failures.
2. Deploy = preflight (migration dry-run on a staging copy) → migrate → recreate → smoke/pages/canary. Then one gate job (simulated + ui) reporting to the plan thread.
3. Data changes as batched background migrations; schema migrations stay small.
4. Use PITR for staging/prod restore points; per-deploy dumps only for dropped tables.
5. Delete the test groups above: removed behaviour (plan thread), www, unrun files, tooling; the feature-area groups (computer, voice, board, team bridge, Composio) together with the features once you say yes.

Not run in this audit: Postgres suites, any staging journey, ui-regressions. Everything above about them is from code and the release thread's logs.

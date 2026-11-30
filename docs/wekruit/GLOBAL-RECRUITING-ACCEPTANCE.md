# Global recruiting acceptance

PR #597 replaces CRM-only correspondence gates with shared role/account reads. The web account pages and `recruiting_candidates` cross-role operations use `readRecruitingAccountView` in adapters. Existing per-role candidate detail remains available. The duplicate Recruiting workflow navigation item is removed.

## Scope and sources

- All reads use the authenticated user and Space. Archived role conversations are excluded. Explicit foreign role/group filters fail before data reads.
- Sequence reads each authorized role campaign, actual provider analytics and leads, plus saved candidate emails. Leads and candidate pools remain paginated; missing provider data is not zero.
- Inbox reads role campaign mail and authorized CRM correspondence. The page and chat count received messages; chat distinguishes message count from distinct senders and reports completeness.
- Interview reads scheduling plans/bookings and the existing connected calendar through native connector assignments. Calendar reads use a short permission-fenced cache. Contact association is distinct from booking proof. The global calendar deduplicates provider event identities and names associated roles.
- Main is a native account conversation using the existing crew. First admitted sessions provision it through the native bootstrap; release startup backfills private accounts without waiting for app open. Existing user changes and archived conversations remain preserved. Main stays unlinked to a role; role work opens that role's existing crew.
- Routines use one paginated account read with canonical role IDs, reusing the native list query/DTO and editor/list/history/API with the persisted thread target. Tasks use recruiting reminders. Mobile adds global Main, Interview agenda and Sequence lists; Electron uses web.

## Runnable checks

```sh
pnpm exec vitest run packages/adapters/src/recruiting-account.test.ts packages/adapters/src/recruiting-live-correspondence.test.ts packages/adapters/src/recruiting-candidates-tool.test.ts packages/db/src/recruiting-bootstrap.test.ts packages/db/src/recruiting-global-conversation.test.ts packages/auth/src/identity-trust.test.ts apps/api/src/recruiting-routine-target.test.ts
pnpm --filter @rakazo/web exec playwright test --config playwright.recruiting.config.ts
pnpm exec tsx packages/testkit/src/cli/harness.ts --e2e --spec=recruiting-global-journey.spec.ts
node --test infra/acceptance/global-recruiting.test.mjs infra/acceptance/global-recruiting-chat.test.mjs
```

The dedicated journey starts a fresh local database and account, enters job descriptions through ordinary recruiting input, persists synthetic provider receipts, opens all global/filtered views and asks Main cross-role questions through native tools. It never answers approval cards or calls paid providers. It is an implementation proof, not live-provider acceptance. The configured CI Global recruiting workflow retains desktop/mobile screenshots and both HTML reports. Repository workflow dispatch currently returns HTTP 422 “Actions has been disabled for this repository”, so no CI screenshot artifact is available yet. Local reports are implementation evidence only.

## Post-deploy readback

The `release-cloud.sh` flow runs this readback when a sign-in and a private JSON fixture file are supplied with `RAKAZO_GLOBAL_FIXTURES` (or `RELEASE_REGRESSION_CASES/global-recruiting.json`); without them it logs a warning and skips it. No fixture credentials or real records belong in the repository.

```json
{
  "roles": [
    {"roleId": "product-test-copy", "shortlist": 1, "contacts": 1, "replies": 1, "interviews": 1},
    {"roleId": "crm-test-copy", "shortlist": 1, "contacts": 1, "replies": 1, "interviews": 1}
  ]
}
```

Provision these test copies through the normal product path in an internal account. Each listed copy must be in a conversation prefixed `测试固定 · `, which the idle test-copy sweep never archives; other roles in the account are not checked. The post-deploy case reads every account/filtered view, checks actual records and both role kinds, and leaves the copies in place for the next release. It performs no paid search, send, booking or approval. A failed readback rolls the release back. Routines are included in global/filtered readback and must retain the exact role thread target.

Native model chat is a separate opt-in because new paid calls require approval. Only after explicit cost authorization, pass `--global-chat` to `infra/acceptance/regression.mjs --only global-recruiting --global-fixtures <private-file>`. It duplicates the existing native account Main, asks three read questions, verifies successful tool receipts plus persisted answers against authoritative counts, and archives only that Main copy; the existing finally flow archives the selected role copies. Without this flag, the report explicitly marks native chat **not tested**. No release run automatically authorizes model calls.

## Routine/task UI audit

Ordinary recruiters can create/edit/pause/resume/run routines and view native run history. All-role routine reads include owned active group conversations across distinct Main bots. The editor preserves each routine's actual bot and thread target.

Existing message-trigger provider choices are not populated in the new recruiting entry. Global Tasks lists open reminders and removes them after marking them done; reminder creation/editing remains in existing chat/profile controls. Native mobile routine management remains its existing bot-oriented surface; the new mobile scope is Main, Interview and Sequence. These limits do not introduce another scheduler or infer an external action.

Live calendar/OAuth, real campaigns, native mobile-device behavior and production backfill must be reported separately from deterministic checks. Do not call them tested from an offline fixture.

## Follow-up UI checks

Contacts hides the visible outer and table scrollbar tracks while preserving scrolling. The CRM/product page checks assert the scoped scrollbar CSS and retain profile keyboard interactions. The real-server journey exercises both the native Send button and Enter, and waits for persisted assistant answers. Main includes the separately owned Workloop read-intent approval fix from PR #608. Production Send/Enter behavior has not been tested with a live isolated account.

Current revision verification: backend 7 suites / 505 tests passed; focused web/mobile tests passed; release/native-chat/exact-archive validators 35/35 passed; actual-app desktop/mobile route checks 11/11 passed; fresh-account real-server journey 1/1 passed. The journey asserts actual counts, Sequence saved emails, calendar/mail provider calls, all nine global/filtered pages and persisted read-tool answers, with zero approval-card submissions. API, adapters, DB, web, mobile and testkit TypeScript checks passed. Biome and diff checks passed (the standalone release runner retains existing Turbo environment warnings). The offline MCP mail fixture now returns mail records rather than calendar-shaped data, so complete-source reply counts are proved. Production remains **not tested**.

## Current release blockers

The live product and CRM test copies are being prepared in an internal account (one internal booking is still needed). Production feature acceptance is **not tested**; do not manufacture provider receipts or send/book to make the readback pass. GitHub Actions remains disabled by user preference, so CI screenshot links remain unavailable.

## Shared staging readback on 2026-11-30

The signed-in product API returned these records for the two active, fixed internal roles. Each number below refers only to the named view of that role.

| View | Fixed role A | Fixed role B |
| --- | --- | --- |
| Saved brief | Present | Present |
| Feedback / shortlist | 1 / 1 | 0 / 0 |
| Contacts page, total people | 176 | 81 |
| Sequence | 1 lead, 1 sent, 1 replied | No campaign |
| Inbox | 1 received | 0 received, source unsupported |
| Interview | 0 events, 0 completed bookings | 0 events, 0 completed bookings |
| Tasks / routines | 0 / 0 | 0 / 0 |
| CRM binding | Absent | Absent |

A separate read-only database check found three additional fixed roles in other internal staging accounts. All three also lacked a CRM binding and a completed scheduling receipt. The two specified roles shared the same bots. Offline release fixtures generate synthetic provider receipts in a disposable database. The shared staging readback requires records from its connected services and an actual booking, so those offline receipts cannot satisfy it. No staging fixtures were written during this inspection.

The native routine API stored each requested role thread correctly but published both its creation and edit events to the shared bot's private conversation. After correcting the event target, the normal API and PostgreSQL produced four events across two roles sharing a bot, zero private-conversation events, and zero routine executions. The global list and the two role-filtered lists returned the corresponding routines.

## Isolated release verification on 2026-11-30

The official browser journey created a fresh recruiter account and two product roles. The real Claude Agent SDK delivered each complete job description to its role and returned a native message ID. Chromium exercised all nine global and role-filtered views at desktop and mobile widths and checked the answers in Main about interviews, shortlisted people and replies. The SDK used a local Anthropic Messages implementation. The application used synthetic model and provider responses.

The independent product/CRM gate passed all **18 global-versus-role comparisons** on a fresh local PostgreSQL database and on an isolated Modal test service. It used the normal sign-up and email verification routes, the product API, a separate Graphile worker, and one CRM role opened through a verified member of the synthetic CRM. The normal product connector called the CRM's membership, role list, exact role, candidate list and role-correspondence endpoints over HTTP/MCP. The gate separately checked that the CRM inbox contained a message available only from that provider. It also checked that the provider required a bearer token and that the product refused a different organization outside the recruiter's membership.

The contact list, feedback, shortlist, completed scheduling receipt, reminder and paused routine are synthetic fixture history. Mail and calendar readbacks use their emulated provider responses. These comparisons verify that the API retrieves and attributes those records correctly. Paid model behavior, live CRM access, email delivery and calendar invitations each require separate evidence. The shared staging inventory above remains the source of truth for those two existing roles.

Run with a disposable local PostgreSQL database, or omit `INTEGRATION_DATABASE_URL` to use the test container.

```sh
pnpm exec tsx packages/testkit/src/cli/harness.ts --e2e --spec=recruiting-global-journey.spec.ts
pnpm exec tsx packages/testkit/src/cli/harness.ts --e2e --spec=recruiting-global-journey-crm
```


On shared staging revision `7c0a3563` the ordinary product API created one disabled routine and one local reminder in each of the two named internal fixture roles. Each role read back exactly its own entries. The database recorded one creation event in each role thread, with zero private-chat notifications, queued executions or external effects. The next official readback reached the interview view and stopped because the first fixture had no calendar event. The two shared fixtures still have no completed booking or CRM binding.

# Second read ad1: adapters (sandbox/OAuth/connector) + adapter-kit/types.ts

Code read: rakazo (stage line), 10 files, 10,000 lines, every line opened. Read only. Classes: OWN / (b) instruction text / (c) recruiting or guardrail / (d) ordinary product.

## Totals (lines)
OWN 362 | (b) 0 | (c) 270 | (d) 9,368 | total 10,000

## Per file
| file | LOC | class split | flags |
|---|---|---|---|
| adapters/src/createos-sandbox.ts | 1736 | d 1736 (about 500 lines are embedded Python scripts) | :1571 `isUnrecoverableCreateOSError` matches `/404/` and "not found" anywhere in any error message (a message containing "404" in a path or id is read as "sandbox gone" and a new sandbox is created, home reset); :1728 `isBrowserApplication` regex on the model's tool arg (not human text, fine); :1434 120-poll cap throws, recorded; :700 keepAlive swallows errors silently |
| adapters/src/mcp-oauth.ts | 1446 | c 110 (:97-:230 `oauthMaterialSecrets` secret redaction = data isolation), d 1336 | :157-:190 regex/word list (`COMMON_CONFIG_VALUES`) decides what counts as a secret to redact, on config keys/values, not recruiter text; :556 `MAX_PENDING_SESSIONS=100` refuses begin, error is recorded; :760-:1000 own OAuth session broker, but MCP SDK `auth()` is the real mechanism and this only persists material (KEEP) |
| adapters/src/pi-oauth.ts | 1391 | d 1391 | :84-:190 regex + status parsing over provider error text to decide a refresh failure is terminal and delete the user's credential (error strings, not human text; fragile: a Pi/provider message change silently turns "retire" into "keep retrying"); :620-:760 `resolveModelAuth` is a second refresh path next to Pi's `AuthStore.modify` (pi-ai/dist/auth/types.d.ts:44-76, `Models.getAuth()` refreshes inside `modify`): two refresh writers for one credential, only `storedModelOAuthModifier` (:790) is the adapter Pi needs; :877 `kickModelCredentialRefresh` detached refresh kick |
| adapter-kit/src/types.ts | 1192 | OWN 362, c 60, d 770 | see types section below |
| adapters/src/composio-connector.ts | 1010 | c 100 (:890-:1010 redaction of connector results/errors = secrets guard), d 910 | :131-:215 Dropbox-only special case inside the generic connector (`DROPBOX_FOLDER_LIST_TOOLS`, `expandComposioMultiExecute`) = per-vendor patch compensating for model arg shape (Dev std 7); :94 `collectPages maxPages=200` silent cap on toolkit pages, no record (P11); :841 `@deprecated CompositeConnector` alias and :860 `connectedProviders` deprecated legacy branch = dead/remnant (P10); :1006 `ak_`/`ck_`/`Bearer` regex rewrites third-party tool results that can carry recruiter/candidate text (e.g. an email body with "password: x" is rewritten before the model sees it; redaction only, decides nothing) |
| adapters/src/computer-lifecycle.ts | 948 | d 948 | own CAS/lease state machine for the sandbox home (booting/suspending/running, execution leases, fences, stale-claim reclaim) over a Postgres row: resource state, not recruiting stage, so P9 does not apply, but 20+ `ComputerBusyError` refusals (:187,:216,:252,:258...) refuse a step on state; they are resource-safety, not an outside send. Reads `ACTIVE_RUN_STATUSES` (:21 import; :140, :655) = coupling to own run status. :60 `BOOT_WAIT_ATTEMPTS` 40x250ms wait then falls through silently to a read (10s cap, no record) |
| adapters/src/box-sandbox.ts | 876 | d 876 | :43 5-min ready timeout throws (recorded); :288/:634 `isAbortError` regex `/aborted/i` on error message; no human text |
| adapters/src/desktop-sandbox.ts | 825 | d 825 | :139 default argv `["echo","ready"]` and :768 `child.on("error")` with `argv[0]==="echo"` fakes a successful echo when spawn fails = stand-in that reports success for a command that did not run (P10/P11); :168/:178 `applyPlaceholderAction` and `placeholderObservation` fake a screen on a non-graphical provider (stand-in observation returned as if real); path-containment code (:230-:560) is about 330 lines of Win32/Linux fd tricks for a dev/desktop provider |
| adapters/src/pi-codex-catalog.ts | 568 | d 568 | :24 `MAX_CODEX_MODELS=128`: a longer list invalidates the whole catalog, falls back to static silently (:163); :19 pinned `CODEX_CLIENT_VERSION` constant, stale-by-design |
| adapters/src/box-emulator.ts | 8 | d 8 | test/emulator class shipped in src |

## types.ts split (adapter-kit/src/types.ts)
- OWN 362: `AgentSteeringMessage` 452-463 (steer/interrupt queue shape); `AgentRunModel` oauth/fallback/route fields 466-510; `AgentContextStrategy` + `DEFAULT_CONTEXT_STRATEGY` 511-512 and `AgentRunRequest` 514-588 (history window, `requiredForRun`, `summary`, `resumeFromCheckpoint`, `allowSilentEmpty`, `emptyResponseText`, `claimContextNotice`, `storeToolOutput` = own context assembly/clip/notice/checkpoint); `ModelCallObserver` 636-647; `AgentRuntimeEvent` incl. `checkpoint`, `progress.phase/thought` 648-692; `AgentUsage`/`UsageOperationKind` 612-634; `AgentToolCompletion`/`AgentToolExecutionObserver` 195-228; `BackgroundJobPayloads` session.* / agent_run.wait / checkin / reply_check / poll.close 757-810; `AutoReview*` 1125-1156 (LLM judge that auto-allows or asks before a tool call = checkpoint on information).
- c 60: `ConnectorTool/Route/Call/Event` 250-296 (ToolHost boundary, `readOnly` flag), `RecruitingInboxObservation` 746-756.
- d 770: sandbox/computer, memory, voice, messaging, web, browser, cloud-agent, billing types.
- Flags: :334 `MEMORY_REVISION_CONFLICT_ERROR` = "Read the latest version and save again." code-written text telling the model what to do next (Dev std 7); :255 comment "never relaxes the name-based gate" = connector gate keyed on tool NAME; :525 `AgentRunRequest.history[].summary/requiredForRun` flags exist only for own history windowing that Pi compaction already covers; :1125 AutoReview decides "ask" via an LLM reading the user task (checkpoint on information, unless limited to outside sends); :589 `ScriptedTurn` test script type in the production contract.

## New vs first reader
First reader (14-adapters-rest-line-by-line.md) covered these 10 files only as one-line entries (box-emulator as test code in src); nothing in it names the rows below.
1. NEW pi-oauth.ts: second credential refresh writer (`resolveModelAuth`) beside Pi `AuthStore.modify`; terminal-failure decision by regex over provider error text (:84-:190). Verdict: KEEP `storedModelOAuthModifier` as the AuthStore adapter, DELETE `resolveModelAuth` refresh branch and `kickModelCredentialRefresh` once Pi `Models.getAuth()` is the only caller.
2. NEW desktop-sandbox.ts:139,:768 fake "echo" success on spawn failure, placeholder screen as real observation.
3. NEW composio-connector.ts:131-215 Dropbox patch in the generic connector; :94 silent page cap; :841/:860 dead aliases.
4. NEW createos-sandbox.ts:1571 `/404/` message match can reset a user's sandbox home.
5. NEW types.ts: `MEMORY_REVISION_CONFLICT_ERROR` steering text (:334); AutoReview contract (:1125); `thread.reply_check` payload (:775) is dead (first reader found handler `async () => {}` at background-job-handlers.ts:214; confirmed no caller of `threadReplyCheckJob`); `session.cutover` (:786) is a one-time upgrade job still in the contract (P10).
6. NEW computer-lifecycle.ts: sandbox-home state machine is OWN code (about 700 lines of CAS/lease) with no Pi/Workloop equivalent: classify KEEP as ordinary infra, but it reads `ACTIVE_RUN_STATUSES` (coupling to own run status).
No new P2/P4/P5 (scoring, fixed criteria/cities, second counts) in these files: none exist here.

## Not verified
None. Every line of the 10 files was read. The one external claim (Pi `AuthStore.modify` owns the locked refresh) was checked in packages/adapters/node_modules/@earendil-works/pi-ai/dist/auth/types.d.ts:44-76 and :198-:212. Not checked (outside my files): whether any caller still depends on `resolveModelAuth`'s refresh branch; settle with `grep -rn "resolveModelAuth\|kickModelCredentialRefresh" packages --include=*.ts` before deleting.

## Follow-up (checked by lead)
```
packages/adapters/src/pi-oauth.ts:638
packages/adapters/src/pi-oauth.ts:737
packages/adapters/src/pi-oauth.ts:881
packages/adapters/src/pi-oauth.ts:914
packages/adapters/src/pi-oauth.ts:933
packages/adapters/src/pi-oauth.ts:950
packages/adapters/src/agent-session/session-models.ts:22
packages/adapters/src/agent-session/session-models.ts:102
apps/api/src/team-chat-judge.ts:6
apps/api/src/team-chat-judge.ts:238
apps/api/src/router.ts:100
apps/api/src/router.ts:716
apps/api/src/router.ts:954
```

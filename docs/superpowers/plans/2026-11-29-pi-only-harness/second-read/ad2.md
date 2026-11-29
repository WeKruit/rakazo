# Second read ad2: 16 adapters files, every line read (10,000 LOC)

Code: rakazo 853a66a, packages/adapters/src. Classes: OWN harness, (b) instruction text, (c) recruiting tool or guardrail, (d) ordinary product code. No edits, no runs.

## Totals (lines)
| Class | LOC |
|---|---|
| OWN harness | 1,837 |
| (b) instruction text | 0 as own files (about 12 steering lines sit inside OWN/c files, listed in flags) |
| (c) tool / guardrail | 1,401 |
| (d) product code | 6,762 |
| (a) Pi/Workloop as is | 0 |
| total | 10,000 |

## Table
| File | LOC | Class split | Flags |
|---|---|---|---|
| context-selection.ts | 633 | OWN 633 | Own context assembly beside Pi compaction (used pi-runtime.ts:1179, runtime-context.ts:251,400). STEER text :193,:246,:308,:324 ("Retry the same request with limit 1", "Never repeat writes", "inspect original evidence before claiming"). :257 regex over JSON key names (not human text, fine). Older exchanges dropped by window :500-520 with only a count returned. |
| teaching-session.ts | 644 | OWN 644 | Recording/draft/saved state machine in code (P9): status flips :197-248, expiry. Real skill draft = SKILL.md. Idempotence windows bounded (see new #4). |
| child-bots.ts | 772 | OWN 205 (spawnBot, ensureSpawnInput, archiveSpawnedBot :36-166,:189-256), d 567 | confirm_name checkpoint :36-47,:221-243 refuses on a typed string for an internal action (not an outside send). Error text "Refusing to archive". archiveBot/destroyBot are lifecycle (d) but reimplement run cancel (new #1, #2). |
| schedule-tools.ts | 771 | OWN 355 (:1-380 tool wrappers, timing parse, assertScheduleRun), d 416 | assertScheduleRun :352-377 refuses on run.status !== "running" (checkpoint on state, also :632,:647). MIN_ROUTINE_INTERVAL :163,:168 fixed cap (error shown, fine). Update enqueue after commit, no rollback :666 (new #3). |
| bot-secrets.ts | 712 | c 712 (isolation guardrail) | STEER :577,:674 "Use request_secret to save it first", :121 "Remove it and save it under another name". Regex :130 over the model's shell command picks which secrets export (new #5). take:100 caps, explicit error at save :468. |
| installed-connectors.ts | 605 | c 605 | Silent catch :226 (whole install hidden on any error); silent 100-op cap :491-493; operations without operationId silently skipped :438 (new #6, #7). |
| profile-photo.ts | 84 | c 84 | Photo that fails fetch/decode silently dropped :73-77 (initials show; count returned). Host/path regex on a URL, not human text. |
| serenity-client.ts | 595 | d 595 | One MCP connect+terminate per verb :300-340; silent trims of provenance :447 and recalled facts :577,:581 and recall limit clamp to 50 :411 (new #8). |
| daytona-sandbox.ts | 634 | d 634 | :66 stderr is set to stdout (result.result) for setup commands. |
| e2b-sandbox.ts | 717 | d 717 | Regex over vendor error text :78-80 (not human text). |
| docker-sandbox.ts | 692 | d 692 | exec failure returns only "exec failed: <status>" :212. Regexes over supervisor error text :167,:269,:319 (not human text). |
| railway-sandbox.ts | 566 | d 566 | Chrome .deb downloaded unpinned at prepare :562. Any workspace file over 64 MB aborts the whole export :316 (error, not silent). |
| computer-workspace.ts | 687 | d 687 | 20 s (:214) and 10 s (child-bots.ts:637) cleanup budgets; setup script failure only logged :133,:138 (recorded in log, ok). |
| scripted-runtime.ts | 568 | d 568 | Test fake runtime in prod bundle, keyword matching over prompt text in inferScript decides the scripted turn. Selected by env agentRuntime (apps/api/src/app.ts:446). Test code, not live P9. |
| composio-emulator.ts | 731 | d 731 | Test emulator exported from index.ts. Default owner/repo literal :288,:479. |
| google-calendar-emulator.ts | 589 | d 589 | Test emulator; other people's calendars read as free by design (:suggest_time). |

## New vs first reader
First reader (14-adapters-rest, A45/A46/A48) had context-selection, teaching-session, child-bots as OWN whole files at S evidence and the rest as S. Differences and additions, all read at R:
1. **child-bots.ts is not 772 OWN.** Only about 205 lines are harness (spawn/archive-own-child); 567 are bot lifecycle (archive, hard delete, workspace cleanup). Verdict for the 567: KEEP as product code.
2. **archiveBot :258-325 and destroyBot :341-440 skip part of the shared cancel path.** They set runs cancelled directly (:284-290, :359-362) instead of db cancel-runs.ts cancelRunsInTransaction (:84-103, which also cancels attempts and tasks) and endThreadWorkInTransaction (:110-150, which also cancels work_estimate effects and sets cloudAgent.cancelRequested). Scenario: archive a bot while its cloud agent runs: the agent keeps polling and running; attempts stay "running". destroyBot never updates tasks or attempts (rows then deleted by cascade, so only archive leaves stale rows).
3. **schedule-tools.ts updateRoutine: the DB row is committed in the transaction, then jobs.enqueue runs outside it (:666, :727 for shared copies).** If enqueue throws, the routine shows the new time but no wakeup job exists and the tool call errors. create (:225-250, enqueue :238) rolls back correctly; update does not. Cancel by name :302-330 uses findFirst without order, so two same-name reminders cancel an arbitrary one.
4. **teaching-session.ts :349-385 idempotence windows**: findSkillDraftMessage (:349) looks at the last 100 bot messages, hasSkillDraftCreatedEvent (:372) takes 50 events with no orderBy. A retried finalize on a thread past those windows can post a second draft card. Low likelihood.
5. **bot-secrets.ts :129-132** exports a command-variable credential only if the shell command text names `$NAME`. Scenario: `bash run.sh` where run.sh reads $API_KEY: variable not exported, script sees it empty, no message says why. Intended minimisation, but a silent behaviour.
6. **installed-connectors.ts :226** swallows every discovery error (bad config, unreachable server, auth failure): the tools just vanish with no record (P11). Same file :491-493 stops importing OpenAPI operations at 100 silently, and :437 skips operations lacking operationId silently.
7. **installed-connectors.ts :131-136 resolveCall calls authorizedTools, which runs listRemoteMcpTools against every installed MCP server (4 in parallel)** on each call that uses resolveCall (executor.ts:3529,3612,3671). MCP clients cache the list until list_changed.
8. **serenity-client.ts** trims the saved provenance to 500 chars silently (:447) and recalled facts to 10,000 chars (:577); the caller is not told the write or read was shortened (P11). Each verb opens and closes an MCP session (:300-340), no retry.
9. daytona-sandbox.ts:66 stderr duplicates stdout for setup commands (a failure shows its stdout as stderr). railway-sandbox.ts:562 installs Chrome from an unpinned URL at runtime.
10. composio-emulator.ts:288,479 hold a personal GitHub handle as a default in shipped source.
Agreed with first reader: context-selection STEER lines, teaching-session OWN, schedule-tools.ts:352-377 state gate, bot-secrets :577/:674 text.
Guardrails confirmed intact: bot-secrets scoping by userId+spaceId+botId everywhere (data isolation); installed-connectors queries by space+user and per-request private-endpoint standing (:62-70); no supplier names or send confirmations here.

## Not verified
None for the lines in these 16 files. Two statements rest on code outside my files that I opened only for the single cited lines: cancel-runs.ts:84-150 (read) and executor.ts:3529 (read). Whether `deferTools` (lazy-tool-catalog.ts) caches discovery between turns was not read, so finding 7 is limited to the resolveCall paths named.

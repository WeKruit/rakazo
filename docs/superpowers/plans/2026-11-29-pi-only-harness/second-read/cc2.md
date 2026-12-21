# cc2 second read: core (25 files, 9,500 lines, every line opened)

Code: rakazo working tree (origin/stage 853a66a + c935238). Method per BRIEF.md. Read in full: all 25 paths of list-cc2.txt. Extra greps (read-only) only to settle caller/dead-code questions. Pi 0.87.1 `harness/skills.js` opened for the skill rows. Splits are sums of line ranges (about +/-5 lines per file).

## 1. Totals (lines)
| Class | Lines |
|---|---|
| OWN harness (run status mirror, card state, approval engine, skill parser/picker, history rendering) | 1,395 |
| (b) instruction text / model-read text | 632 |
| (c) recruiting logic + 4 guardrails | 1,982 |
| (d) ordinary product code | 5,491 |
| Total | 9,500 |

## 2. Per file
| file | LOC | OWN / b / c / d | flags |
|---|---|---|---|
| core/plot/plot-spec.ts | 787 | 0 / 370 / 0 / 417 | (b) PLOT_TOOL_GUIDE 698-787 + CHART_CATALOG 416-696 are model-read tool content; non-recruiting tool; validation errors tell the model what to do (:175,:181,:228) |
| core/thread-reducer.ts | 760 | 296 / 0 / 0 / 464 | OWN: :77-140 hard-coded run/steering event-type sets, :326-557 client mirror of run.* events (Pi `watch()` snapshot replaces) |
| core/events.ts | 732 | 16 / 0 / 158 / 558 | :488-503 two streak trackers; trackToolNameStreak has no caller (dead); c = secret redaction 570-727 |
| core/compose-update.ts | 716 | 0/0/0/716 | self-host updater; :359-360 deprecated alias, no non-test caller; :16 public repo owner name hard-coded |
| core/action-approval.ts | 692 | 265 / 0 / 387 / 40 | see section 3 |
| core/recruiting-defaults.ts | 554 | 0 / 203 / 282 / 69 | see section 3 |
| core/agent-skill.ts | 538 | 484 / 0 / 0 / 54 | see section 3 |
| core/node/novnc-proxy.ts | 359 | 0/0/0/359 | screen proxy; recruiting crews disable computer tools (defaults:5-15); vendor host shim :331-359 |
| core/cron.ts | 349 | 0/0/0/349 | :243-256 skips a malformed cron silently (documented, P11 note); :16 silent 5-minute floor; own 2-minute record poll constant :336 |
| core/answerable-ask.ts | 329 | 252 / 0 / 0 / 77 | card open/closed/expired rules; :250-261 resolveAskChoice (case-insensitive label match on typed text, P9); :304-306 waitingApprovalNote is code-written text the model reads |
| core/vendor-names.ts | 323 | 0 / 0 / 316 / 7 | guardrail "no supplier names" done as regex word list on agent text; :21-33 Autumn entry is retired supplier (P10); :214 isRecruitingSpawnKey misplaced (d) |
| contracts/bot-secrets.ts | 321 | 0/0/321/0 | credential schemas; no `.describe()`; serves request_secret which recruiting crews have disabled |
| core/self-update.ts | 298 | 0/0/0/298 | :2 owner name hard-coded in URL |
| core/attachments.ts | 297 | 82 / 0 / 0 / 215 | OWN: :101-124, :143-200 how prior turns render to the model (context assembly); :150,:153,:156 UI-context strings the model reads |
| core/recruiting-overview.ts | 276 | 0/0/276/0 | Home counts (shortlisted/replied/contacted/interested), 8 s source budget marks role `incomplete` (honest, P11 ok); P5 borderline (a second head count on a screen) |
| core/recruiting-candidates.ts | 273 | 0 / 34 / 239 / 0 | :17-45 output spec sent to the search; :27 forces Simplified Chinese; :22,:44 tell the search not to look more; :74-149,:169-272 projection; :35-47 matchScoreScale (core/match-score.ts) |
| core/composer-mentions.ts | 271 | 0/0/0/271 | :46-55 regex strips @names from the draft; :117-121 code-written "Use these connectors if relevant" line |
| core/model-providers.ts | 268 | 0/0/0/268 | :120-123 DeepSeek id map and :46-53 provider list are product choices (Pi has its own model registry) |
| core/message-pages.ts | 265 | 0/0/0/265 | client paging |
| core/routine-condition.ts | 263 | 0/0/0/263 | own expression language (tokenizer+parser) for routine filters, applied to webhook payloads; own mini-DSL |
| core/node/screen-capability.ts | 235 | 0/0/0/235 | sealed screen links |
| core/speech-text.ts | 231 | 0/0/0/231 | :221-231 yes/no word lists decide an ask answer from a voice transcript (P9); :163-195 narrateTool has no caller (dead) |
| core/teach-playbook.ts | 219 | 0 / 25 / 0 / 194 | :38-41,:201-218 code-written "do not send / stop and ask the user" text; :70 regex on typed text |
| core/computer-updates.ts | 141 | 0/0/0/141 | client poll loop 1.5 s / 15 s :24-62 (Dev standard 2 says live updates, not polling) |
| contracts/agent-secret-name.ts | 3 | 0/0/3/0 | one regex |

## 3. Detail for the three big mixed files

**action-approval.ts (OWN 265 / c 387 / d 40).**
OWN: :5-44 exempt/required built-in name lists; :144-221 unattended-safe list, 90-verb regex `MUTATING_CONNECTOR_PATTERN` (:175), `connectorToolRequiresApproval`, `toolRequiresApproval`; :272-283; :395-444 rule matching; :489-566 `resolveActionApprovalDetail`, `planActionGate`, `applyJudgeDecision` (auto-review judge); :41-45 RETIRED_APPROVAL_KINDS (P10, still read at db/events.ts:944 and executor.ts:2389).
c (KEEP): :45-143 official send endpoints and send lists; :285-393 external-text refusal + unattended memory guard; :446-487 owner block/hide; :567-692 approval card shapes.
Flags:
- :29-39 and :40 require a card for tools that are not outside sends: `delete_bot`, `archive_bot`, `forget_secret`, `allow_computer_site`, `cloud_agent_*`, `create_space`, `destination.write` (P17 says internal actions run without approval). Scenario: agent calls `archive_bot`; a card blocks the run.
- :203-208 default is "ask" for any connector tool whose name does not match get/list/search/find/read. Scenario: an unassigned connector tool `pause_x`, `import_x`, `sync_x` (none are in the 90-verb list) falls through to ask. Native internal writes escape only through `verifiedInternalWrite` (executor.ts:4292, :4447) and the name list :105-116.
- :291-292 `EXTERNAL_TEXT_TRIGGER_REFUSAL` and :347 are code-written text ("a human must review and send it"). The refusal itself is a trigger-type checkpoint; a recruiter writing from a Slack/chat channel (`messaging`, run-triggers.ts:13) can never send, even through a card.
- :405,:409 regex on tool names inside `categoryMatches` (names, not human text; a second name list beside :175).
- :56-70 Composio operation names (Composio is "optional" per AGENTS.md) and :93-99 Cal.com booking tools hard-coded.
- :134 calendar endpoint string duplicated in recruiting-defaults.ts:163.

**recruiting-defaults.ts (b 203 / c 282 / d 69).**
b: :134-161 shared prompt + :187-295 four agent instructions + :363-524 nine skills + account-wide instructions.
c: :5-58 tool/skill scope tables, :60-73, :163-179, :298-361 `recruitingAgentScope` (Claude Code `tools:` style, matches the reference), :526-554 retired-skill name handling.
Flags (instruction text vs principles):
- :153 "say in the closing line how many you left out and why" = second head count (P5); "leave out only people who clearly miss a must or whom the search graded not fitting" contradicts P16 (misses are listed last and marked) and has Kruit choose who a round shows (P2/P3 verdict).
- :388 "effort low" for the first ten, "ask each for a full run's worth", :389 "run one more differently worded set silently", :404 "never ask a run for only the number still missing": tells the search how to search (P1). :372 big-tech level table (L3-L7, E3-E7, SDE I-III), :369 "up to eight peers", "in or near the role's city": fixed lists inside a skill (P4).
- :442-445 fixed email shapes (three emails on days 0/4/9, 120-170 words, follow-ups at most 60), :471 "US send windows end at or after 8 PM PT", :496 "3-7 days, 3-5 thirty-minute options": fixed numbers not from the recruiter (P4).
- :392 "A card stops all work until it is answered" documents the own card checkpoint (D5 in 13-db).
- :124-132 `unfilledPlaceholder` regex on the agent's own email text; used as a zod refine that rejects the send tool arguments (mcp-connector.ts:499,506; instantly-native-writes.ts:54). Checkpoint on text, not a send confirmation. Scenario: a body quoting a literal `{{...}}` is refused.
- :79-81 `creditEstimateNote` has no caller (dead) and hard-codes credit numbers; :306-312 `recruitingBotKey` still matches legacy crews by bot name; :140 prompt still lists Autumn as a supplier to hide.

**agent-skill.ts (OWN 484 / d 54).** Header :1-4 says listing and invocation are Pi's; the parser, picker and requirement logic are still own.
- NEW BUG, :410-411: any indented line that is not a nested key or list item throws "Unexpected indented frontmatter line". A SKILL.md with a wrapped `description:` (plain or quoted scalar continued on the next line, valid YAML, accepted by Pi's `yaml.parse`, skills.js:2,:273-275) is rejected here. VERIFIED both sides.
- :146-148,:164-166 limits 80/2000 vs Pi 64/1024 (skills.js:4-5): a skill saved here can fail Pi (already in 13-db X4).
- :112,:182-193 `/Name` or `Use skill: Name` regex on the person's prompt picks a skill; :196-212 `@Name` regex in routine prompts (P9).
- :33-105 own `requires:` frontmatter (not in the Agent Skills spec; spec field is `allowed-tools`).
- :429-455 nested maps flatten deeper levels (`nestedLine` trimmed of all indent), so `metadata:` with a map inside a map is mis-parsed.

## 4. New vs first reader (13-db-core-line-by-line.md, 13b)
Both earlier reports only listed these files as "scanned". New or different:
1. agent-skill.ts:410-411 multi-line scalar rejection (above); first reader only noted the limits.
2. action-approval.ts:29-40 approval cards for internal actions (`delete_bot`, `archive_bot`, `create_space`, ...) and :203-208 default-ask; first reader counted the file as OWN 291 but did not name P17 conflicts.
3. recruiting-defaults.ts:153 (P5 second count, P16/P2 conflict), :388-389 and :404 (P1), :27 in recruiting-candidates.ts forces Chinese output (contradicts :140 language rule and P4).
4. core/match-score.ts:35-44 (used by recruiting-candidates.ts:241-244): the page's scale is guessed. Scenario: a weak page whose every plain score is 5-10 on a 0-100 scale shows as 50-100 (scale chosen "10"). It exists to compensate the prompt line :42 ("never use 0-10"); P2 own-scoring adjacency and Dev standard 7. `providerStatus` match/miss/unclear (:227-234) is a third grade vocabulary beside the judge's four levels.
5. Dead code (no non-test caller, grep of apps+packages): `RECRUITING_CANDIDATE_OUTPUT_INSTRUCTIONS` and `RECRUITING_CANDIDATE_PROFILE_COLUMNS` (recruiting-candidates.ts:17-45, 29 lines, retired output spec), `creditEstimateNote` (defaults:79), `trackToolNameStreak` (events.ts:501), `narrateTool` (speech-text.ts:163-195), `COMPOSE_MANUAL_UPGRADE_COMMANDS` (compose-update.ts:360), Autumn entry (vendor-names.ts:21-33). First reader had only `RETIRED_APPROVAL_KINDS`, `recruiting_grade`, `PlannedPeopleSearches`.
6. P9: speech-text.ts:221-231 `spokenDecision` (yes/no word lists, ten words) feeds the answer of an ask card (apps/web/src/shared/call-session-engine.ts:352). It sends "yes", which approval cards do not accept (db/events.ts:1031 needs "allow"), so it cannot approve a send, but it is a word list on human speech deciding the card answer.
7. routine-condition.ts: an own expression language (tokenizer+parser, `matches` regex) running on webhook payloads; AGENTS.md "no business DSL" is about playbooks, but it is a second mini-engine beside graphile crontab/Pi.
8. computer-updates.ts:24-62 and cron.ts:336: client/server polling intervals where Dev standard 2 asks for live updates.
9. Public-repo hygiene: compose-update.ts:16 and self-update.ts:2 hard-code an individual's GitHub owner name (AGENTS.md: no identifying names in public content).
10. attachments.ts:143-200 is the place that decides how history is shown to the model (cards, answers, "approval card waiting"); first reader did not list it in context assembly (X1-X6). Pi session entries replace it.
11. events.ts:182 RESPONSE_STREAMING_STORAGE_KEY and :196-232 hide streamed text client-side; fine (d).
Agreed with first reader: thread-reducer OWN 232 (I count 296 with the event sets), action-approval A1, answerable-ask D5/D6, vendor-names as guardrail.

## 5. Contracts `.describe()` check
`contracts/bot-secrets.ts` and `agent-secret-name.ts` contain no `.describe()` and no model-steering text. Error strings :143,:145,:196-197,:240,:282 are validation messages (facts).

## 6. Not verified
None for the 25 files. Two scope notes, not gaps:
- `verifiedInternalWrite` (executor.ts:4292-4350, adapters scope) was read only to settle flag 2 on action-approval.ts; its full behaviour belongs to the adapters readers.
- LOC splits inside mixed files are range sums; the exact ranges are in section 3.

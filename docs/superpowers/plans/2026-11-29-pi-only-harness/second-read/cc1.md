# cc1 second read: contracts + core (8 files, 9,500 lines)

Read in full, every line (Read tool, no skipping): contracts recruiting.ts 2907, domain.ts 1697, rpc.ts 1582, events.ts 992, index.ts 35; core live-work.ts 1041, node/desktop-runtime.ts 822, markdown-plain.ts 424. rakazo 853a66a. Splits per file are by range (each range read; boundaries rounded to ~5 lines).

Classes: (a) OWN harness, (b) instruction text the model reads, (c) recruiting logic/guardrail, (d) ordinary product.

## Totals (lines)
| (a) OWN | (b) text | (c) recruiting/guardrail | (d) product | total |
|---|---|---|---|---|
| 1,982 | 57 | 2,745 | 4,716 | 9,500 |

## Per file
| file | LOC | a / b / c / d | flags |
|---|---|---|---|
| contracts/recruiting.ts | 2907 | 270 / 30 / 2350 / 257 | F1-F9 |
| contracts/domain.ts | 1697 | 212 / 0 / 24 / 1461 | F10 |
| contracts/rpc.ts | 1582 | 200 / 0 / 221 / 1161 | F11 |
| contracts/events.ts | 992 | 450 / 15 / 150 / 377 | F12 |
| contracts/index.ts | 35 | 0 / 0 / 0 / 35 | none (barrel) |
| core/live-work.ts | 1041 | 850 / 12 / 0 / 179 | F13 |
| core/node/desktop-runtime.ts | 822 | 0 / 0 / 0 / 822 | F14 |
| core/markdown-plain.ts | 424 | 0 / 0 / 0 / 424 | F15 |

(a) in recruiting.ts = source-ref provenance 44-100, 502-560; research task/action/observation/read-artifact state 330-363, 392-500 (code tracks provider-task delivery state, P9). (a) in domain.ts = run/thread snapshot 1149-1223, memory docs 723-743, scratchpad 576-595, taught skills 597-653, model backups 1321-1343, cache caps 1274-1289. (a) in live-work.ts = tool-to-activity map + work-session fold 6-851 (rebuilds what Pi tool_start/tool_end/watch events give).

## Flags (file:line)
Contracts, schema texts that steer the model (b):
- recruiting.ts:55-57, 97-99 ("Copy native anchors and read metadata exactly"), 205, 209-211 ("Leave empty: the server cites..."), 234-236, 753, 810-812 (how to classify fit), 954-956, 1079-1081 (group headings, with example phrases), 1088-1090 (how to fill `asked`). events.ts:324-328, 337-338 ("one question mark; recommendation follows as a statement").
- recruiting.ts:1073 Zod error message to the model: "Replace each repeat with another saved person's exact candidateKey" (code-written next step).

P2 / P10 (retired grade still alive):
- F1 recruiting.ts:1007-1058: `RecruitingGradeRowSchema` keeps `match_score` int 0-100 and a second grade vocabulary `match_tier` Strong/Promising/Partial/Uncertain plus `met/not_met/unknown`; comment says "nothing writes one any more", but db recruiting.ts:4496, :5544, :5711 still read `save_grades` (discoveryCount). 1014-1026 `GradeEducation` transform rewrites model output ("fr 11-21", case-by-case compensation).

P5 / P9 (counts, state in code):
- F2 recruiting.ts:1305-1310 `counts {sourceRows,candidates,identifiedCandidates,shortlisted}`, 1290 `discoveryCount`, 1388-1393 `counts` + `replied`: several head counts in tool/RPC output (contract side of 13b rows).
- F3 recruiting.ts:1082-1090 + 1073 + 340-341: `asked` N is recorded by the model, then "the server works out where the request started ... returns stillMissing": code derives request progress (P9). Round size const `RECRUITING_CALIBRATION_ROUND_SIZE=10` hard-coded in the schema `.max(10)` (1067): a calibration round with more than ten is refused.
- F4 recruiting.ts:2881-2901 + rpc.ts:872-877 (`approveCalibrationRound`, comment "the role moves on to finding more people"): approvedAt is a stage record the code manages (db recruiting.ts:9144-9152 writes it).

Input-tolerance patches (Dev standard 7, case by case):
- F5 recruiting.ts:1466-1488: `resolve.limit`, `resolve.roleId`, `roles.query` accepted and ignored, each with a staging incident date; 1442 comment "a larger ask reads the first 50" but schema `limit` max is 100 (1443), 200 (1448) and adapters recruiting-candidates-tool.ts:292, :348 clamp with `Math.min(..., 50)`: silent cap, no record (P11).
- F6 recruiting.ts:2649-2658 `ReminderCandidateKey`: regex rewrites keys, strips retired `autumn:` prefix, turns any `x:y` into `sourced:x:y` (compensates a model mistake; P10 Autumn leftover). events.ts:883-886 keeps `autumn` in a regex for stored rows (db handles both at recruiting.ts:9314-9319).

P9 (regex on human-written text):
- F7 recruiting.ts:1857-1864: regex on a provider email body (`[truncated — use get_email ...]`) decides `snippet: true` and edits the body.
- F8 live-work.ts:217 (F13): regex over the recruiter's query/title decides whether a step detail is shown.

Dead/retired (P10):
- recruiting.ts:243-247 preprocess drops legacy `confirmation` field; events.ts:90, 331, 856-858, 936 `recruiting.searches.planned` event + `PlannedPeopleSearchesSchema` (core thread-reducer.ts:133 still lists it); recruiting.ts:1007-1058 (F1).
- F9 recruiting.ts:44-100, 530-560 + events.ts:848-854: provenance of a source (`readState/readAt/quote/selection`, `reader: "web_fetch"`): the schema refuses a source when unread has a quote, or read has no quote/selection (82-90, 535-558). This is a checkpoint on information, used by db C1/C5 (first reader REPLACE/DELETE); contract side not listed by them.

Other:
- F10 domain.ts:1226-1235 silent defaults (4096 output tokens, 32768 context) for compatible connections; domain.ts:331-341 `normalizeCreateBotProfile` silently slices description to instructions length (P11 minor). domain.ts:597-609, rpc.ts:1129-1156 taught-skill system beside Agent Skills (rpc.ts:1157 comment admits Pi already reads SKILL.md).
- F11 rpc.ts:920-930 `workEstimate` (own ETA), :1019-1054 own memory RPC, :1087-1111 scratchpad todo: harness duplicates. rpc.ts:461 `networkBlip` test-only endpoint is in the production contract; checked: gated by owner + `faultInjection` env (apps/api router.ts:1657-1659), so ok.
- F12 events.ts:30-94 run lifecycle event types (`run.requeued/steering.claimed/checkpointed/waiting_input`), :464-539 ask-card state (`status/answeredInChat/answer`), :618-666 progress/steps blocks, :896-972 payload schemas + EVENT_FORMAT_VERSION golden: own run/card layer (first reader D11/R11). :341-352 `AskUserInputSchema`: 2-4 options matches Claude AskUserQuestion (code.claude.com agent-sdk user-input, fetched: 1-4 questions, 2-4 options); extra caps ours: question <=240, option <=80 chars refuse a card. Typed free text as answer = Claude's "Other"; ours also accepts it (answeredInChat) so no divergence on that.
- F13 live-work.ts: 189 hard-coded connector prefixes `mcp|instantly|cal` (supplier names, internal only); 171 stale "Mcp  autumn  research" comment (P10); 362 `WORK_SESSION_CONTINUE_MS=15s` heuristic decides whether a later run joins the same turn (code derives stage/turn, P9); 788-799 `workStageKind` derives stage from bot name/spawnKey ("sourcer/outreach/scheduling": fixed specialist list); 1030-1041 `retryMessageText/continueMessageText`: code-written text ("Continue where you left off.", "Try again") sent as the recruiter's own message that the model reads as the recruiter's words and as a next step (Dev std 7, P9); only two languages. 1017-1028 language picked from the structured uiLocale: fine.
- F14 desktop-runtime.ts: computer-use sandbox shell generator (screens, ports, Chrome profile lifecycle, flock with 120 s waits). Not recruiting and not Pi/Workloop; per the 13:29 decision it is neither owned domain nor guardrail: verdict KEEP only if computer use stays a product feature, else DELETE. Timeouts exit non-zero with stderr text (recorded, not silent).
- F15 markdown-plain.ts: hand-rolled Markdown stripper (regex on agent text, but only for preview/notification text, decides nothing); 4,096-char source cap is silent by design for previews. A markdown library would replace 424 lines (reuse standard).

## New vs first reader
First reader read contracts only by declaration list + 17 `.describe` texts and marked recruiting.ts/domain.ts/rpc.ts "scanned" and events.ts partial; live-work.ts "all (1041) REPLACE" with no line flags; desktop-runtime/markdown-plain "(d) scanned". New here:
- F1 (retired grade vocabulary + 0-100 score still in contract and still read by db counts), F3, F4, F5 (incl. silent clamp 100/200 -> 50), F6, F7, F9 (contract side of provenance checkpoint), 1073 error text, `asked`/`stillMissing`.
- live-work.ts: F8 (217), 362, 788-799, 1030-1041, 171, 189.
- events.ts:90, 936 extra retired-event refs; 883-886 autumn regex.
- Describe texts: first reader's list (55, 97, 205, 209, 234, 753, 810, 954, 1079, 1088, events 326/337) confirmed; no further `.describe(` exists in these files (grep-checked: ten in recruiting.ts, two in events.ts).
- LOC: first reader gave contracts OWN 149 (events only); this read puts OWN in contracts at 1,132 (270+212+200+450) because domain.ts/rpc.ts run/memory/scratchpad/skill surfaces and recruiting.ts task-state schemas are harness-shaped.
- Confirmed, not new: counts (13b rows), P10 leftovers at events.ts:331/856.

## Not verified
None by code reading. Two items rest on another auditor's files and were only cross-checked by grep: db recruiting.ts:4496/5544/5711 use of `save_grades` (grep line hits only, not read in context by me), and adapters recruiting-candidates-tool.ts:292/348 clamp (grep hit lines only). To settle both: read those ranges (read-only); no staging query needed.

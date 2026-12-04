# Second read ad3: adapters + adapter-kit (22 files, every line read)

Code read: rakazo 853a66a working tree. Method: BRIEF.md classes and the 13:55 addendum. First reader: 14-adapters-rest-line-by-line.md (rows A35-A37, A43, A44 and the swept-"d" list). All 9,998 lines below were opened in full in this session; no "S" level.

## Totals (lines)

| Class | LOC |
|---|---|
| OWN harness | 2,651 |
| (c) recruiting tool / guardrail | 748 (contact-lookup 428; pi-usage spend/usage accounting 285; reconciler profile sweep 35) |
| (a) Graphile/Pi used as is | 60 |
| (b) instruction text | 0 |
| (d) ordinary product code | 6,539 |
| total | 9,998 |

## Files

| File | LOC | Class split | Flags |
|---|---|---|---|
| runtime-context.ts | 473 | OWN 473 | own context assembly/compaction beside Pi; :47 and :163 text tells model to "read original"/"use read_history"; :79-86 `original()` matches history by string equality of human text; module-level `projections`/`sharedCacheTracker` (:17,:20) are per-process |
| job-reconciler.ts | 465 | OWN 430, c 35 | own leader election (:60-143) beside Graphile; :226-227 duplicated `if (stopped) return`; child-job sweep marks returned even when the return failed (:350-365); cap-held DMs re-enqueued every 30 s |
| stuck-work.ts | 378 | OWN 378 | 4 h notify / 24 h expire of runs; no Workloop wait timeout used |
| work-estimate.ts | 402 | OWN 402 | fixed N=100 (:376), own people count (:121,:188-195), swallowed errors (:53,:54,:75,:310), notes injected into tool results (:324,:349,:394,:400) |
| agent-connections.ts | 429 | OWN 429 | second bot-to-bot path across Spaces beside delegate_work; refusals :251 (hop cap), :281 (source run not active) |
| wakeup.ts | 541 | OWN 155, a 60, d 326 | `keepExistingMode` reads graphile `_private_jobs` (:68-96); own supervise/53300 restart (:205-245); InMemoryJobQueue 255 lines is test double in src |
| pi-usage.ts | 509 | c 285, OWN 224 | spend reservation via observer (c); own timing/log/retrieval-kind; `maxRetries: 0` when observer set (:333) |
| messaging-delivery.ts | 496 | OWN 130, d 366 | :210 regex on peer bot name over message text decides wake; claim-before-send (:337) |
| interfaces.ts | 522 | OWN 30, d 492 | `ExecutionRunner` (:388) has no implementation or caller; AutoReviewProvider (:519-522) goes with A36; AgentRuntime/ModelProvider are own boundary over Pi |
| contact-lookup.ts | 428 | c 428 | `next_step` text (:246,:251); supplier names in result (`provider: "fullenrich"/...`) |
| computer-browser.ts | 218 | d 218 | :18 text "Use computer_act ... instead" + `fallback: "computer_act"` |
| remote-mcp.ts | 515 | d 515 | silent caps :23,:54 |
| graphql-connectors.ts | 549 | d 549 | silent 100-operation cap :237 |
| pipedream-connector.ts | 526 | d 526 | silent 100 pages/5,000 apps cap (loadApps) |
| mcp-transport.ts | 473 | d 473 | clean; gateway retry limited to repeatable methods (matches idempotence rule) |
| home.ts | 482 | d 482 | `expectedRevision` accepted and ignored (:61,:69,:220) |
| model-selection.ts | 495 | d 495 | clean |
| pi-openai-compatible-provider.ts | 491 | d 491 | clean |
| favicon.ts | 445 | d 445 | clean |
| linux-desktop.ts | 395 | d 395 | clean |
| infisical-secret-store.ts | 386 | d 386 | clean |
| third-party-connector-emulator.ts | 380 | d 380 | test emulator shipped in src |

## Flags by type (file:line)

- Checkpoint refusing on information: agent-connections.ts:251, :281, :256 ("connection is no longer approved"); no outside-send confirmation involved (these are internal bot messages).
- Regex/word list on human text (P9): messaging-delivery.ts:210 (bot name in a candidate/group message decides whether the peer agent wakes).
- Code-written text telling the model what to do: runtime-context.ts:47, :163; contact-lookup.ts:246, :251; computer-browser.ts:18; work-estimate.ts:324, :394 (facts, but "the agent reports progress" logic lives in `waitWithCountdown`, :301-326, which caps the model's own wait).
- Second people counts (P5): work-estimate.ts:188-195 (`reachedTarget` counts saved candidates by role and ends the countdown at saved+N, a separate head count); :376 uses `WORK_DEFAULT_PEOPLE`.
- Own scoring/weights (P2): none in these files.
- Fixed lists (P4): contact-lookup.ts providers fixed and ordered (:47,:125-141), tool-logic not recruiter-word; computer-browser none.
- Dead code (P10): interfaces.ts:388 `ExecutionRunner`; job-reconciler.ts:226-227; third-party-connector-emulator.ts in src.
- Silent caps without record (P11): remote-mcp.ts:23/:54 (tools past 250 dropped, no marker); graphql-connectors.ts:237 (operations past 100 dropped, install returns only a count); pipedream-connector.ts loadApps (5,000); messaging-delivery.ts:337,:353-360 (`failed` rows without a user-visible record); home.ts copyDir `.catch(() => [])/null` skips unreadable files silently.

## New vs first reader

1. work-estimate.ts:376 passes fixed `WORK_DEFAULT_PEOPLE` (100, core/work-estimate.ts:21) as the people count for every search, and :121,:192 end the countdown at saved+100. Scenario: recruiter asks for 10; the countdown and note say a 100-person search, and `finishReached` only closes the estimate when 100 more candidates are saved. First reader only said DELETE.
2. job-reconciler.ts:350-365: `returnChildJob(...).catch(log)` is followed by an unconditional `botOutcomeReturnedAt = now`, so a failed return is recorded as returned and never retried. Scenario: worker DB hiccup during the sweep, the parent agent never hears its child ended.
3. messaging-delivery.ts:337 claims the row `sent` before calling the provider; a worker killed mid-send leaves it `sent` forever (the comment at :428 admits no reconciler reclaims outbox rows). At-most-once with no record of the loss.
4. job-reconciler.ts:325-330,:397 + messaging-delivery.ts:375: a Sendblue DM held by the 140 cap goes back to `pending` with `nextAttemptAt` null, so the reconciler finds it "due" and enqueues messaging.deliver every 30 s until the owner replies.
5. messaging-delivery.ts:210 regex on peer name (P9) over human text; first reader did not list this file.
6. runtime-context.ts: cache-aware projection state (`projections`, `sharedCacheTracker`) is module-memory, so which messages a run sees depends on which worker process picks it up; a second worker re-derives a different prefix. First reader had only the :163 steer.
7. contact-lookup.ts: tool result carries supplier names (`provider: "fullenrich" | "contactout" | "leadmagic"`, lookups[].provider) and `next_step` instructions; guardrail "no supplier names" depends on the model not echoing them.
8. home.ts / AgentHomeStore.commit(expectedRevision): legacy Local and Replicated stores ignore it (`finishWrite` `_expectedRevision`); only AuthoritativeAgentHomeStore checks. Two concurrent exports of one bot home on a legacy store: last write wins. Needs staging read: which homes still have a non-authoritative revision (query the bot-home revision rows).
9. Silent caps in remote-mcp, graphql-connectors, pipedream-connector (see flags); ExecutionRunner dead interface.
10. computer-browser.ts:18 steer and `fallback: "computer_act"` field is code choosing the model's next tool.

Verdicts (aligned with first reader, plus new): KEEP wakeup.ts publisher/runner (drop keepExistingMode private-table read, use jobKeyMode + attempt check via public API; delete InMemoryJobQueue from src); DELETE stuck-work, work-estimate, runtime-context (replace with Workloop wait timeout and Pi compaction); REPLACE job-reconciler with Graphile job keys + session lease sweep, keep only profile-projection sweep (c); REPLACE agent-connections with delegate_work; KEEP contact-lookup but drop `next_step` text and supplier names from model-visible result.

## Not verified

None in code. One item needs a staging read: "which agent homes are still on a legacy (non-authoritative) store": read-only query on the bot-home revision pointer rows (home-revisions / `agent-homes/<key>/current`) comparing revision prefix with `authoritativeRevision()` in home-authoritative-store.ts:125. Settles row 8's real impact; the code behaviour itself is verified.

## Lead note
Finding 2 (child-job sweep marks failed return as returned) is already fixed by #1940 (stage dd872a19): runs.botOutcomeReturnedAt and the run-based sweep are deleted; child_jobs end only in the transaction that writes the return and wakes the parent.

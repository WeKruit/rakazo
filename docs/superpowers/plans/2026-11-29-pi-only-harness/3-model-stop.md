# Model calls and stop inside one conversation: behaviour vs harness

Code read: rakazo 853a66a (read only; nothing run). The live conversation path is the Pi harness session (`agent-session/*`). `cutoverToSessions` moved every run onto it. The old `PiAgentRuntime.run` in `pi-runtime.ts` is called only by `auto-review.ts:298` and `reply-suggestion.ts:78`.

References:
- Pi 0.87.1 source in `packages/adapters/node_modules/@earendil-works/`:
  - pi-agent-core `harness/config.js:2` (DEFAULT_RETRY_POLICY);
  - `harness/runtime/drive/{generation,response,recovery,tools,retry}.js`;
  - `harness/runtime/lane.js:761-866` (requestOperationAbort);
  - `harness/execution/{tools,effect-gate}.js`;
  - pi-ai `utils/retry.js`, `utils/provider-retry.js`, `api/transform-messages.js:159-165`, `api/anthropic-messages.js:390-395`.
- Anthropic API errors, fetched today: https://platform.claude.com/docs/en/api/errors (retries; 529; "The SDK doesn't retry an error in a stream").
- Claude Code docs, fetched today:
  - errors / automatic retries: https://code.claude.com/docs/en/errors;
  - fallback model chains: https://code.claude.com/docs/en/model-config;
  - Agent SDK loop, result subtypes and budget headroom: https://code.claude.com/docs/en/agent-sdk/agent-loop;
  - interrupt(): https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode;
  - TS options (maxTurns, fallbackModel, interrupt, maxBudgetUsd): https://code.claude.com/docs/en/agent-sdk/typescript.
- OpenAI Agents SDK (python), fetched today:
  - running agents (max_turns, MaxTurnsExceeded, error handlers): https://openai.github.io/openai-agents-python/running_agents/;
  - models (runner-managed retries, timeouts, "never retried once streamed output started"): https://openai.github.io/openai-agents-python/models/.
- Workloop PRD: cited through the layer-1 audit (`1-loop-queue-stop-priority.md`); not re-read.

Rows already in other audits are not repeated: hand-off row 8 (stop across children), duplicate class 1 (`openRunTurn` picks the model again) and class 2 (clocks). Layer-1 rows 15–17 and 45–52 describe the old run path. Rows below restate one of them only where the session path re-creates the behaviour.

## Paths that match (one line each, with reference)

- **One generation, abortable.** Each step streams through `lane.models.streamSimple` with the drive gate's signal. Pi `drive/generation.js:117-125`. Same as Claude SDK `abortController`.
- **Durable retry wait, with a "retrying" status.** Pi `response.js:193-203` persists `assistant.retry_wait`, and `retry_scheduled` becomes a `phase: "retrying"` progress line (`run-projection.ts:593`). Claude Code shows "Retrying in Ns · attempt x/y" (errors page).
- **Context overflow.** Pi compacts once, then retries (`response.js:111-160`). We keep Pi's defaults (`session-config.ts:45`, SESSION_COMPACTION). Claude SDK compacts automatically (agent-loop).
- **The model never sees an errored or aborted assistant message.** pi-ai `transform-messages.js:165` drops them from the next request. Our session path does not re-add them.
- **Crash recovery mid-stream.** Pi `recovery.js` settles an orphaned request from its committed frames, with "external outcome is unknown". A pending non-replayable tool gets INTERRUPTION_MARKER (`tools.js:7`). We set `replay: "never"` on every non-read-only tool (`harness-tools.ts:14-20`). This matches Pi and Workloop 1.11 (resume from storage).
- **Stop names one operation.** A Stop input carries `runId` (`cancel-runs.ts:46-83`). The owner calls `lane.requestAbort(current.id)`. A stop for a run the lane is not running ends only that row (`session-host.ts:426-441`, `endStaleRun`). Pi `lane.js:851`. Claude SDK `interrupt()` keeps the session open.
- **The in-flight model stream is cut at once on Stop.** Pi `effect-gate.js` signalAbort reaches the request signal.
- **A cancelled tool that had not started** gets "Tool execution was cancelled before completion." (Pi `tools.js:96-101`, `:337-341`). Claude Code records an interrupted tool use the same way.
- **Usage rows.** Each Pi usage row becomes one `usage_records` row, priced from the catalog (`run-projection.ts:985-999`, `pi-usage.ts:29`). Claude SDK carries `total_cost_usd`/`usage` on every result.
- **Deploy drain.** A 20 s quiesce, then release. The run resumes on the next owner through `lane.resume` (`session-host.ts:35-41`, `:684-702`). Workloop 1.11 Quiesce.

## Divergences

| # | Path | Ours (file:line + what it does) | Harness (source + what it does) | Class | Status |
|---|---|---|---|---|---|
| 1 | Stream timeouts on the live path | `harness-models.ts:47-51` streams with `target.models.streamSimple` directly. `session-host.ts:498-499` passes no `streamOptions`, and `buildSessionConfig` never sets any. The first-event, idle and total watchdog (`reliableModelStream`, `pi-runtime.ts:3122-3210`: 30 s, 120 s, 240 s, written after the staging 11-16 4-minute hang) runs only on the old run path. The silence watch is gone. A provider stream that goes silent after its headers therefore holds the lane until the 120-minute run clock (`guardrails.ts`). | OpenAI Agents SDK: `ModelSettings.timeout` "covers the complete attempt", and the stream is cancelled with `ModelTimeoutError`. Claude Code retries "stalled stream" failures that arrive before output (errors page). pi-ai applies `timeoutMs` only when the caller passes it (`anthropic-messages.js:390`). | A | VERIFIED |
| 2 | Same-model retry budget | `retriesSameModel: false` (`harness-models.ts:46`) turns off our 2/8/20 s and 5/15/30/60 s schedules and the `retry-after` parsing (`pi-runtime.ts:154-157`, `:2397`, `:2742-2757`). Pi's default policy is then the only retry: 3 retries at 1, 2 and 4 s, about 7 s in total (`config.js:2`, `retry.js` retryDelayMs, `boundary.js:10`). Provider-level retry is 0 (`provider-retry.js`, `maxRetries ?? 0`), so a `retry-after` header is never honoured. After that the run ends `failed`, and nothing retries it later. | Anthropic: the SDK waits as `retry-after` says, otherwise backs off exponentially from 0.5 to 8 s. Claude Code retries transient failures "up to 10 times with exponential backoff". | A | VERIFIED |
| 3 | When a backup model is used | On the first retryable error the delegate switches to the next backup, before any same-model retry (`pi-runtime.ts:2706-2727`). The test is our own classifier, `isRetryableProviderUnavailable` (`:2416-2462`). It counts 429 rate limits and "quota" as reasons to switch. That classifier also differs from Pi's `isRetryableAssistantError` (`pi-ai utils/retry.js:175`), which treats quota as never retryable. | Claude Code: overload, unavailability or a non-retryable server error switches model. "Authentication, billing, rate-limit, request-size, and transport errors … never trigger a switch; those follow their normal retry." | A | VERIFIED |
| 4 | How long a backup stays in use | `active`, `attempted` and `nextIndex` live in the `createAccountModels` closure (`harness-models.ts:34-45`). That config is built once per session ownership (`session-driver.ts:154`, `config ??=`). Once a lane switches, it stays on the backup for every later turn until the lease is released. A backup that was tried is never tried again in that ownership, and the lane never returns to the primary. | Claude Code: "The switch lasts for the current turn only, so your next message tries the primary model first again." | A | VERIFIED |
| 5 | Partial and errored output posted as a reply | `postReply` (`run-projection.ts:820-833`) posts every assistant `message_end` that has text and never checks `stopReason`. This covers: (a) a stream that errors after some text, which Pi then retries (`response.js:193`) — the recruiter gets the fragment as a normal reply and then the full answer; (b) Pi's crash-recovery "interrupted" message (`recovery.js`, `recovery: true`); (c) an aborted message on Stop. The model never sees any of these (row "Paths that match"), so the transcript the recruiter sees and the one the model sees differ. | Claude Code keeps completed blocks and continues. It does not re-run after output has started, "because that could execute the same tool calls twice". OpenAI Agents SDK: "Streamed runs are not retried once output has started". Workloop 2.9: partial text is saved marked `interrupted` (layer-1 row 52). | B | VERIFIED |
| 6 | Run-failure text shown to the recruiter | `endRun` writes `error = event.error.message` (`run-projection.ts:879`) raw, as `run.failed` `{error}`. Reply blocks are redacted for vendors and secrets; this text is not. It reaches the thread through `runFailureError` (`core/events.ts:237`, `thread-reducer.ts:509`, `thread-target.ts:689`), up to 300 characters of provider text. | Claude SDK puts the error in the result for the developer. Our P13 forbids supplier names in front of a recruiter. | B | VERIFIED (code); how it renders INFERRED |
| 7 | Cost and time limit on the session path | `installGuardrails` (`guardrails.ts:57-127`) calls `lane.requestAbort` on the `usage` event once the run passes $5 or 120 minutes. The run ends `cancelled`. Any tool batch that response planned is cancelled. `recordRunLimit` (`tool-gate.ts:111-133`) posts a bot message written by code: "…Nothing after this point was started. Tell me to continue…". The message is outside the Pi session, so the model never sees it. The limits are code constants (`core/run-state.ts:121-122`). | Claude SDK `maxBudgetUsd`: the response that reaches the cap "still completes"; the loop ends with `error_max_budget_usd`, and the session can be resumed. OpenAI: `MaxTurnsExceeded`, or an error handler returns a controlled final output that is saved to history. | C | VERIFIED (layer-1 rows 16–17 found the same on the old path) |
| 8 | No max-turns or loop limit on the session path | `tool-loop.ts` (six identical calls) is imported only by its test. The session path has no turn cap; only the $5/120-minute clock in row 7 stops a loop. | Claude SDK `maxTurns` → `error_max_turns`. OpenAI `max_turns` → `MaxTurnsExceeded`. Pi has none. | C | VERIFIED |
| 9 | Routine and per-run model pin | `routine-input.ts:24-29` and `session-cutover.ts:93-100` write `payload.modelPin`. Nothing in `session-host`, `session-load` or `session-driver` reads it, so a routine's chosen model and thinking level are ignored. | Pi `lane.setModel` applies from the next generation. Claude SDK can change the model mid-session (configuration page, linked from streaming-vs-single-mode). | A | VERIFIED (grep: writers only) |
| 10 | Model setting changed mid-session | `config ??=` (`session-driver.ts:154`). `syncLaneConfiguration` runs only when the harness opens (`session-host.ts:504`). A change in Settings applies only after the 30 s idle release or a new owner. | Pi `lane.setModel` and Claude SDK `setModel()` apply on the next request. | A | VERIFIED (code) |
| 11 | An in-flight tool on Stop: its signal | Executor tools get no abort signal from Pi. `executeTool(...)` takes none (`session-tools.ts:701`). Their abort is `runAbortController` (`executor.ts:1636-1639`), which fires only at `run_end` (`run-turns.ts:179`). Pi's per-call signal only starts `untilStopped`'s 10 s grace (`pi-runtime.ts:3288-3318`). So after Stop a send, search or browser step runs on unaware for 10 s and is then abandoned. It is aborted mid-flight after the run ends. | Pi passes the gate signal to `execute` (`execution/tools.js:57-66`) and waits for the tool to settle (`drive/tools.js:278`). Claude Code's interrupt stops the running tool. | D | VERIFIED |
| 12 | An abandoned tool: what the model reads | When the grace runs out, the call rejects with the signal reason. Pi turns that into the error result "Abort requested" (`execution/tools.js:68-72`), so the model reads a plain failure. The send may still complete afterwards; only the external-effect row stays `executing`. | Pi's own marker for this case is INTERRUPTION_MARKER, "…the external outcome is unknown" (`drive/tools.js:7`). Workloop 2.9: a dangling call gets `cancelled` as a fact. | D | VERIFIED |
| 13 | Messages sent before Stop | `deliverInput` stop takes the pending steers and follow-ups out with `requestAbort` and moves them with `lane.nextRun` (`session-host.ts:436-439`). It then sets `parked = true` (`:592`), and `drainInbox` skips them (`:605`). The recruiter's unanswered message waits until they type again. | Claude SDK `interrupt()`: "Messages you sent before the interrupt that Claude hadn't read yet still reach Claude once the interrupted response ends." Pi `requestAbort` returns them to the caller (`lane.js:799-826`). | D | VERIFIED |
| 14 | What the model knows after Stop | The "X stopped the assistant" line is a `system` message in the database (`thread-target.ts:1265-1300`), not a Pi session entry. The aborted assistant message is dropped from context (`transform-messages.js:165`). After a stop while text was streaming, the next turn has no sign of a stop or of the cut-off answer. | Claude Code writes the interrupt into the transcript, so the model sees it. Workloop 2.5: "<person> stopped <agent>." is a transcript fact. | D | INFERRED (Claude Code transcript wording not fetched) |
| 15 | Stop and the UI | The web clears run state as soon as `threads.stop` returns (`useShellAgentActions.ts:170-200`). The lane is still `aborting` (`lane.js:1444`) and may take 10 s or more (row 11), then post a partial reply (row 5). Sandbox teardown in `stopThreadRuns` covers only unowned runs (`ids = cancelled`, `thread-target.ts:1226-1260`). Session runs depend on the executor's run-end path. | Claude SDK `interrupt()` resolves with a receipt, and the response ends with an `error_during_execution` result. The UI is idle when the result arrives. | D | INFERRED |
| 16 | Usage of failed attempts | When a stream throws, `finishWithThrownError` writes zero usage (`pi-runtime.ts:2590-2600`). Pi recovery writes ZERO_USAGE (`recovery.js:4`). The cost guardrail adds Pi's `cost.total` (`guardrails.ts:119`), while the record re-prices from the catalog. That makes two cost sources. A model without catalog rates (for example openai-compatible) counts $0 toward the limit. | Claude SDK: one `total_cost_usd`, and the guidance to leave budget headroom. | C | INFERRED |

## Classes (one change each)

### A. The session's model provider: adopt Pi's retry and stream options; fallback per turn
- Every row it fixes: 1, 2, 3, 4, 9, 10.
- The one change:
  1. Give `AgentHarness.create` an explicit `retry` policy and `streamOptions`. Use `timeoutMs`, `maxRetries` and `maxRetryDelayMs` for pi-ai's provider-level `retryProviderRequest` (it honours `retry-after`). Use a longer agent `RetryPolicy` (for example 6–10 attempts, base 2 s, cap 60 s, as Claude Code does).
  2. Move the stream watchdog (`codexStreamIdleWatchdog`) into the delegate's `stream`, so the live path gets the first-event and idle bounds.
  3. Make the backup chain per turn. Reset `active`, `attempted` and `nextIndex` on `turn_start`/`run_start`.
  4. Switch to a backup only on overload, unavailability or a 5xx after Pi's same-model retries are used up. Use Pi's `isRetryableAssistantError` instead of our own classifier; rate limit, quota and auth never switch.
  5. Read `modelPin` and Settings changes with `lane.setModel` at input delivery.
- Harness mechanism: Pi `RetryPolicy` plus pi-ai `retryProviderRequest`/`timeoutMs` (config.js, provider-retry.js); Claude Code fallback model chains (per turn, which errors). OpenAI `ModelSettings.timeout` for attempt timeouts.
- Deletes: `isRetryableProviderUnavailable`, `isProviderRateLimited`, `providerRetryAfterMs`, `MODEL_*_RETRY_DELAYS_MS` and the `retriesSameModel` branch in `fallbackAwareModelStream`. Then delete the whole old `PiAgentRuntime.run` path once auto-review and reply suggestion run as session lanes or as plain `streamSimple` calls. That is most of `pi-runtime.ts` (3,323 lines).
- Risk: longer retries keep a turn open longer, but the recruiter sees "retrying". A per-turn reset costs one failed primary call per turn during an outage.
- Files: `agent-session/harness-models.ts`, `agent-session/session-config.ts`, `agent-session/session-host.ts` (create options, setModel at delivery), `agent-session/session-driver.ts`, `pi-runtime.ts`, `pi-runtime-limits.ts`.

### B. Project only settled replies; keep provider error text internal
- Every row it fixes: 5, 6.
- The one change, in the projection:
  1. `postReply` posts a message only when its `stopReason` is `stop`, `toolUse` or `length`.
  2. An `error`/`aborted` message with text is kept as a reply only when the run ends on it. It is then marked interrupted, as Workloop 2.9 does. A message Pi is about to retry stays transient progress, which the retry's reply replaces.
  3. `endRun` writes a fixed failure code to `run.failed`, such as `model_unavailable` or `timeout`. The raw error stays in the log and run row only, redacted.
- Harness mechanism: Claude Code "keeps what Claude completed" and OpenAI "no replay after output started". Pi transform-messages already treats these messages as not part of the conversation.
- Deletes: nothing big; it removes the duplicate partial-then-full replies.
- Risk: low. Turn-end text the model wrote in an errored turn is still shown, marked interrupted.
- Files: `agent-session/run-projection.ts`, `core/events.ts` (`runFailureError`).

### C. Limits end the run as a limit result, not a code-written reply
- Every row it fixes: 7, 8, 16.
- The one change:
  1. The guardrail lets the current response and its tool batch finish. It then requests the abort at the next boundary: Pi `before_request` or `turn_end`, not the `usage` event.
  2. The run ends with a structured `stopKind`, `cost`, `time` or `turns`, that the model reads on its next input as a fact ("previous run ended: cost limit"). Nothing tells it what to do or say.
  3. Delete `runBudgetStopText`'s instruction sentence and `recordRunLimit`'s bot message. Take the limits from project memory or deployment settings (P19).
  4. Add a turn cap only if evals show loops. Otherwise delete `tool-loop.ts`.
  5. Price once: guardrail and record use the same catalog price.
- Harness mechanism: Claude SDK `maxBudgetUsd`/`maxTurns` result subtypes and "Budget headroom". OpenAI `error_handlers["max_turns"]`.
- Deletes: `runBudgetStopText`, the `recordRunLimit` message, `tool-loop.ts` and its test.
- Risk: spend can pass the cap by one response (documented by Anthropic). P6 "find N keeps going" still needs the limit to be high enough or resumable. Decide with the maintainer (P12).
- Files: `agent-session/guardrails.ts`, `agent-session/tool-gate.ts`, `core/run-state.ts`, `tool-loop.ts`.

### D. Stop is one Pi abort, carried to the tools and recorded as facts
- Every row it fixes: 11, 12, 13, 14, 15.
- The one change:
  1. Pass Pi's per-call `context.abortSignal` into `executeTool`, so the executor's tool sees Stop at once. `runAbortController` then follows that signal, not `run_end`.
  2. Keep the 10 s grace. When it runs out, return Pi's interrupted outcome, "external outcome is unknown", instead of a rejection.
  3. On Stop, return the removed steers to the lane as its next run, as the Claude SDK does, instead of parking them.
  4. Append the stop as a session entry: the "<person> stopped <agent>" fact, through Pi `lane.nextRun` or a custom entry, so the model reads it.
  5. The web keeps "stopping" until `run.cancelled` arrives.
- Harness mechanism: Pi effect gate and `drive/tools.js` interruption marker; Claude SDK `interrupt()` ("messages … still reach Claude"); Workloop 2.5/2.9.
- Deletes: `untilStopped`'s reject path, the `parked` flag, and the optimistic clear in `useShellAgentActions.ts`. The dead exports `STEERING_ACK` and `EARLIER_STEERING` (`executor.ts:1060-1064`) go with it.
- Risk: a send tool must treat abort before its provider call as "not sent" and after it as "unknown". Check each send connector. Do not cut an accepted Instantly or Gmail call. The stop entry needs one eval (P21).
- Files: `agent-session/session-tools.ts`, `agent-session/session-host.ts`, `agent-session/run-turns.ts`, `executor.ts` (only the `openRunTurn` signal lines 1630–1640; class 1 of the duplicates audit edits the same function, so coordinate), `pi-runtime.ts` (`untilStopped`), `apps/web/src/features/chat/useShellAgentActions.ts`, `apps/api/src/thread-target.ts` (sandbox teardown for owned runs).

## Kept on purpose
- Only outside sends keep a confirmation (P17). A Stop does not undo an approved send that has already been accepted. Row 12 changes only what the model is told.
- A backup model is used only when the account configured one, and only with that account's own key (`pi-runtime.ts:2631-2634`, P20). Class A keeps that.
- Spend limits exist (P19). Class C changes how a limit ends a run, not whether limits exist. The maintainer decides the numbers.
- Stop also cancels a parked card (`waiting_input`). Layer-1 row 54 noted this as arguably better than Workloop; it is not re-reported.
- Supplier names stay hidden from recruiters (P13). That is why row 6 is a divergence, even though harnesses show provider errors.

# Tools and approvals: behaviour vs harness

Code read: rakazo 853a66a (read only; nothing run). References:
- Pi 0.87.1 source: `packages/adapters/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js` (executeToolCalls, prepareToolCall, finalizeExecutedToolCall), `dist/harness/runtime/drive/tools.js`, `dist/harness/execution/tools.js` (finalizeToolCall), `dist/harness/agent-harness.d.ts` (HookMap before_tool/after_tool), `README.md` "Error Handling" (:496-510) and terminate (:510).
- Anthropic tool use: platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls ("Handling errors with is_error"; the warning to keep untrusted content in `tool_result` blocks, not user text).
- Claude Code: code.claude.com/docs/en/hooks (PreToolUse deny: "blocks the tool call, and shows Claude the reason"); code.claude.com/docs/en/agent-sdk/user-input (canUseTool pauses execution; allow runs the tool; deny message is what Claude sees; AskUserQuestion answers go back as the tool's `answers`).
- OpenAI Agents JS: openai.github.io/openai-agents-js/guides/human-in-the-loop (needsApproval: the call does not execute, run pauses at end of turn with `interruptions`, `state.approve/reject`, resume from state, `reject({message})` is the text sent back for that call); guides/tools (`errorFunction` turns a thrown error into a model-visible result; the fetched summary of the default was unclear, so I do not rely on it).
- The card-answer plan `docs/superpowers/plans/2026-11-29-card-answer-is-tool-result.md` and #1903/#1931/#1932/#1937 (git log), LESSONS.md 11-29 entries.
- Not re-reported: rows in `3-tools-skills.md` (rule-7 tool texts #29/#62-#78, catalog wrappers #16), `duplicate-mechanisms-20261129.md` (class 2 clocks incl. the 90 s record deadline), `handoff-session-behaviour-20261129.md` (mirrored asks, delegate_work).

## Paths that match (one line each, with reference)

- Card answer as the paused call's result: `agent-session/session-host.ts:273-336` `cardAnswerPrompt` moves the tip to the call's assistant entry (`lane.navigateTree`) and re-accepts the batch with the placeholder replaced, same `toolCallId`. Matches Claude Code AskUserQuestion/permission result and OpenAI approve/reject+resume, adapted to Pi (no durable pending call). VERIFIED.
- Approved approval runs the tool on resume and its real result is the call's result: `executor.ts:9187-9420` `approvedCalls`, `run-turns.ts:146` `approvedCall`, re-checked by `binding.check` (`executor.ts:9212`). Matches OpenAI `state.approve` (tool executes on resume) and Claude Code allow. VERIFIED.
- Deny is a result, not a note: `session-host.ts:312-318` `{approved:false, answer, ran:false}`. Matches OpenAI `reject({message})`, Claude Code deny message. VERIFIED.
- A message typed while a card waits answers it: `session-host.ts:344-375` `messageAnswersCards` (approval -> not approved with the words). Matches Claude Code "No, and tell Claude what to do differently" (per the plan's reading; I did not re-fetch that page) and AskUserQuestion free text. VERIFIED (code), reference INFERRED.
- A press the paused call can no longer take reaches the agent as words, and a stale approval is never replayed: `apps/api/src/router.ts:3262-3304`, `core/answerable-ask.ts` `closedAskAnswer`, `db/closed-asks.ts`. Matches P17 (no reused approval) and Claude Code streaming input. VERIFIED.
- Opening a role is a question (ask_user), not an approval (#1937, `core/action-approval.ts` new_role removed). Matches the rule "only outside sends keep a confirmation". VERIFIED.
- before_tool checks as Pi `before_tool` block: `agent-session/tool-gate.ts:62-103`, `guardrails.ts:93-101`; Pi turns `block.reason` into an `isError: true` result (`agent-loop.js:499-517`). Matches Claude Code PreToolUse deny-with-reason. VERIFIED.
- Card tools end the run through Pi `terminate` (`guardrails.ts:102-104`, `approval-effect.ts:161-177`). Matches Pi README:510. VERIFIED (but see D5 for mixed batches).
- Replay policy: read-only builtins `replay:"safe"`, all else `"never"`, so a crashed effect becomes Pi's interruption result (`harness-tools.ts:13-20`, Pi `drive/tools.js:7,104,330-344`). Matches Pi. VERIFIED.
- Tool search adds the found tool to the lane's active tools; called by its own name next step (`agent-session/tool-search.ts:47-55`). Matches Claude Code ToolSearch and Pi `setActiveTools`; supersedes 3-tools-skills #16 for the session path. VERIFIED.
- Parallel tool calls: no tool sets `executionMode`, so Pi runs a batch in parallel and returns results in source order in one message (`agent-loop.js:417-461`, `drive/tools.js:runParallel`). Matches Anthropic parallel tool use. VERIFIED.
- Truncated assistant output (`stopReason: "length"`) fails every call with an error result (Pi `agent-loop.js:161-165`); not overridden by us. VERIFIED.
- Large results: clipped at 12,000 chars with the full text stored and a pointer appended (`pi-runtime-limits.ts:171-205`, `session-tools.ts:732-745`). Same idea as Claude Code saving large tool output to a file with its path. Reference INFERRED (not fetched).
- `ai-consent` (contracts/core/apps/api/mobile) is the product's data-sharing disclosure before AI processing, not an agent card; out of the question/approval rule. VERIFIED.

## Divergences

| # | Path | Ours (file:line + what it does) | Harness (source + what it does) | Class | Status |
|---|---|---|---|---|---|
| 1 | Returned errors | Most failures are returned, not thrown: `return { error: ... }` (68 in executor.ts, 28 memory-tools, 19 ticket-tools, 17 skill-tools, 16 delegate-work, ...) and MCP results with `isError: true` are serialized as JSON text (`session-tools.ts:726-745`). Pi marks a result `isError` only when `execute` throws, so all of these reach the model as `isError: false`. `run-projection.ts:127-131` reads them back only for audit. | Pi README:496-510 "Throw an error when a tool fails. Do not return error messages as content"; thrown -> `isError: true` (`agent-loop.js:557-566`). Anthropic: "send a tool_result block with is_error set to true". Pi harness `after_tool` may set `isError` (`execution/tools.js:93`). | A | VERIFIED |
| 2 | One refusal, two error flags | The owner's block rule refuses in `tool-gate.ts:72-81` (Pi block, `isError: true`) and again in `executor.ts:4485-4499` (`{error: BLOCKED_TOOL_REFUSAL}`, `isError: false`). An approved call's result gets `isError` from `toolResultError` (`run-turns.ts:39-50`) but the same result from a live call gets `false`. | Pi: one flag per result, from throw/block/after_tool. | A | VERIFIED |
| 3 | Stale approval outcome in a user message | When the tip no longer holds the approval's placeholder, an allowed approval still runs and its tool output is appended as text to a user-role message (`session-host.ts:287-300`). Tool output (provider/email text) then sits in user text. | Anthropic handle-tool-calls warning: keep untrusted content inside `tool_result` blocks rather than plain user text. OpenAI: the approved call's output is that call's result. | B | VERIFIED |
| 4 | Approval pressed while another run is live | `deliverInput` steers the press as words (`session-host.ts:399-404`) while `answerRunInput` has already set the effect `approved` (`db/events.ts:1031-1039`). Every approved effect of the thread on an ended run is moved to the next run and sent in its setup (`executor.ts:2353-2365`, `9224-9420`); its outcome goes into `approvedCalls`, which only `cardAnswerPrompt` reads, so a run started by an ordinary message or wake sends it and the model never sees the result. | OpenAI: the approved item executes when that `RunState` resumes, and its output is that call's result. Claude Code: allow runs the tool inside the waiting call. | B | INFERRED (race window; code read, not reproduced) |
| 5 | Card in a mixed batch | `terminate` ends the run only when every call in the batch terminates (Pi `agent-loop.js:463-465`, `tool-placement.js:138`). A card called beside another tool leaves the run going with "Waiting for the user's answer." / "Waiting for approval." in context; the model can talk past it or ask again; the later answer then takes the stale path (row 3, or words). `host.pausePending` (`session-tools.ts:628,649,675`) is set but nothing in the session path reads it (`run-turns.ts:220`). | OpenAI: with any pending approval the run "pauses at the end of that turn" whatever else ran. Claude Code: AskUserQuestion/canUseTool holds that call until answered. | B | VERIFIED (code); impact INFERRED |
| 6 | mcp_approval card | `mcp_register` with assignToSelf posts an `mcp_approval` block and returns at once with `next_step: "The user must approve it..."` (`executor.ts:2991-3030`); the decision is painted by `apps/api/src/mcp-approval.ts:154-188` and never reaches the agent as anything. | Claude Code/OpenAI: an approval is the paused call; its decision is that call's result. | B | VERIFIED |
| 7 | Connect card refused after a typed message | `requestConnectionTool` returns `{error: connectAnswerFirst(...)}` when the recruiter typed mid-run, instead of showing the card (`executor.ts:2639-2652`, `9956`): our code blocks a step on conversation state. | Pi delivers steers into the loop and leaves the next step to the model; Claude Code: streaming input is information. P8 "our own control code blocking a step". | C | VERIFIED |
| 8 | Same-kind auto-deny | `requestApproval` auto-denies a new approval of a kind the person denied earlier "this turn" (`executor.ts:5493-5508`, `approval-effect.ts:370-422`). With every card answer now a new run, the run-scoped lookup can no longer match: a leftover of the pre-#1903 design. | Claude Code: deny message only; "don't ask again" is the user's explicit rule. OpenAI: `alwaysReject` is the user's explicit choice. | C | VERIFIED (code), dead-ness INFERRED |
| 9 | Replay-queue refusal | Model-time "Approved request X must be replayed before Y." (`executor.ts:4064-4072`) and the FIFO queue it guards (`approval-effect.ts:20-44`). The plan's step 4 removed the model re-call path, and setup drains the queue (`executor.ts:9224`). | OpenAI: the model is never asked to call an approved tool again. P10 no leftovers. | C | INFERRED (unreachable after setup drains) |
| 10 | Tool results that say what to do (approval path only) | `ask_user` validation throws "...Add two to four short options ... and ask again; never ask in plain text instead." (`session-tools.ts:634-637`); CRM approval preconditions "Read the candidate with list_crm_candidates ... before requesting approval." (`executor.ts:5641-5646`); `mcp_register` `next_step` (`executor.ts:3024-3029`); connect placeholder "Waiting for your answer on the original question." (`approval-effect.ts:170-177`) on a connect card. | Dev standard 7 (facts only). Anthropic's doc recommends instructive errors; the project rule overrides (see Kept). | D | VERIFIED |
| 11 | Mail-reply approval result | An approved reply's call result is a fixed status sentence (`mail-reply.ts:311-323`, `executor.ts:9412-9415`), plus `openQuestionsAnsweredNote` prose, not the send tool's own result like every other approval (`approvedOutcome`). | OpenAI/Claude Code: the approved tool's own output is the result. | B | VERIFIED |
| 12 | Approvals beyond outside sends | Default approval also covers internal or destructive builtins (`delete_bot`, `archive_bot`, `secret_request`, `forget_secret`, `allow_computer_site`, `cloud_agent_*`, `destination.write`, `create_space`: `action-approval.ts:28-40`) and any third-party connector tool whose name is not a read (`connectorToolRequiresApproval`, `:203-208`). Recruiting records (native CRM, Instantly drafts) are exempt (`executor.ts:4404-4432`). | Claude Code default mode also asks for writes, so this matches the harness; it diverges from the project rule "only outside sends keep a confirmation" (P17). | E | VERIFIED; needs a maintainer call |

## Classes (one change each)

### A. A failed tool call is an error result (rows 1, 2)
- Change: one Pi `after_tool` handler in `agent-session/guardrails.ts` that returns `{ isError: true }` when `toolResultError(event.details)` (already in `run-projection.ts:132`) finds `{error}` or MCP `isError: true`. Delete the executor's second owner-block check (`executor.ts:4485-4499`), since `before_tool` already blocks; `approvedCallOutcome` keeps the same rule, so both paths read alike.
- Mechanism: Pi harness `after_tool` patch `isError` (`execution/tools.js:93`); Pi README "Error Handling"; Anthropic `is_error`.
- Deletes: the duplicate block check, and the audit-only error reading becomes the real flag.
- Risk: low. The model sees the same text with an error flag. Providers may phrase errored results differently; play the card-heavy journeys once. Some `{error}` results are "not shown, already waiting" facts (`request-connection.ts:154-170`) that should keep `isError: false`. Return them as plain facts (`status`), not `error`.
- Files: `agent-session/guardrails.ts`, `agent-session/run-projection.ts` (export only), `executor.ts:4485-4499`.

### B. Every card decision is that call's result, exactly once (rows 3, 4, 5, 6, 11)
- Change:
  1. A batch that holds a card call terminates as a whole. `after_tool` returns `terminate: true` for every call whose assistant message also holds a card call; the lane entry is readable by `toolCallId`. This matches OpenAI "pause at end of turn".
  2. The stale path (tip moved on) never runs an approved send. The press becomes the person's words (as `closedAskAnswer` already does), and the approval stays unspent. Run setup moves and replays an approved effect only when the run's own input is that card's `cardAnswer` (key it by effect id from the input payload, not "every approved effect of the thread").
  3. `mcp_register`'s approval becomes the paused-call card (`approvalPausedToolResult`), so its decision is the call's result.
  4. The mail-reply approval's result is the reply tool's own result.
- Mechanism: OpenAI Agents SDK interruptions + `RunState` resume; Claude Code canUseTool; Pi `terminate` + session tree.
- Deletes: the outcome-into-user-text branch (`session-host.ts:287-300`), the thread-wide effect move (`executor.ts:2353-2365`), and the `mcp_approval` block kind with its painter (`apps/api/src/mcp-approval.ts`, web card), if the maintainer agrees.
- Risk: medium. It touches the send path (P17). Needs `pnpm sim:branch` on deny-then-change, stop-after-approve, template-then-send, schedule-interview and did-you-really-send, plus a Postgres test that a send approved from a stale card is not sent by an unrelated run.
- Files: `agent-session/session-host.ts`, `agent-session/guardrails.ts`, `executor.ts` (setup 2353-2420, 9187-9420, 2991-3030), `apps/api/src/mcp-approval.ts`. This overlaps the card-answer thread's files: coordinate with it.

### C. Remove code checkpoints left from the re-call design (rows 7, 8, 9)
- Change: delete `connectAnswerFirst` and its branch, so a typed message is a steer and the card shows. Delete `deniedEarlierThisTurn`/`DENIED_THIS_TURN_RESULT` and the replay-queue refusal. `createApprovedEffectReplayQueue` reduces to the setup loop's iteration.
- Mechanism: Pi steering (`lane.steer`) and Claude Code streaming input: messages are information, not gates.
- Deletes: about 80 lines in `executor.ts`, `approval-effect.ts:20-44, 370-422`, and their tests.
- Risk: low to medium. The gate-398accae case ("草稿还在吗" under a connect card) must be replayed; the fix belongs in the instruction/skill, per Dev standard 4, with an eval.
- Files: `executor.ts` (2639-2652, 4064-4080, 5493-5508, 9956), `approval-effect.ts`.

### D. Facts-only texts on the approval path (row 10)
- Change: the `ask_user` schema error states only what failed ("options: 1 given, 2-4 required"); CRM preconditions state the missing proof ("no candidate read in this run"); `mcp_register` returns `{server_id, card: "shown"}`; the connect placeholder reads "Connect card shown." Move how-to into the tool descriptions or skill.
- Mechanism: Dev standard 7; 3-tools-skills class 3 already owns the rest. Merge into that PR.
- Risk: low; eval on card journeys.
- Files: `agent-session/session-tools.ts`, `executor.ts`, `approval-effect.ts`.

### E. Which actions keep a confirmation (row 12): maintainer decision, not a code fix
- Option: keep confirmation only for outside sends (email, invite, campaign activation, Instantly lead enrolment into an active campaign) and for owner `require_approval` rules. Make destructive internal builtins a `ask_user` question, or keep them as Claude-Code-style permissions.
- Files: `core/action-approval.ts` only. Report first (P12).

## Kept on purpose

- Outside sends (Gmail send/reply/forward, Instantly reply/activation/lead enrolment, calendar writes, Cal.com bookings, sender confirm) need a one-time confirmation with no "always allow" (`action-approval.ts:48-71, 223-270`): P17, AGENTS "Require the user's exact decision before sending".
- Memory/skill writes by an unattended run after it read outside text: refused, or confirmed on the recruiter's card (`action-approval.ts:346-420`, user's choice 11-27).
- Runs opened by external text (messaging) may draft but never send (`EXTERNAL_TEXT_TRIGGER_REFUSAL`): prompt-injection guard; one-time decision must come from the person.
- Owner `block`/`hide`/`require_approval`/`always_allow` rules and auto-review: AGENTS "Preserve separately configured explicit user approval rules".
- A card ends its run, and the answer starts the next run (11-28 decision, plan "Kept"), instead of Claude Code's blocking callback. Pi has no durable pending call.
- A secret card never takes chat text, and its value never enters the session (`{entered:true}`).
- Tool texts state facts only (Dev standard 7), although Anthropic's docs recommend errors that say "what Claude should try next". The project rule wins; facts such as "Rate limit; retry after 60 s" still fit both.

# A card's answer is the result of the tool call that asked

Decision (maintainer, 11-29 02:16, card 「统一，单独一个 PR」): every card is one paused tool call,
and its answer comes back as that call's result. This is one design for every card, landed in one
PR after #1898.

## What the references do

- **Claude Code `AskUserQuestion`.** The tool call blocks until the person answers. The tool result
  is the chosen option labels, or the typed "Other" text, keyed by question. No separate user
  message is added.
- **Claude Code permission prompts.** On approve, the tool runs and its real output is the tool
  result. On "No, and tell Claude what to do differently", the tool result is a rejection that
  carries the person's words.
- **OpenAI Agents SDK human-in-the-loop** (`needsApproval`, openai.github.io/openai-agents-js/guides/human-in-the-loop):
  - The run stops with `interruptions`, and the pending call has no output yet.
  - `state.approve(item)` or `state.reject(item)` then resumes the run, either with `run(agent, state)` or by passing `RunState`.
  - On approve, the tool executes and its output is the call's result. On reject, the call's output is a rejection message.
  - The model is never asked to call the tool again.
- **LangGraph `interrupt()`.** The value passed to `Command(resume=...)` becomes the return value of
  `interrupt()` inside the tool, so it becomes the tool's result.
- **Pi session tree** (`@earendil-works/pi-agent-core` 0.87.1: `AgentLane.navigateTree`, and
  `accept({kind:"prompt", prompt: AgentMessage[]})`, which accepts any non-pending message,
  including `toolResult`):
  - A session is an append-only tree.
  - Moving the tip back to an earlier entry and appending there makes a new branch.
  - The old branch stays stored but leaves the context.

Pi itself has no durable pending tool call. A tool result is written when the call returns, and a
card ends the run (`terminate`). So the card's call keeps its placeholder result ("Waiting for the
user's answer." / "Waiting for approval."). The answer then replaces that placeholder on a new
branch: the tip moves to the placeholder's parent, and the answered result is appended there with
the same `toolCallId`.

## Today (code-traced 11-29)

| Card | Answer today | Gap |
|---|---|---|
| `ask_user` choice / typed | new user input `question\nAnswer: label` (`db/events.ts` cardAnswerText) | the call's result stays "Waiting for the user's answer."; the answer is a second, differently shaped message |
| form | `Answer: {json}` text | same |
| connect | a sentence "X is connected." | same |
| secret | "The person entered it on the card." | same |
| send / booking / reply approval | executor replays the approved request before the model's first step and adds a user-role note "already ran just now" (`executor.ts` sendOutcomes, replyOutcome) | the call's result stays "Waiting for approval."; the outcome is prose in a fake user message |
| other approvals (memory save, role, …) | note "Call each listed approved request exactly once…" (`buildApprovalContinuation`); the model re-calls and the replay queue swaps in the approved arguments | the model must re-call; a different call is refused "must be replayed" |
| deny | `deniedContinuationNote` prose | same |

## After

1. **One paused-call resolution in the session host** (`agent-session/session-host.ts`):
   - A `cardAnswer` input carries a structured `result` (code reads only its structured fields).
   - The host finds the tip's tool-result batch, which is the card's run's last entries. The card's placeholder is in it.
   - The host moves the tip to the batch's parent, the assistant message with the calls. It then accepts one run whose prompt is the batch's tool results in their order, with the card's placeholder replaced by the answer. Same `toolCallId` and `toolName`.
   - When the tip no longer holds the card's call, because the conversation moved on, the answer arrives as the recruiter's words in a user message, as if typed.
2. **The answered result, by card** (JSON text in the tool result):
   - choice: `{"answer": "<label>"}`
   - typed custom answer: `{"answer": "<words>"}`
   - multiple choice: `{"answer": ["<label>", …]}`
   - form: `{"answer": {field: value}}`
   - connect: `{"connected": true|false, "app": "<name>"}`
   - secret: `{"entered": true}` (the value never enters the session)
   - approval allowed: the approved tool's own result. The tool runs once, in the answer run's setup, through the same executor path and receipt as today's send/booking/reply replay, now for every approval kind.
   - approval denied: `{"approved": false}`
3. **Approvals run before their result is placed.** For an allowed approval, the driver opens the answer run's turn (run row + executor setup) before it accepts the prompt. The setup executes the approved request and returns the outcome per effect, and the driver puts that outcome in the call's result.
4. **Removed:**
   - the "Answer:" input text
   - the executor's `notes` channel and its `before_run` hook
   - `buildApprovalContinuation`
   - `deniedContinuationNote`
   - "already ran just now" / "could not start" notes. Their facts are the call's result now.
   - the model's re-call path for approvals
5. **Kept:**
   - A card ends its run, and its answer is the next input (11-28 decision). That input is now the tool result.
   - Approval checks in `commitAnswerRunInput` (effect lock, evidence hash, reply edits, always-allow rule).
   - `cardAnswer: true` on the answer message, so lists don't show it twice.

## Tests

- **session-host:** a card answer replaces the placeholder on a new branch with the same call id, and the model's context holds one result for the call. A stale card answer arrives as a user message.
- **events.postgres:** the answer input's payload is structured. Approvals keep their checks.
- **Eval:** `pnpm sim:branch` on the card-heavy journeys (deny-then-change, stop-after-approve, template-then-send, candidate-question-memory, schedule-interview, jd-link-opens-role, did-you-really-send), compared with #1898's scores.

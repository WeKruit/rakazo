# Reply choice field: every next-step choice reaches the recruiter as a card

## Problem
A card appears only when the agent decides to call `ask_user`. On prod (12-14 to 12-16) role
replies asked 7 of 11 next-step questions in reply text ("Do you want me to pause it now?",
"Which would you like first?"). Instruction and tool-description changes did not make it
reliable (branch play 1/2; base sometimes passed too).

## Industry mechanism
- Claude Agent SDK structured outputs (`outputFormat: {type: "json_schema", schema}`):
  https://code.claude.com/docs/en/agent-sdk/structured-outputs. Claude Code adds a
  `StructuredOutput` tool; the run ends only with a validated object, re-prompting on mismatch.
- OpenAI Agents SDK `output_type`: the run loops until the final output matches the type.
- `AskUserQuestion` / `canUseTool` (https://code.claude.com/docs/en/agent-sdk/user-input) stay the
  way a question pauses a turn; the output schema guarantees the turn's end states its choice.

## Design
1. Recruiting sessions pass an output schema: `{ message: string, choice: null | { question,
   options: [{label, description?}] (2-4), multiple? } }`, both required. `choice` is null when
   no next step waits on the recruiter.
2. The driver posts `message` where it posts the final answer today, and a non-null `choice`
   through the existing held-open `ask_user` card path (same record, same answer delivery as a
   keepWorking card). NO_RESPONSE becomes `message: ""` with `choice: null`.
3. The StructuredOutput tool call is hidden from recruiter-visible steps (as the doc advises).
4. Runtime contract: one new operation field (reply schema) mapped to Claude `outputFormat` and
   OpenAI `outputType`; needs the maintainer's approval line.

## Verification
- Journey `next-step-choices-on-a-card` (capability-journeys.mjs) plus the two prod screenshots
  as stories; main vs branch, then stage x2.
- Check sessions on stage: every turn ends with one StructuredOutput call; no text-only questions.

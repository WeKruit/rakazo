# Draft shortcuts implementation plan

**Goal** Let a recruiter try an answer before sending it from an empty chat or question field.
**Architecture** Use the existing thread suggestion and the latest answerable question. Render one shared fill control in the existing React fields and keep the existing answer path.
**Spec** M1 in [the recruiting board](../../wekruit/recruiting-kanban.md).

## Review focus

Protect Chinese composition, focus traversal, pending approvals, drafts across card changes and late suggestions.
Use the [WAI button pattern](https://www.w3.org/WAI/ARIA/apg/patterns/button/) for pointer and keyboard activation. Preserve the existing in-field Tab shortcut and offer Escape to return to ordinary text entry.

## Steps

- [x] Extend thread and web tests. Check that the missing choice fallback, Space and pointer activation fail before implementation.
- [x] Reuse the latest-message checks. Require an explicit prediction and preserve the full draft. Keep form, secret, review and approval flows separate.
- [x] Wire a shared draft-only interaction into Composer and AskCard. Exercise edits, activation and dismissal, then verify the diff and record test scope on M1.

## Prediction revision

The ordering experiment exposed a gap. A recommended option may lose the conditions in its description when copied. The recruiter wants an AI prediction of their own words. Remove the positional fallback.

- [x] For ordinary recruiting conversations, leave [native SDK suggestions](https://code.claude.com/docs/en/agent-sdk/typescript#sdkpromptsuggestionmessage) disabled. After the result use one short, tool-free Pi completion. Bind the latest visible exchange to its owner, grant, run, message and spend limit. Abort on a newer turn and reject stale results.
- [x] For a question that can pause and close its session, let the same model supply an optional complete draft with its question. Omit ambiguous replies, approvals, secrets and forms. Never fill from a label.
- [x] Exercise the pinned SDK against a local protocol fixture, replay late events and reordered choices, and recheck both input fields. Report live-model latency and content quality separately from protocol checks.

### Lower-cost route and rollback

Set `RAKAZO_REPLY_SUGGESTIONS` consistently in the API and worker. A provider change requires that provider and model's current AI data-use consent in the same space. No prediction text goes into the logs.

| Value | Account requirement | Model |
|---|---|---|
| `cloudflare-workers-ai` | Worker has Pi's native `CLOUDFLARE_ACCOUNT_ID` and a Workers AI token in `CLOUDFLARE_API_KEY`. Use a scoped token. Do not use an administrative key. | `@cf/ibm-granite/granite-4.0-h-micro` |
| `openai` (default) | Connected OpenAI API model credential for the current user and space or the configured OpenAI deployment provider | `gpt-6-luna` without reasoning |
| `off` or unknown | No standalone prediction | None |

Use the Cloudflare option for the first low-cost stage trial. The [Workers AI allocation](https://developers.cloudflare.com/workers-ai/platform/pricing/) is shared, and paid accounts may incur charges above it. Do not assume it is unused. Missing credentials or timeout leave the composer empty. No cross-provider fallback. The turn has already finished before prediction. Only an ordinary visible text exchange up to 1,600 combined characters is eligible, with 80 output tokens, zero retries and a 1,500 ms abort signal. The original response, card choices and approval path stay usable with predictions off. Single-choice drafts travel in the original question, independent of the standalone provider. Revert this PR to roll back the card and shortcut changes too.

### Local checks on the cheaper producer

The focused test set passed 50/50. Local HTTP fixtures exercised both pinned Pi providers with credential and database doubles. Each returned one draft. Twelve Chromium checks covered both outputs at 390 and 900 pixels, using Tab, Space and a click with zero submissions. No hosted inference or stage verification. Synthetic replies test delivery only.

### Validation before release

Run paired real-model conversations on an isolated branch or stage with no real candidates or sends. Include the first turn, ordinary exchanges, the same question with choices reversed, uncertain preferences, delayed results, Chinese follow-up conditions and a sensitive approval. Record the number of eligible turns, suggestions shown, output latency from result to suggestion, and the fraction of shown suggestions that a recruiter could use unchanged. Compare final edits against the original constraints. Report omissions separately from wrong suggestions. Block on any wrong-thread suggestion, implicit approval, lost explicit restriction or automatic send. Compare matched sessions with prediction on and off for usage and extra time to the main reply.


Use at least 100 unseen, permitted exchanges and stratify plain chat versus cards. Include scheduling conflicts, disclosure, referral identity, messages with quoted instructions and ambiguous choices. Review both user languages. For each group, report eligible, displayed, skipped, timed out, rejected, adopted unchanged and unsafe counts. Require at least 20 displayed per group, at least 80% of displayed suggestions usable unchanged by two independent reviewers after adjudication, and zero unauthorized decisions. Report p50 and p95 to visible draft alongside deadline misses. Never drop missed deadlines from coverage. Compare model spend per unchanged draft. Disable standalone predictions if checks fail.

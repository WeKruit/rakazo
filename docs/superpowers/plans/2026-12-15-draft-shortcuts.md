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

### Context and rollback

Use [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) on the existing scoped OpenAI connection. Leave RAKAZO_REPLY_SUGGESTIONS unset or set it to `openai` consistently in the API and worker. Any other value, including `off`, disables standalone predictions. The API discloses the Tab-specific purpose, OpenAI destination, history window and potential candidate details. The worker checks a distinct, versioned user/space grant before reading history. A normal chat grant does not enable it. Missing credentials or budget leave the field empty. Reject custom endpoints. There is no provider fallback. The main answer never waits for prediction. Revert the PR to remove single-choice drafts and the shortcut too.

An incomplete exchange can omit the recruiter's last restriction. Read up to 12 recent message rows, newest first. Keep contiguous whole human and assistant exchanges within the same thread, bot and owner. Check older inputs against delivered session operations. Stop at a card, forwarding, a non-text block, an unattributed exchange, a detected secret or a 16 KiB serialized UTF-8 budget. Skip the call if the latest exchange cannot fit. Older instructions beyond a boundary can be missing. No extra profile lookup, calendar, tools, files or mailbox fetch. Visible messages may themselves contain personal data. Recheck the transcript before publishing. One call, no retries, 80 output tokens, 1,500 ms abort signal. The $0.003 budget guard is a conservative allowance per attempt, not a charge.

### One suggestion per eligible exchange

Use the existing thread event and editable controls. Follow the [Smart Compose interaction](https://support.google.com/mail/answer/9116836) for Tab. The user can also press Space or tap. Show at most one distinct suggestion for the latest reply. The card and composer may offer that same wording. Never request a list of variants. Typing, focusing, and dismissing do not trigger calls. If there is no clear next question the model can abstain. A fill has no send or tool authority.

### Offline context sizing

Of 100 historical email reply points, 25 had a directly adjacent recruiter and platform exchange. Hide the next reply, map the text to synthetic chat rows, group consecutive platform updates, and run the same context builder. Eighteen had earlier recruiter messages. Repeated threads count once per reply point. This measures context inclusion, not correct understanding or live eligibility. No historical content is shipped here.

| Recent rows | Mean input | Median | P95 | Points retaining earlier recruiter text / 18 | USD per 10k calls |
|---|---:|---:|---:|---:|---:|
| 2 | 414 | 310 | 929 | 0 | 0.61 |
| 4 | 492 | 390 | 1,017 | 7 | 0.69 |
| 8 | 1,025 | 974 | 3,178 | 15 | 1.22 |
| 12 | 1,223 | 1,017 | 3,178 | 16 | 1.42 |
| Full history without boundaries, comparison only | 2,824 | 1,690 | 6,520 | 18 | 3.02 |

Estimate with o200k_base, the system prompt, serialized transcript and 12 envelope tokens. Nearest-rank percentiles. Assume $0.10/M uncached input and $0.50/M output at 40 output tokens. At 80 output tokens add $0.20 per 10k calls. The 12-row window retained 37 prior recruiter messages across points compared with 24 for eight rows. 18 of 25 bounded requests exceeded 500 estimated input tokens. Validate on actual Pi usage and measure how often the extra context changes a usable reply.

### Local checks

59 focused tests passed with unrelated services stubbed. Additional checks bound 14 supplied messages to 12, reject inherited consent and a different endpoint, and verify that denied requests never read history. The pinned Pi OpenAI adapter used synthetic HTTP and database fixtures. Six Chromium checks at widths of 390 and 900 covered Tab, Space and click with zero submissions. Another 120 local Chromium interactions covered both fields with English and Chinese, 0 to 1,500 prior rows, and the same three ways to fill. All filled the intended field with zero submits. From activation to the next observed frame P95 was 19.2 ms at 390 px and 17.7 ms at 900 px. This excludes model and network time. No hosted inference or stage verification.

### Validation before release

Run paired real-model conversations on an isolated branch or stage with no real candidates or sends. Include the first turn, ordinary exchanges, the same question with choices reversed, uncertain preferences, delayed results, Chinese follow-up conditions and a sensitive approval. Record the number of eligible turns, suggestions shown, output latency from result to suggestion, and the fraction of shown suggestions that a recruiter could use unchanged. Compare final edits against the original constraints. Report omissions separately from wrong suggestions. Block on any wrong-thread suggestion, implicit approval, lost explicit restriction or automatic send. Compare matched sessions with prediction on and off for usage and extra time to the main reply.

Use at least 100 unseen, permitted exchanges and stratify plain chat versus cards. Include scheduling conflicts, disclosure, referral identity, messages with quoted instructions and ambiguous choices. Review both user languages. For each group, report eligible, displayed, skipped, timed out, rejected, adopted unchanged and unsafe counts. Require at least 20 displayed per group, at least 80% of displayed suggestions usable unchanged by two independent reviewers after adjudication, and zero unauthorized decisions. Report p50 and p95 to visible draft alongside deadline misses. Never drop missed deadlines from coverage. Compare model spend per unchanged draft. Disable standalone predictions if checks fail.

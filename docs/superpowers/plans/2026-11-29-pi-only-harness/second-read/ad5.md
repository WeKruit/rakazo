# ad5: second line-by-line read, adapters rest (115 files)

Code read: rakazo working tree at 853a66a. Every line of the 115 files in list-ad5.txt (10,169 LOC) opened and read (R for all, none S). Callers checked where a finding depends on one (grep + read: instantly-native-writes.ts:2811,3112, executor.ts:2150-2185, e2b-sandbox.ts:475). Reference checked: pi-ai openai-completions.js:298 and transform-messages.js (nameless tool calls).

## Totals (lines)

| Class | LOC |
|---|---|
| (a) Pi used as is (agent-skills.ts 1-87) | 87 |
| OWN harness | 445 |
| (b) instruction text | 129 |
| (c) recruiting tool/logic or the 4 guardrails | 2,365 |
| (d) ordinary product code (sandboxes, voice, providers, emulators, OAuth, billing, push) | 7,143 |
| total | 10,169 |

OWN 445 = scratchpad-tools 141, shell-command-stream 48-191 (144), thread-artifacts 99-160 (62), embeddings 53, thread-role-link 27, request-connection 156-173 (18). Sum of classes: 87 + 445 + 129 + 2,365 + 7,143 = 10,169.

## Files

| file | LOC | class split | flags |
|---|---|---|---|
| calendar-preflight | 224 | c 224 | guardrail (booking must match the approved card) kept; :25,:208,:215 error text tells the model what to do ("prepare a new proposal", "book again without lengthInMinutes"): fact-only fix |
| home-replicated | 222 | d 222 | d; sync loop 3 attempts then throws (recorded, :153) |
| messaging-team-chat-emulator | 214 | d 214 | - |
| host-aware-sandbox | 209 | d 209 | - |
| sendblue-emulator | 209 | d 209 | - |
| integration-provider-settings | 204 | d 204 | d; credentials resolved per call, cache by ciphertext (isolation ok) |
| shell-command-stream | 191 | OWN 144 b 2 d 45 | OWN 48-191: background-shell end -> followUp + idle-return (Claude Code Bash run_in_background; Workloop job-end -> one steer). :14 notice tells the model "Tell the user any one-time code"; :105-191 1 s idle timer is a fixed timeout, no record |
| kit/index | 6 | d 6 | - |
| request-connection | 183 | OWN 18 c 165 | OWN 156-173 one-card-per-server dedupe on card state; :40 key() and :111 mailReason: sendRecipients() regex over recruiter text decides the address shown on a card (P9); :148 kept guardrail (no supplier names); CONNECTOR_CATALOG fixed provider list (product list, not recruiter criteria) |
| secret-store-factory | 180 | c 180 | c; :134 redact() returns constant, :160 bool gate |
| home-authoritative-store | 179 | d 179 | - |
| cloud-agent-service | 175 | d 175 | d; Cursor cloud-agent tools are not recruiting domain; :115 "Wait for the current cloud agent operation to finish" refuses on state; :130 "check its status and try again" |
| own-mailbox-sends | 172 | c 172 | c; :100-113 refuses a send on records (already emailed / stop) BEFORE the recruiter card = checkpoint on information (outside-send duplicate guard, P7 spirit); :113 text steers ("A follow-up goes in that thread with replyThreadId; resend: true ..."); :67 take:500 silent cap -> an old send beyond 500 effects is missed; :64 kind endsWith "__send_message" matches any connector send_message; :75 fixed 50/day (spend/abuse limit, kept) |
| fake-browser | 169 | d 169 | - |
| smtp-email | 169 | d 169 | - |
| computer-support | 165 | d 165 | - |
| expo-push-fake | 164 | d 164 | - |
| thread-artifacts | 160 | OWN 62 d 98 | OWN 99-160: clipped tool output kept readable via artifact_read (Claude Code persists big tool output to a file and gives a path); :114 returns undefined above 10 MiB, silent |
| voice-http | 156 | d 156 | - |
| agent-environment | 155 | b 7 c 126 d 22 | c 32-155 secret redaction (data isolation guardrail); b 24-30 instruction text |
| artifact-read | 153 | c 153 | c isolation; :11-12 error text points to tools by name (fact + pointer); :115 jsonPath on non-JSON silently read as text |
| pi-anthropic-oauth | 153 | d 153 | - |
| global-role-writes | 152 | c 152 | c; :48-57 refuses another role's campaign write = checkpoint on information (not an outside-send confirmation); :110-115 take:30 silent cap -> newestRecruiterWords returns "" when 30+ newer non-user messages sit after the recruiter's message (hand-off quotes empty words); :4-12 fixed tool-name set; hand-off words quoted verbatim (P1 ok) |
| google-calendar-approval | 151 | c 151 | c; busy times shown on the card and never block (information, good); :128 more than 50 events -> conflicts null = "not checked" (P11 ok) |
| mcp-server-tool | 150 | d 150 | d; :137 silent slice(0,16) servers, :56 slice(0,64) args; :113 regex on file path (model) |
| secrets | 150 | c 150 | c guardrail; :147-148 redact regexes over tool/model text (not human words) |
| browser-tools | 149 | b 6 d 143 | :145 note tells the model what to do ("Inspect... otherwise request_takeover. Do not replay...") |
| billing-emulator | 148 | d 148 | - |
| scratchpad-tools | 141 | OWN 141 | OWN: TodoWrite-equivalent list persisted in DB with open/parked/done; :13 text steers ("Keep only..., retry once"); :66 take:200 only when offset given |
| undici-fetch | 139 | d 139 | - |
| none-sandbox | 138 | d 138 | - |
| cartesia-voice | 130 | d 130 | - |
| calendar-approval | 121 | c 121 | c |
| openai-compatible-url | 120 | d 120 | - |
| cloud-agent-emulator | 118 | d 118 | d |
| openai-tool-parameters | 116 | d 116 | - |
| pi-local-provider | 116 | d 116 | - |
| destination-emulator | 114 | d 114 | - |
| model-vision | 114 | d 114 | d; fixed IMAGE_RETURNING_COMPUTER_TOOLS filter by model input modality |
| elevenlabs-voice | 113 | d 113 | - |
| campaign-send-card | 110 | c 110 | c send-confirmation card; changedPaths caps 10 paths (display only) |
| connector-http | 110 | d 110 | d; regexes over header/query NAMES, not human text |
| testing/cursor-cloud-agent-emulator | 110 | d 110 | - |
| openai-voice | 104 | d 104 | - |
| computer-network | 103 | c 103 | c; :82 BUG: process-local `applied` map: a fresh process with an open policy returns early (open && !applied.has) although another process locked the computer, so an owner un-lock never reaches the provider |
| pi-credentials | 102 | d 102 | - |
| sandbox-factory | 101 | d 101 | - |
| secret-store-fake | 101 | d 101 | d; vitest import in src, exported to tests only |
| reply-open-questions | 99 | b 2 c 97 | c; model fills structured open_questions (P9 ok); :81 take:50 silent cap, :59 slice(0,20); b 13-14 |
| agent-skills | 99 | a 87 c 12 | a: Pi formatSkillsForSystemPrompt/formatSkillInvocation used as is; c skillsForAgent; expandForcedSkill delegates to core regex over turn prompt (explicit /Name command) |
| voice-factory | 97 | d 97 | - |
| extra-displays | 96 | d 96 | - |
| secret-migration | 92 | c 92 | c; failures counted and reported, ok |
| pi-tool-call-guard | 90 | d 90 | d; VERIFIED gap in pi-ai: openai-completions.js:298 keeps empty name, transform-messages.js has no filter; keep, upstream candidate |
| campaign-send-record | 86 | c 86 | c; :41 refusal text steers (resend: true, get_campaign); :81 provider read failure `.catch(()=>undefined)` -> sendingElsewhere treats it as "not sending elsewhere": a failed get_campaign lets a second campaign send to the same person; :26 LIMIT 5 |
| computer-screens | 82 | d 82 | d; process-local claim map (multi-container: not shared) |
| reply-context | 77 | d 77 | d; :36 truncation recorded with truncated:true |
| bot-avatar | 74 | d 74 | - |
| box-errors | 70 | d 70 | - |
| shared-dispatcher | 70 | d 70 | d; :40-70 test fault injection (network blip file read every second) shipped in production module (gated by faultInjection at apps/api router.ts:1658) |
| sandbox-provider-env | 68 | d 68 | - |
| sender-missing-notice | 68 | d 68 | d; :9 JSON.stringify(result).includes('"missingSender":true') string match over a serialized tool result |
| mcp-emulator | 66 | d 66 | - |
| builtin-skills | 64 | b 64 | b; every user gets "Interrogate" (code-review skill) in a recruiting product (P8/P10 leftover); good: "Work with data using code", "Write or improve a skill" follow Claude Code/Agent Skills |
| composio-catalog-cache | 64 | d 64 | - |
| sandbox-test-support | 63 | d 63 | - |
| deployment-model | 62 | d 62 | - |
| pi-current-models | 62 | d 62 | - |
| scripted-voice | 62 | d 62 | - |
| role-contact-batch | 61 | c 61 | c; counts alreadyLookedUp/withoutProfile/remaining are lookup progress, not candidate counts (P5 ok but 3 numbers in a result) |
| pi-cache-retention | 60 | d 60 | - |
| pi-catalog-availability | 60 | d 60 | - |
| fake-web | 58 | d 58 | - |
| exa-page-reader | 56 | c 56 | c; reads LinkedIn profiles through Exa fetch (see web-provider-factory) |
| ai-consent | 54 | d 54 | - |
| embeddings | 53 | OWN 53 | OWN: history-search embeddings (memory mechanics); cost 0 when usage missing (:49) |
| cloud-agent-tools | 51 | d 51 | d |
| campaign-own-emails | 50 | c 50 | c; :8 html strip regexes on email body for display; :6 240-char opening cut with ellipsis |
| desktop-sandbox-paths | 50 | d 50 | - |
| github-webhook-emulator | 50 | d 50 | - |
| web-tools | 46 | d 46 | - |
| secret-changes | 46 | c 46 | c |
| browser-provider-factory | 44 | d 44 | - |
| organization-logos | 42 | d 42 | - |
| cloud-agent-factory | 42 | d 42 | d |
| run-computer | 42 | d 42 | - |
| testing/receipt-query | 42 | d 42 | - |
| recruiter-language | 41 | d 41 | d; reads structured uiLocale (not text); :7,:34 take 9 conversations / 20 messages silent cap |
| web-provider-factory | 37 | d 37 | d; :31-33 generic web_fetch falls back to Exa page reader for LinkedIn walls: tension with P11 "people are never judged by opening LinkedIn"; caller keyless-http-web.ts:136 |
| ticket-changes | 36 | d 36 | d |
| cloudflare-ai-gateway | 35 | d 35 | - |
| email-emulator | 32 | d 32 | - |
| file-handle-path | 32 | d 32 | - |
| model-modalities | 29 | d 29 | - |
| thread-role-link | 27 | OWN 27 | OWN patch: run holds a thread snapshot; this copies activeRecruitingRoleId into it before recruiting_* tools (code manages state, P9; root cause is the one-time read); :15 string includes on tool name |
| sandbox-command-environment | 25 | d 25 | - |
| current-time | 24 | b 24 | b; fact-only per-turn note, ok |
| linux-desktop.test-support | 24 | d 24 | - |
| recruiter-name | 24 | b 24 | b; :6 regex /[@\d_]/ and length>60 over the account NAME (human-written) decides whether the model is told the name (P9) |
| role-links | 23 | c 23 | c |
| cloud-agent-provider-env | 23 | d 23 | d |
| e2b-emulator | 23 | d 23 | - |
| one-at-a-time | 22 | d 22 | d; pg advisory lock helper, 120 s wait/180 s timeout throws (recorded) |
| private-endpoint | 22 | c 22 | c data isolation |
| browser-emulator | 19 | d 19 | - |
| cloud-agent-tools-select | 18 | d 18 | d |
| web-limits | 17 | d 17 | d; silent clamp of maxResults to 10 and maxChars to 50k with no note to model |
| edit-distance | 15 | d 15 | d; used by named-address.ts:114 and executor.ts:1017 (typed-address check, first reader flagged) |
| messaging-context | 14 | d 14 | - |
| open-recruiting-roles | 13 | c 13 | c |
| tool-text | 13 | d 13 | - |
| plot-tool | 12 | d 12 | - |
| daytona-emulator | 8 | d 8 | - |
| credential-digest | 6 | d 6 | - |
| test-runtime | 4 | d 4 | - |

## Top findings (file:line)

Bugs (exact scenario):
1. campaign-send-record.ts:79-81 with instantly-native-writes.ts:2811. Recruiter confirms a send in campaign B for a person campaign A is sending to; the pre-send check `sendingElsewhere` reads campaign A from Instantly; the read fails (rate limit, 5xx); `.catch(() => undefined)` skips it; `elsewhere.size` is 0, so B sends a second first email. Failure is not recorded (P11) and breaks P7-style no-repeat for outreach.
2. computer-network.ts:82 (caller executor.ts:2165, provider e2b-sandbox.ts:475 updateNetwork). Process A locks the shared computer (block rule on all sites). Owner removes the rule. Process B (new container/worker, empty `applied` map) computes an open policy and returns early ("open && !applied.has"); the provider-side lock stays; the computer keeps refusing sites until some process re-applies a policy.
3. global-role-writes.ts:110-115 (`take: 30`). A hand-off after a long run with 30+ bot/system messages newer than the recruiter's last message: `newestRecruiterMessage` finds no user message, returns "", and the role team gets an empty "word for word" quote (delegatedRequestMessage then quotes ""). Silent cap, no record.
4. own-mailbox-sends.ts:67 (`take: 500`) and :64: the "already emailed" check only sees the latest 500 completed `*__send_message` effects of the space, and the kind match is any connector's send_message, so a person emailed long ago is not found and a non-mail send_message can count as a prior email.

Checkpoints on information (not an outside-send confirmation):
- global-role-writes.ts:48-57 refuses a campaign write that belongs to another role ("Not done: that campaign belongs to another role"). Data-scoping inside one user, not a send confirmation.
- own-mailbox-sends.ts:100-113 refuses an own-mailbox first email before any card when records show an earlier email (outside-send duplicate guard; resend/replyThreadId escape). Kept as P7 guard, but it blocks without the recruiter seeing it.
- request-connection.ts:156-173 refuses a second connect card (card state). cloud-agent-service.ts:109-116 refuses a reply while an operation runs.

Regex/word list on human-written text (P9):
- recruiter-name.ts:6 `/[@\d_]/`, length > 60, equals-email-local-part decide whether the model is told the account name (name written at sign-up).
- request-connection.ts:111 `sendRecipients({text: recruiterText})` extracts addresses from the recruiter's message to build a card reason.
- sender-missing-notice.ts:9 string match `"missingSender":true` over a serialized tool result (could include candidate text).
- agent-skills.ts:92-99 delegates `/Name` and `@Name` expansion to core regex (explicit command syntax; same class as Claude Code slash commands; low).

Code-written text telling the model what to do next:
shell-command-stream.ts:14; browser-tools.ts:145; scratchpad-tools.ts:13; own-mailbox-sends.ts:113; campaign-send-record.ts:41; instantly-native-writes.ts:3121 (`next:` string, seen via caller); calendar-preflight.ts:25,208,215; artifact-read.ts:12 (pointer, mild).

Silent caps/timeouts without record: global-role-writes.ts:113 (30); own-mailbox-sends.ts:67 (500); reply-open-questions.ts:81 (50), :59 (20); mcp-server-tool.ts:137 (16 servers), :56 (64 args); web-limits.ts (maxResults 10, maxChars 50k); recruiter-language.ts:7,34; shell-command-stream.ts:11 (1 s idle cutover); thread-artifacts.ts:114 (>10 MiB output not saved). Recorded/OK: reply-context.ts truncated flag, google-calendar-approval.ts:128 (null = not checked).

P4/P8/P10 leftovers: builtin-skills.ts "Interrogate" code-review skill listed for every recruiter; shared-dispatcher.ts:40-70 test fault injection inside a production module (gated, apps/api router.ts:1658); emulators/fakes exported from adapters index (composition-root selection, by design). Cloud-agent family (cloud-agent-service, -tools, -factory, -provider-env, -tools-select, -emulator): not recruiting domain.

P2/P4/P5 scan of this set: no scoring, weights, fixed criteria or city lists found. Counts: role-contact-batch.ts returns remaining/alreadyLookedUp/withoutProfile (lookup progress, not candidate heads); campaign-send-record.ts:9 sentCount = max(provider total, contacted) (email count, not N).

P11 tension: web-provider-factory.ts:31-33 + exa-page-reader.ts wire a LinkedIn-profile page read into generic web_fetch (keyless-http-web.ts:136 on 401/403-type refusals). AGENTS P11 says people are never judged by opening LinkedIn pages; whether the recruiting agent holds web_fetch is decided in tool assignment (not in these files).

## New vs first reader

First reader read these files at S level (declarations, comments, long strings, sweeps) and flagged: shell-command-stream:14, browser-tools:145, scratchpad-tools:13, computer-screens:5 and cloud-agent-service:130 (steering text); named-address (not in my list); classed role-links/thread-role-link as c.
New here (not in their report): the four bugs above; thread-role-link.ts as an OWN state patch (they had it as c); embeddings.ts, thread-artifacts.ts:99-160, scratchpad-tools.ts and shell-command-stream.ts:48-191 as OWN mechanics; global-role-writes.ts:48-57 and own-mailbox-sends.ts:100-113 as pre-card checkpoints; the P9 hits in recruiter-name.ts, request-connection.ts:111, sender-missing-notice.ts:9; the silent-cap list; builtin-skills "Interrogate"; the LinkedIn page-reader wiring; pi-tool-call-guard verified as a real gap in pi-ai (keep).
Different from first reader: they counted agent-skills.ts as c/d; it is Pi skills used as is (listing and invocation functions come from pi-agent-core), only skillsForAgent is ours.

## Not verified

- None in code. Two items rest on a caller or provider read beyond the file: bug 2 assumes e2b `updateNetwork` state outlives the process that set it (e2b-sandbox.ts:475 calls the box's network update; other providers' setNetworkPolicy exist only for e2b in this tree); settle with: grep -n setNetworkPolicy packages/adapters/src/*.ts (only e2b-sandbox.ts) and a staging check that a computer locked by one worker is open after the rule is removed and another worker runs.
- Claude Code Bash run_in_background semantics and Workloop job-end steer were taken from the PRD citation in the first report; reference not fetched in this pass.
- web_fetch assignment to the recruiting agent: needs staging read: select the bot's tool assignment for the recruiting bot (tool list from the session tool catalog); not derivable from these files.

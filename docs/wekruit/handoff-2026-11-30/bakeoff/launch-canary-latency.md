# Staging response times on 87d11c30

The 2026-11-30 shared staging `template-then-send#1` journey met three recruiting goals. Its original independent reviewer scored it 8/10. The following replay uses the frozen recruiter actions, public chat rows, native Claude transcript and worker logs. All five product runs completed and the worker consumed all four recruiter inputs.

| UTC | Event | Elapsed from the action |
| --- | --- | ---: |
| 17:31:18.200 | Recruiter submits the original request | 0 s |
| 17:31:20.088 | Kruit chat saves the human message | 1.888 s |
| 17:31:29.744 | Kruit displays the question asking permission to open the role | **11.544 s** |
| 17:31:56.959 | Recruiter confirms after 27.215 s with the question on screen | 0 s from confirmation |
| 17:31:57.705 | Kruit chat saves the confirmation | 0.746 s |
| 17:32:04.330 | Role chat stores its copy of the request | 7.371 s |
| 17:32:04.553 | Kruit displays the clickable role card | **7.594 s** |
| 17:32:11.551 | Receiving SDK records the native queue event | 14.592 s |
| 17:32:11.574 | Native role input arrives | 14.615 s |
| 17:32:12.871 | First Kruit text appears after confirmation | **15.912 s** |
| 17:32:20.960 | First role text appears, containing the requested template | **24.001 s** |

The template arrived **62.760 s from the original request**, including the recruiter's decision time. The role took **16.630 s** from its local copy, including **7.244 s** until the native input and **9.386 s** from native input to visible draft. Subsequent customer actions received role text after **6.812 s** and **5.925 s**.

The unchanged ten-second conversation check uses the human message stored in its own chat. Replay retains the role's 16.630 s failure. The false 15.166 s main-chat failure disappears because the actionable card arrived 6.848 s after the stored confirmation. The first customer action also exceeded ten seconds at the client boundary (11.544 s); its time from the saved message was 9.656 s. The independent review and original timestamps are preserved.

At the native boundary, the open-chat call took 0.113 s and SendMessage took 0.667 s. The role read its local role data in 1.389 s, loaded two skills in 0.052 s combined, and produced 595 output tokens including reasoning. Projecting the final text took 0.114 s. Five earlier staging canaries had copy-to-native times of 4.88–7.36 s and native-to-first-role-text times of 1.73–20.69 s. SDK init logged once per observed turn, including the two later turns that completed within seven seconds. Neither the peer readiness loop nor SDK tool discovery showed a fixed five- or ten-second product delay. The acceptance observer's poll and settle timers are excluded from the timestamp calculations.

The action-scoped regression replays the confirmation and the single-role follow-up with concurrent unrelated output in both chats. It uses the sequence returned by the recruiter's send or the actual card ID, follows verified Kruit-to-role input, and pages back to the customer action. The two timings remain 7.594/15.912/24.001 s and 6.812/6.812/6.812 s (usable/text/last). An isolated PostgreSQL regression checks the underlying source links against distinct accounts, sibling roles, duplicate wording, a card press and a steer within an active run. A standalone role card generated during a steer can lack its own SDK frame. In that case the observer waits for an attributable public reply. A missing reply fails the journey.

## Shared staging on f009cf34

At 18:15 UTC the recruiter used the normal product UI journey with Sonnet 5.5. The following intervals use the original customer actions, PostgreSQL rows, the native transcript and the matching Modal Graphile jobs. The job start is derived from its logged completion time and duration. Each table covers one action.

| First request at 18:15:12.696 UTC | Seconds |
| --- | ---: |
| Recruiter action to durable input | 2.738 |
| Durable input to worker job start | 0.718 |
| Worker start to product run start | 4.165 |
| Product run start to native user frame | 1.414 |
| Native input to first model tool request (list roles) | 1.238 |
| List roles, including result returned to the SDK | 2.086 |
| Tool result to model request for the approval question | 2.379 |
| Approval question to visible card | 0.877 |
| **Total to visible question** | **15.615** |

| Confirmation at 18:15:44.583 UTC | Seconds from confirmation |
| --- | ---: |
| Durable input | 0.823 |
| Kruit's native role creation call | 7.437 |
| JD copied into the new role | 9.398 |
| Clickable role card appears in Kruit | 9.722 |
| Role creation tool returns after starting the role's SDK endpoint | 14.476 |
| Kruit calls native SendMessage | 17.564 |
| Role SDK receives the input | 18.477 |
| First Kruit text | 20.222 |
| Last tool result needed by the role | 24.384 |
| Native role draft | 31.426 |
| **Role draft visible to the recruiter** | **31.585** |

The role read its email skill, role record, account memory directory and account memory file. The two memory requests addressed different paths. Its final model response contained 711 output tokens including reasoning, 7.042 seconds after the last tool result. Projection took 0.159 seconds. The seven immediately preceding customer runs ranged from 7.845 to 12.950 seconds for the first card, 4.883 to 9.958 seconds from JD copy to native role input and 1.732 to 20.694 seconds from that input to the role's visible draft. The 564fc498 comparison was 12.950, 9.958 and 8.951 seconds respectively.

All three fresh or resumed hosts in this run listed the same four assigned connector servers twice. One list supplied the session assignment and the second built its executable definitions. All 24 server-level list entries hit cache (rounded to 0 ms). The 1.150–1.520 seconds between each pair includes other initialization. The connector catalog now builds definitions from the same session discovery used for assignment. Invocation still loads its own live context. A normal local API and worker run with the installed Claude SDK and a loopback model recorded one discovery across four recruiter turns. Six regression files passed all 342 tests. These observations establish the removed duplicate and leave the staging speedup unmeasured.

The worker's queue metrics showed zero chat jobs waiting in the two aggregate snapshots. Local process setup, database context assembly and SDK startup share the measured 5.579-second interval. The available worker data gives no individual duration for each of those operations. The model intervals include request transport.

## ec7311c4 shared release

The actual Sonnet 5.5 recruiter journey met all three template goals and scored 8/10. Its first and last recruiter messages took longer than ten seconds to receive a usable reply, so the strict journey failed. The earlier release smoke passed.

| Recruiter action | First usable card or text | First text | Final visible reply |
|---|---:|---:|---:|
| Ask for a Staff Backend Engineer email | 12.333 s | 12.333 s | 12.333 s |
| Open the role | 7.266 s | 16.490 s | 24.246 s |
| Add job details | 7.559 s | 7.559 s | 7.559 s |
| Request the shorter version with base pay | 5.966 s | 5.966 s | 5.966 s |
| Keep the email for later outreach | 14.024 s | 14.024 s | 14.024 s |

The approved wording from subject to signature was 715 UTF-8 bytes. The role wrote the content and future sending condition to memory but changed its paragraph breaks and formatting. The observer read one memory document, zero referenced files, zero pending sends and zero external actions. The final reply explicitly told the recruiter Gmail was disconnected and where to connect it. The evaluator's separate assertion that no Gmail guidance appeared conflicts with that reply. Kruit last spoke at 18:34:05 UTC. The role wrote the first draft at 18:34:13, with no subsequent result in Kruit during the journey.

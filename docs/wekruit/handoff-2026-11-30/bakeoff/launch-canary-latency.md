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

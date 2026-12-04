# F7 · Publishing one sourcing round

The frozen November 30 Sonnet 5.5 F7 run returned **10 distinct people** in Exa's structured response. The role's database saved ten. All ten appeared three times in public chat: the role's numbered message, the role's generated reply and Kruit's generated reply in the main chat. The separate E46 evidence-ranking journey returned six people in one round and ten in another.

A new isolated run through the product API, Claude Agent SDK and independent Graphile worker reproduced a separate delivery defect. Rejecting the public message insert left one completed calibration effect and one round, with zero role-list messages. The native tool nevertheless returned success and the full numbered roster. A recruiter asking whether it was posted could not receive a reliable answer from that receipt.

The product now commits the round, its visible role message, the message event and the completed receipt in one database transaction. The native response identifies the role, thread, original message and number published. It contains no candidate roster. A replay looks up the original publication in that same role. The role uses the receipt for its next decision and for its summary to Kruit. The recruiter can still ask for the names through the existing round read.

| Product observation | Result |
| --- | --- |
| Same database insertion failure | The native tool reported failure. Zero rounds or public lists were created by that call. The ten saved profiles remained in Results. |
| Successful retry with a fresh call | The public role message contained the original ten distinct people and a single numbered list. One message-created event and one successful effect referenced the publication. |
| Same native call ID after worker replacement | The tool returned the original role, thread, message ID and count. No additional list, round or public event was created. |
| Native role-to-Kruit status exchange | Kruit read the role's private confirmed result. Before any explicit request for names, the role had one full list, and the main chat had a status summary with zero candidate names. |
| Explicit list request in a fresh main chat | The recruiter asked for the original ten names. The authorized round read returned all ten, and Main displayed them once in the recorded order. |

An immediate follow-up exposed a separate main-chat delivery problem. The recruiter explicitly asked for the ten names in Main. The round read returned all ten. The persisted native assistant frame contained the exact intended response, yet the product wrote only a steps block for that operation. The normal role message, its database receipt and the replay remained intact. The immediately preceding native peer follow-up was still undelivered in the session input table. This concurrent human/peer case requires a separate public-response verification.

The fresh runs used the production SDK and product paths with a local model protocol gateway operated by Codex, signed-in synthetic accounts, PostgreSQL and the archived Exa response. They did not call paid Sonnet or Exa. The private verification script `/tmp/rakazo-f7-round/verify.py` checks the archived trace, the corrected tool, both explicit-list cases and the E46 archive. The original audit is in [the RC12 F7 report](launch-f7-rc12-whole-live.md).

## Public replies after an interleaved role return

The six November 30 regressions below ran after the final worker change. Each used a signed-in synthetic recruiter, the product API, an independent Graphile worker, the installed Claude Agent SDK, and a fresh loopback PostgreSQL database. The local Messages endpoint supplied controlled model outputs. A second sign-in read each public conversation through `threads/get`. The names in the interleaving and card tests are synthetic. The archived F7 run above supplies the sourcing evidence.

The original failing round remains at `/tmp/rakazo-f7-round/final/main-native.json` and `main-ledger.json`. A second reproduction at `/tmp/rk-turn-fix/before2.log` failed because the authenticated role report still had a null delivery timestamp. The SDK had folded its native queued command into the recruiter turn and omitted that command from the terminal result's client UUIDs. The worker now identifies that specific command through the terminal assistant's native parent chain, bounded by the echoed recruiter input. A standalone peer turn carries its native envelope ID. The sender also retires its exact saved return in the same transaction that ends its run.

| Case | Signed-in public API read and database receipt | Raw private evidence |
| --- | --- | --- |
| Role returns during an active recruiter turn, followed by a new question | Main showed 5 messages, including one role summary and one reply containing all ten names. The role report and the new question each have a delivery timestamp and a distinct run. The new run points to the recruiter's actual follow-up message. | `/tmp/rk-turn-fix/evidence/atomic-adjacent.json` |
| Receiver killed after saving the native input, before publishing | The replacement worker published the role answer once. Main showed 4 messages, including one role summary. The private role chat showed its direct reply once. Native receipt `eaebd3ea-ae19-4562-9584-d2b25f87611d`. | `/tmp/rk-turn-fix/evidence/atomic-receiver.json` |
| Receiver killed after publishing, before acknowledging, while the sender is finishing | The replacement acknowledged the exact public message. Main showed 4 messages, including one role summary. The controlled model received one request to draft that summary across both processes. No duplicate delivery or stale sender obligation remained. Native receipt `fa8bb8d0-aa7f-4589-84c8-5164b9ac23e8`. | `/tmp/rk-turn-fix/evidence/atomic-published.json` |
| Click original card, then ask a fresh question | Main showed 8 messages. The original card recorded the second choice, the independent notification was handled once, and a new recruiter-owned run publicly listed the ten names once. | `/tmp/rk-turn-fix/evidence/atomic-withdraw.json` |
| A second human message steers the active turn | Main showed 2 user messages and 1 assistant reply with the supplied correction. Both inputs name the same run, whose source is the first user message. | `/tmp/rk-turn-fix/evidence/atomic-steer.json` |
| Main and role cards pending together | Each conversation showed 6 messages. Answering the role card left Main pending. The two stored decisions carry their respective tool IDs and original card run IDs. | `/tmp/rk-turn-fix/evidence/atomic-double.json` |

Each private JSON contains the public messages, native transcript, run sources, and input receipts for its synthetic account. The repeatable test is `infra/acceptance/product-role-return.mjs` with modes `adjacent`, `receiver`, `published`, `withdraw`, `steer`, and `double`. Each invocation requires a fresh migrated loopback database named `product_role_*`.

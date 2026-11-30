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

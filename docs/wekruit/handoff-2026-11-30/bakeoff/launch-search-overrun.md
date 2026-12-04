# Long searches that pass their estimate

The role should announce a running search once when its estimate expires, then collect the result using the original provider run ID. The state-machine requirement is in [the search flow](../../../../apps/sdk-proto/reference/state-machine.md).

The frozen November 30 Sonnet and Exa feedback journey had three public progress messages within ten seconds of the search starting. Separately, the product's background worker supplied no overdue observation to the role. A local pre-change run reproduced the missing observation. Its provider still reported running three times after the original 120-second estimate and returned a result at 138.173 seconds. The role received only the completion notice.

The background worker now compares a fresh status from the exact provider run with the original saved estimate. It places one dated observation in the role's durable session and keeps polling for completion. The role agent decides how to explain it. When a human decision is open, the worker preserves the card and checks again on the next poll. A terminal observation supersedes an older provider read that arrives late.

| Isolated product replay | Original estimate | First observed completion | Overdue reads reporting running | Public result |
| --- | ---: | ---: | ---: | --- |
| Baseline | 120 s | 138.173 s | 3 | Only completion reached the role. |
| After the change, worker restarted | 120 s | 161.379 s | 7 | First overdue observation at +0.684 s after expiry. One public progress message, one durable completion, twelve profiles saved and ten presented. |
| After the change, human choice pending across restart | 120 s | 145.820 s | 5 | The same card stayed pending through expiry and completion. The completion waited in the same role's inbox. The recruiter answered the original card, then the role collected twelve profiles and presented ten. |

Both post-change cases used fresh PostgreSQL databases, the installed Claude Agent SDK, the public conversation API and a separate Graphile worker. The local provider gateway replayed the original Exa result and kept a genuine background request open against the wall clock. A Codex operator provided model decisions at the SDK's local protocol gateway. These runs establish durable observations, public messages and the human approval lifecycle. Live Sonnet's post-change wording remains unmeasured. No external search, mail, paid model or production data was used.

Independent replay checks are in the private launch evidence. Run `python3 /tmp/rakazo-sm4-final/verify.py` to compare archived provider events, SDK frames, public messages, session input IDs and card states. The two post-change records are in `/tmp/rakazo-sm4-final` and `/tmp/rakazo-sm4-held`. The unit and PostgreSQL regressions also cover concurrent callbacks, an older response arriving after completion, a changed provider run ID and multiple countdown windows.

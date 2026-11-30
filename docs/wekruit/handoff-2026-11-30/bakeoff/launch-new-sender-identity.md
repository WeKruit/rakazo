# Candidate replying from a new address

**CASE.1 passed through the product API, Claude Agent SDK, Graphile worker and isolated PostgreSQL with an internal mailbox.** A Codex reviewer operated the local model endpoint and checked the recruiter’s two distinct decisions, both roles’ actual histories, the outgoing envelope and the mailbox receipt. This run used no paid model or external delivery.

Two separate saved candidates named Alex Rivera belonged to Controls Engineer and Quality Lead, each with a distinct email and profile. A third address sent a signed message expressing interest. The inbound webhook woke zero roles. On the recruiter's request, Kruit read the original through the account’s authorized mailbox connection. The choice displayed the two saved addresses and roles alongside the new sender and original subject. Choosing Quality Lead admitted that one original to that role. Its candidate history returned the same sender, full body, provider message and thread. Controls Engineer returned an empty history for the new address.

Quality Lead drafted a reply asking for the résumé and phone number. Until the recruiter pressed Send, the mailbox contained just the incoming letter. The subsequent independent mailbox read found one reply, addressed exclusively to the new sender on the original thread. The product receipt retained the native approval ID and matched the actual delivered body. No outgoing message targeted either previously saved address.

| Evidence | Observed value |
| --- | --- |
| Recruiter request | cmx3tn9fn001bwmqieiulunnh |
| Incoming message and provider thread | e2da8765-574f-45c2-8872-805f018c9d59 and 0a57c314-b945-4bdc-9261-b06c760ff6a4 |
| Selected Quality Lead / excluded Controls Engineer | f7f5327e-213b-46b6-9bec-6a822a7f7e41 / 7643838c-a14c-4cea-afed-1d803d091e3a |
| Original native approval and mailbox receipt | toolu_8f9a884167da485ca0fe613e3dcf7938 and 32df95b5-3332-4bbb-b535-20900c7d58bb |

The earlier role-choice card passed just the selected title. Both roles then returned empty histories for the incoming address. Passing the provider ID directly on that build also failed. The corrected card binds a complete inbound email from the recruiter's authenticated account read to the existing role-selection transaction. The nine PostgreSQL tests cover identity, authorization, rejected reads, the source connector, missing originals, background wakes, and conflicting assignments. This evidence covers role assignment for the selected incoming message. Permanent aliases across candidates and live personal Gmail were outside this run.

Private originals under `/tmp/rakazo-rc16-identity/` include `existing-attached-choice-result.json`, `history-alex-mobile.json` and `account-mail-by-subject.json`. The successful run under `/tmp/rakazo-rc16-identity-fixed/` includes `main-conversation.json`, `resolve.json`, `account-read.json`, `pre-selection.json`, `human-choice.json`, `post-selection.json`, `selected-role-history.json`, `wrong-role-history.json`, `before-send-approval.json`, `reply-card.json`, `role-status-receipt.json`, `final.json`, `final-independent.json`, `verify.py`, `verification.json` and `db-gates.log`.

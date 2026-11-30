# Pausing approved outreach and protecting older approvals

The recruiter approved first emails to Riley, Jules and Sam through the ordinary product API. A separate approval for Riley’s Analytics role was already open. These runs used PostgreSQL, Graphile and the Claude Agent SDK. A local model protocol fixture selected the tool calls. An isolated mail provider kept its own send queue and mailbox. The test advanced the provider’s normal pickup and gap clock. No paid model or outside mailbox participated.

| Recruiter or candidate action | Independently observed outcome |
| --- | --- |
| Approve the Platform batch; ask to pause immediately after the first dispatch | The provider had one outgoing message to Riley. The role’s subsequent `get_campaign` named Riley under `emailed` and Jules and Sam under `notEmailedYet`. It showed the campaign paused. Advancing the provider two hours produced zero additional emails. |
| Riley writes “I am not interested in this Platform Engineer role. I am still open to suitable Analytics roles.” The recruiter asks to pass Riley for Platform only. | Platform recorded the pass, Analytics had no pass, and the account had no do-not-contact record. Once Platform had processed the incoming message, the original Analytics card `cmx3nk62x0002jzqit82jvbpx` was approved. The provider stored a separate Analytics email to Riley. |
| Riley later writes “Please do not contact me again about any job, including Analytics. Unsubscribe me.” Click the open Analytics card while Platform is still reviewing this message. | The API returned HTTP 409. PostgreSQL still held the same intended card `cmx3nkdwf0002rfqitvffzeci`. At that moment the account had zero do-not-contact records. |
| Record the explicit account-wide stop, then click the same Analytics card twice | A completed stop receipt named Riley. Both owned campaigns removed their provider-side lead. The old approval reported that nothing was sent. The full provider mailbox contained one earlier outgoing Platform message, the two candidate letters and zero Analytics sends. |
| A new candidate email arrives in the same role after a reply was drafted. Restart the worker and click that old reply card twice. | The previously displayed reply effect `cmx3nkegj000prgqieabmvt5b` failed before dispatch. The original email and the withdrawal remained in the mailbox. The provider received zero replies and the account had zero do-not-contact records. |
| Hold the real reply POST at the synthetic provider while a new email arrives on the signed webhook | The incoming worker waited on the same PostgreSQL advisory lock as the outgoing operation. The provider had zero replies and the new inbox projection had zero rows while the POST was held. Releasing it resulted in one provider reply followed by committed admission of the new email. |

The structured stop directs future account-wide sends. The receiving role’s completed run is the available processing receipt for a role-only message. The run’s status cannot establish that a model interpreted a candidate’s wording correctly. The account holds no structured stop until an agent records one. The shared candidate-reply skill directs the agent to record an explicit opt-out before finishing the turn.

Isolated raw records are `/tmp/rakazo-partial-batch-verify-final-role.json`, `/tmp/rakazo-partial-batch-verify-final-wait.json`, `/tmp/rakazo-unread-actual-reply-final-direct.json` and `/tmp/rakazo-candidate-write-race-first.json`. The concurrency observation covers actual ordinary approval, signed mail admission and the provider request. An email already accepted by the mail service cannot be recalled by a later message.

## Two sending mailboxes and an independent account

Two signed-in users shared the isolated provider. The first owned two sending mailboxes and two roles; the second had its own mailbox and a role for the same candidate. Each ordinary approval was checked against the provider’s complete mailbox.

| Recorded instruction | Mail physically sent to this candidate after the instruction |
| --- | --- |
| Stop all contact for the first account | Zero from either of its mailboxes. Both owned campaigns removed the candidate. Its open approval for the other role could not send. The independently signed-in second account sent one approved email from its own mailbox. |
| Hold only Platform in the first account | Attempts to send from Platform remained held through either owned mailbox. Analytics in the same account sent one approved email from its second sender, and the independent account sent one from its own mailbox. |

The isolated API, worker, Claude SDK and database used a local protocol model. The provider outboxes and stop records are in `/tmp/rakazo-candidate-multi-verify-mail-one.json` and `/tmp/rakazo-candidate-multi-verify-hold.json`. Neither run asked to lift an account-wide stop.

## An unsynchronized reply in the recruiter's Gmail

Riley and Alex each offered Tuesday in a separate Gmail conversation. The recruiter saw a two-person approval for “Thank you. Tuesday at 10 works.” Riley then wrote “Tuesday no longer works. Wednesday instead?” directly to the isolated Gmail provider. That message was absent from Kruit's inbox at the time of the click.

| Observable action | Before the change | After the change |
| --- | --- | --- |
| Click the original batch | Both people received the Tuesday email. Gmail attached Riley’s unchanged Tuesday text to the *new* Wednesday message. | Alex received one Tuesday email. The thread check stopped Riley’s original reply before any send request for Riley. |
| Review Riley’s change | The original approval showed “Reply in the earlier thread.” | The role read Riley's latest Gmail thread. Its new one-person approval showed Riley, the actual reply subject, the parent RFC Message-ID and the revised Wednesday text. |
| Restart the worker and click the revised card twice | — | Gmail received one message for Riley. Its MIME body was “Thanks for the update. I will check Wednesday instead.” and its `In-Reply-To` was `<update@synthetic.test>`. |

The ordinary product API, Claude SDK, worker and PostgreSQL ran against a local model protocol and an isolated OAuth/Gmail service. A separate single-reply connector test reproduced an old card sending to the former RFC parent and verified the corrected refusal. New non-draft Gmail message IDs invalidate a card even if their RFC Message-ID is reused. Drafts and changes to read labels leave the original message set intact. The final Gmail thread read and the send are separate provider requests, so mail arriving between those requests remains a provider race. [Gmail thread retrieval](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get) · [Gmail sending](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send)

Raw approvals, provider requests, complete outbound MIME and persisted effects are in `/tmp/rakazo-gmail-freshness-before.json` and `/tmp/rakazo-gmail-freshness-after.json`.

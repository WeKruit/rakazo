# WeKruit recruiting conversation verification

Local integration review on 2026-12-20. The unit of work is a recruiter request. A tool result, scheduled task, forwarded request and delivered email have different receipts. Only a decision that still needs a person opens a question. Answering a question does not authorize sending.

| Case | Reproduced before | Integrated local check |
| --- | --- | --- |
| Retry “one more” on the same message | Concurrent results returned targets 2 and 1 | Both returned 2. An explicit total on the same message still changes it to 4. |
| A later private message follows a delegated task | The later text could be attributed to the earlier task | The original or steered job must bind the reply. Four isolated child job tests passed. |
| Candidate lookup completes with provider work pending | No further status read | Read the original job without a new purchase. Reject a mismatched space, role, thread, connection or candidate set. |
| Reply sender is provisioning | Missing address on the verified sender error | The exact authorized address reaches the existing mailbox wait handler. No reply is sent by readiness. |
| Two of fifteen people lack email | One missing address could stop the batch | 13 eligible, 2 named exclusions. Explicit selection of one stays one. Chromium checks passed at 390 and 1440 pixels. |
| Recruiter interrupts, steers, or edits an answer | A mandatory reply format could force another question | Five local product cases passed with a scripted Messages server and real SDK, API, worker and PostgreSQL. |

Repeat the search, quick search, closed question and run projection PostgreSQL suites with VERIFY_DATABASE=1 against an empty, migrated disposable database. These four suites passed 57/57. For the product checks use infra/acceptance/product-role-return.mjs with modes steer, decision, queued-stop, edit and withdraw in separate disposable databases and separate runtime directories. No production data or external mail is required.

Local results do not establish model behavior on unrecorded prompts, live mailbox delivery or deployment status. The release owner must verify the combined revision on Stage. Exercise a forwarded request, a second role in the same account, a delayed provider result, an approval cancellation and the resulting Emails list.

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
| Directory selection to shortlist | Batch lookup rejected a source-qualified directory key for a saved person | Resolve scoped identities as the page does. Verify single and batch writes, replay, removal, another role, and refresh on revision conflict. |
| User changes direction mid-search | A parallel discovery continued after stop | Stop all current discoveries for the request. Keep unrelated rechecks and collected work independent. A preference edit preserves the target. |
| Automatic results | Further batches could publish a chat roster each time | The role test fills 4 then 6 slots, replays eight further batches of 50 with no extra roster, and allows an explicit two-person subset. |
| Candidate question | Resolving a card could be confused with sending mail | Today closes the answered ask. Inbox keeps the reply due until outbound mail is observed. Verify same-person notes in separate roles and lookup beyond 50 effects. |
| Exclusions after drafting | An excluded person could remain in a preview | Recheck the audience at approval and dispatch. Local activation selected 12 of 16 and left six people on another role alone. Test messages leave a paused campaign paused. |
| Inbox changes in two browser tabs | The notification trigger looked for the wrong column names | After migration, send, reply and second send refreshed both tabs at 390 and 1440 pixels. Matched person counts went 1/0, 1/1, 1/1. Unknown addresses cannot establish a distinct person's identity. |

## Run locally

- Use Node 24 and the pinned pnpm with a clean checkout. Run `pnpm check:catalogs` to compare the registered tool contracts and the skill files with the generated artifacts. Tool availability also depends on the session, role and connections. Exercise actual connector catalogs for each account route.
- Run the PostgreSQL suites with `VERIFY_DATABASE=1` on disposable migrated databases. Give each parallel suite its own database and runtime directory. The local review ran 20 files, including role, search, shortlist, contact, send confirmation, inbox, replay and selective stop tests. The inbox trigger needs migration `20261220220000_recruiting_inbox_change_signal`.
- Use an isolated local PostgreSQL server with database creation rights and the product runner. The 19 cases ran with four workers, local API, real worker, Claude SDK and a scripted local Messages endpoint. Restart points include before submitting, before answering, and after publishing before acknowledgment. The journal must link the answer to the consumed request. A later private message must stay private.

```sh
pnpm test:local -- --cases crash,receiver,published,instructions,personal-skills,new-hiring-brief,duplicate,uncertain,refuse,edit,withdraw,stop,adjacent,steer,decision,queued-stop,double,multi,multi-queued --workers 4
```

## What is ready when a role opens

The workspace grants access to services. New or changed grants enqueue discovery after the transaction. The first role session resolves the current grants even if the queue is late. Deferred tools remain discoverable without a calibration round or prior campaign. Contact lookup uses its local REST contract without waiting for a remote catalog. Public company pages use the same canonical identity in the page reader and client record. Candidate contact work and campaign activation stay in the role. Kruit routes the request and reports outcomes.

The empty-role regression in `packages/agent/src/runtime/recruiting-services.test.ts` supplies isolated grants and local transports. It checks search parameters, contact lookup, mail actions, the approval boundary and Kruit isolation. An installed service is not proof of live authorization. Test delayed upgrades, mismatched catalog and execution credentials, revoked mail access and interrupted job receipts before release.

## Provider checks

The [Exa run lifecycle](https://exa.ai/docs/reference/agent-api/create-a-run) and [concurrency guidance](https://exa.ai/docs/agent/best-practices) inform the continuation and dispatch tests. Only a completed, owned run can be continued. With a synthetic one-second delay on saved-profile grading, the first fresh save moved from 1,111 to 155 ms and the first grade from 1,149 to 199 ms. Quick completion was 1,192 vs 1,144 ms. This measures overlap on injected data. Model time, browser rendering and live search time remain unmeasured.

Use [Instantly test mail](https://developer.instantly.ai/api-reference/email/send-a-test-email) for previews and the [original email identity](https://developer.instantly.ai/api-reference/email/reply-to-an-email) for replies. Compare [ContactOut](https://api.contactout.com/), [LeadMagic](https://leadmagic.io/docs/api-reference/personal-email-finder) and [FullEnrich](https://docs.fullenrich.com/api/v1/contact/enrich/bulk/get) fixtures against the provider status, address, credit and job fields. Keep unknown outcomes separate from confirmed misses. These checks used simulated responses.

## Stage acceptance

In a fixed-revision rerun, two of the 17 product cases failed. A crash left only the SDK title on disk. The worker now opens an unused native ID when there is no saved turn or open card. A second permission deferral could reopen a stopped card on a later notification. The original call now waits on its own permission checkpoint. After repair the original 17 passed. The extended run passed 19/19 including a mid-read "no just the later one" and typed "按改过的那个吧". The added cases check notes arriving during the same turn and queued requests handled on separate turns. These assert transport and state under controlled responses. The 14 `terse-recruiter` browser plays in the acceptance README are separate live-model checks and remain ungraded.

The release owner should verify the exact combined revision, migration and runtime versions first. Use isolated internal accounts and recipients. Exercise varied requests and unseen paraphrases with a live model, covering vague instructions, source URLs and images, steering, independent subtasks, role handoff and recovery after restart. Verify the requested final state from both chat and the page after each action. Measure time to first response, first visible graded person and final result separately. Check that an answered question and a sent reply each have their own receipts. Any cross-role leak, unapproved send, duplicate charge, lost instruction or stale shortlist blocks release. Local results cannot establish live model quality or supplier delivery.

# Gate evidence implementation plan

**Goal:** Stop attributing provider success and candidate deliveries to evidence that does not prove them.

**Architecture:** Keep the existing journey gate and mailbox observer. Preserve unknown tool outcomes, avoid deriving provider proof from a journey score, and scope delivered mail to the role whose card was approved. Offline fixtures prove branching only.

**Sources:** Existing structured provider originals and approval cards in the candidate actor harness; https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents (evaluate outcomes and inspect traces).

**Constraints:** No stage writes, sends, account cleanup, deployments or merges. No raw private handoff in the repository. Historical runs are not current evidence.

## Tasks

- [x] Exercise the documented plain Node entry point without an inherited loader or credentials. Import the existing HTML converter directly from core so Node does not load the adapter dependency graph. See [Node's TypeScript module resolution rules](https://nodejs.org/api/typescript.html#importing-typescript-files).
- [x] Add red tests for a successful journey with no provider outcome and a search with no independent judge proof.
- [x] Replace journey-level provider inference with conservative observed tool failures; absent success evidence remains not run.
- [x] Add red tests for another role delivering to the same candidate after this approval.
- [x] Bind the existing mailbox observer to the approved role's campaign and sender from the shared records read.
- [x] Run the focused Node suites and standard check; report live provider and reply notification acceptance as not run.

## Review focus

Missing/paused tool status; search without grades; accepted mail without receipt; other-role delivery to the same person; reply without the matching original.

Implementation uses the existing provider originals and mailbox observer. Positive integration evidence and complete Stage acceptance remain unverified, not promoted from these fixture checks.

## Exact reply-chain follow-through

- [x] Reuse the existing structured reviewed email fields for the approval fingerprint.
- [x] Match the independent current approval, sent receipt, provider original and immutable reply parent.
- [x] Require the delivered native input and same-run visible message in the owning role.
- [x] Reject old approvals, another role's mail, unconsumed inputs and absent snapshots with offline fixtures.
- [x] Exclude fixture, wrong-version and score-only mailbox runs from history graduation.
- [x] Connect the existing actor-scoped RPC and live-stream collector and test it with synthetic records.
- [x] Apply a 9/10 minimum only to the three P1 journeys and exclude incomplete/fixture history.
- [ ] Obtain the missing campaign message receipt, native input linkage and real test-recipient readback through their existing owners, then obtain authorized Stage evidence.

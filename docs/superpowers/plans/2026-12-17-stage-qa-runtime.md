# Stage QA runtime isolation

**Goal** — Keep a disposable Stage recruiter on its assigned model lease throughout an SDK session, including an optional reply check.

**Mechanism** — Use the [SDK process environment](https://code.claude.com/docs/en/agent-sdk/secure-deployment) the driver already constructs. Read the Stage actor's own account through the existing client. A dedicated test account needs a valid live route before opening a peer, including on resume. Keep the loopback endpoint and its credential together for that peer. The deployment judge stays in place. Before each independent reply check request an authenticated reservation from that same local lease, with no message text or provider credential in the request. Keep the reservation even on an ambiguous response. Never retry against a shared key.

**Verification** — Remove an enrollment after a successful precheck, use malformed and expired routes, refuse a reservation and verify that no check is sent. Verify the ordinary and production paths. Use local, synthetic inputs with no provider requests. Release operators must review both the lease command and matching runtime before starting a real Stage run. Preserve gates, approval, rollback and production exclusion rules. A tool update alone cannot change an existing worker.

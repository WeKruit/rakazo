# Stage QA runtime isolation

**Goal** — Keep a disposable Stage recruiter on its assigned model lease throughout an SDK session, including an optional reply check.

**Mechanism** — Use the [SDK process environment](https://code.claude.com/docs/en/agent-sdk/secure-deployment) the driver already constructs. Derive the requirement from the authenticated signing-name read. Only the test environment selects the address and the read returns a boolean in its place. Validate the existing peer’s gateway before SDK launch, including on resume. Peer discovery and role handoff are unchanged. Keep the loopback endpoint and its credential together for that peer. The deployment judge stays in place. Before each independent reply check request an authenticated reservation from that same local lease, with no message text or provider credential in the request. Keep the reservation even on an ambiguous response. Never retry against a shared key.

**Verification** — Remove an enrollment after a successful precheck, use malformed and expired routes, refuse a reservation and verify that no check is sent. Verify the ordinary and production paths. Use local, synthetic inputs with no provider requests. Release operators must review both the lease command and matching runtime before starting a real Stage run. Preserve gates, approval, rollback and production exclusion rules. A tool update alone cannot change an existing worker.

**Controlled identities** — In the test environment the exact disposable Tab, leased-memory and leased-template-then-send account formats require metered enrollment. These accounts need the coordinated lease tool before this runtime goes live. Check the actor, original binding digest, generation, age and authenticated reservation capability before opening or resuming the SDK, before each queued input and before a reply check. Reject lost or replaced bindings on an already running peer as well. Ordinary identities keep their current routing. The separate full gate runs template-then-send without the quick enrollment hook, so its original untagged fixture must remain unaffected.

## Workspace identity on a budgeted route

- [x] Reproduce a second space opening the same enrolled route, including peer reuse.
- [x] Check the authenticated session space against the write-once claim from the operator. Verify before SDK admission, subsequent turns and independent reply reservations.
- [x] Exercise both sides of the protocol with the local lease fixture and rerun gateway tests. No changes to peer discovery, the SDK protocol or scoring.

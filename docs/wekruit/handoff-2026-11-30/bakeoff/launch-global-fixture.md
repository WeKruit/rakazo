# Shared staging CRM and interview acceptance

The shared staging readback uses two fixed roles under the same internal identity and Space. On November 30, the public readiness endpoint identified revision `f23e5b31`. The authenticated role workspaces identified both roles as product roles. A separate read-only inventory of staging PostgreSQL found zero CRM bindings and zero completed scheduling bookings for those two roles. The other three explicitly marked internal roles also had zero of each.

The normal release command failed after 328 seconds with `Interview has no actual events`. Independent comparison of the captured API responses using the official field projections found all 18 global and role-filtered values identical. Twelve of the 18 contain the minimum records required by their individual view checks. Both interviews and four more views on the second role lack the required source history.

## Scoped product data

Each role had its own saved job brief, one inactive routine targeted to its own thread, and one open reminder. The scoped calls used the same authenticated account as the release verifier.

| Recruiter view | First fixed role | Second fixed role |
| --- | --- | --- |
| Routines | 1 | 1 |
| Brief | 2 nonempty fields | 1 nonempty field |
| Feedback | 1 record | 0 |
| Shortlist | 1 shortlisted person | 0 |
| Contacts | 176 saved people, 50 on the first page | 81 saved people, 50 on the first page |
| Sequence | 1 campaign lead, 1 sent, 0 opened, 1 reply | No campaign or provider metrics |
| Inbox | 1 received message | 0, source marked unsupported |
| Interview | 0 events, 0 completed plans | 0 events, 0 completed plans |
| Tasks | 1 open reminder | 1 open reminder |

The contacts gate requires actual saved people. The accessible correspondence contact list was empty for both fixtures. The first role lacked the interview history. The second also lacked feedback, shortlist, campaign and inbox history. Even with content for every view, the final role-kind assertion requires a genuine CRM role as well as a product role.

## Shared staging sources

The role-scoped `recruiting/crmData` membership read returned one ready source and one organization in each role. The membership had neither the established isolated fixture organization's ID nor a test, fixture, demo or sandbox designation in its name. The tenant had the configured first-party CRM connector and a Google Calendar connector. The presence of a connector or membership alone establishes neither a synthetic organization nor an authorized test calendar.

The Modal `test` inventory identified `wekruit-recruiting-test-config` and `wekruit-recruiting-test-db`. The running service has a first-party CRM endpoint and an OIDC issuer. Neither matches the isolated test provider. The repository's synthetic CRM checks on loopback, installs a process-local transport, and authorizes one test organization. The normal product accepts CRM memberships only from the deployment's pinned first-party endpoint. A custom per-account tool URL cannot turn the offline organization into a staging CRM source.

Completing this shared gate requires a **CRM tenant administrator** to designate a synthetic organization and member grant served by staging's trusted provider, and a **calendar integration owner** to identify a private synthetic calendar reachable by the same test account. The **release fixture owner** can then populate a product role and a separate CRM role under that account through their authorized provider paths and supply both IDs to the existing readback. No test-service registration, role reassignment, calendar booking or external message was performed on shared staging during this inspection.

## Evidence boundaries

A fresh local PostgreSQL database, a separate Graphile worker and the current working tree passed all 18 official comparisons during this audit. Both role kinds stayed in one synthetic tenant. The independently operated Modal test service previously passed the same 18 comparisons against its isolated providers. The normal product obtained CRM membership, role, candidates and role-specific correspondence over HTTP/MCP. The independent seed supplied synthetic scheduling and campaign history. Those records live in the isolated service. The official shared-staging gate reads the records belonging to its own two fixed roles.

The source and requirements are in [Global recruiting acceptance](../../GLOBAL-RECRUITING-ACCEPTANCE.md), the [release verifier](../../../../infra/acceptance/global-recruiting.mjs), the [isolated CRM fixture](../../../../packages/testkit/src/journey-crm.ts) and the [synthetic end-to-end entry point](../../../../infra/acceptance/fixtures/global-recruiting-offline.mjs). Raw role-scoped API projections and sanitized infrastructure facts from this inspection are held privately in `/tmp/rakazo-global-fixture-final`.

# Plan 11 data isolation: state after 11c (2026-11-30)

- 11a (#1983): RLS on 78 tables. 11b (#2022): session tools on the actor role. 11c (#2050, stage 8b6472c8): the whole session (load, storage, lease, projection, memory, events) on the actor role; cross-account sender checks and the monthly spend total answer through SECURITY DEFINER functions (migration 20261130030000_actor_cross_account_facts, applied by the release step).
- Active only where ACTOR_DATABASE_URL is set (worker and API share it). Rollback: unset it.

## Still on the privileged connection, by design (service-role pattern)
Graphile job queue; the session host's claim of whose session to drive; background job handlers and the reconciler; start-up crew provisioning; sign-in, OAuth and webhooks (no account identity yet); push tokens; agent home storage (system-only tables).

## Since then
- #2055 (96be4b28): RLS on recruiting_role_campaigns, recruiting_sending_mailboxes, child_jobs.
- #2064 (a99211d5): RLS on every remaining user table (92 protected tables); the deployment owner's actions on other accounts use the privileged client.

## Open
- Decided 11-30 03:44: the cross-account agent network (connect_agent, message_agent) is retired; the developer-features thread removes it.
- Staging verification after the next deploy with ACTOR_DATABASE_URL.
- threads/cancelTask on another account's test copy answers 400 instead of refusing (same with RLS off).

## Not verified yet
Staging: needs one deploy with ACTOR_DATABASE_URL set, then a role session that searches and lists candidates.

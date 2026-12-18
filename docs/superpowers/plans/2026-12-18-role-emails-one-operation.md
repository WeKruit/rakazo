# Role emails: one operation for the Emails page and the agent

**Goal:** the role's Emails page and the agent read and change the same set of role emails through the same writes (UI/chat parity, gap board K14; `apps/api/src/agent-parity.ts` lists `recruiting.sequenceDraft` as the last open gap).

**Today:** the page (`SequenceEditor` → `recruiting.sequenceDraft` → `executeRecruitingSequence`) saves with the service-only writes `create_role_draft` / `update_role_draft`. They edit only a draft and keep one effect per revision. The page also lists every campaign bound to the role, including secondary `:campaign:<id>` bindings. The agent saves with `ensure_role_campaign` (before sending) and `change_role_emails` (after sending, behind its card), one set per role under the role lock.

**Decision:** pending on the maintainer's card (recommended: one set per role).

## Steps

1. `executeRecruitingSequence` `create`/`save` call `ensure_role_campaign` with the draft's steps (the role's binding, its lock, its step rules: blank follow-up subject = reply in thread, `{{firstName}}` fill). A `save` on a role that is sending calls `change_role_emails`, with the page's confirm press as the approval: a `confirmedOn: "page"` receipt carrying the expected revision, as `send_now` already does.
2. `read` reads the role's primary binding only. The page shows that one set. Drop the campaign picker and the status words; keep pause, send now and reply interest (`pause_campaign`, `activate_campaign send_now`, `update_lead_interest`: already the agent's own writes).
3. Remove `clone` (no web caller), `create_role_draft`, `update_role_draft`, `get_role_draft` and `clone_role_draft` once nothing calls them, with their tests (P10: no leftovers).
4. `agent-parity.ts`: `recruiting.sequenceDraft` names `ensure_role_campaign`; `OPEN_GAPS` drops to 0.
5. Tests: the existing sequence tests move to the new path (red first for the sending-role save); the role-chat-cards e2e plus a stage walk: edit emails on the page, ask Kruit to show the role's emails, see the same text; change one follow-up on the page while sending, confirm, check the next mail in the test inbox.

## Not in scope

The copy and look of the email card (email thread), sending addresses.

SET statement_timeout = 0;
-- Replies to candidates are always confirmed on their card (maintainer decision 2026-12-18):
-- standing "send replies without asking" choices no longer apply, so they are removed.
DELETE FROM "action_approval_rules"
WHERE "matchKind" = 'role_send' AND "matchValue" LIKE '%:reply';

SET statement_timeout = 0;

-- Home's setup read and the "Get my address" claim read and write the account's own address
-- request (account_mailbox_orders), and the Usage page reads its purchases, as the signed-in actor.
-- On production the actor role has only the privileges migrations grant it, so every Home setup
-- read failed with "permission denied for table account_mailbox_orders". Both tables take the
-- same account-scoped actor isolation as sending_mailbox_assignments (rows by "userId"), and the
-- four row commands that policy governs (as in 20261212150000_actor_grants).
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE account_mailbox_orders ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON account_mailbox_orders;
    CREATE POLICY rakazo_actor_isolation ON account_mailbox_orders FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
    ALTER TABLE account_mailbox_purchases ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON account_mailbox_purchases;
    CREATE POLICY rakazo_actor_isolation ON account_mailbox_purchases FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.account_mailbox_orders TO rakazo_actor;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.account_mailbox_purchases TO rakazo_actor;
  END IF;
END
$rls$;

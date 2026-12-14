-- Apply as the recruiting table owner, after first-batch.sql and the dedicated login exist.
BEGIN;
GRANT USAGE ON SCHEMA public TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_account_display_name(text) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_account_operator(text, text) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_account_plan(text) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_account_mailbox_count(text) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_account_contacted(text, text[]) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_claim_pool_mailbox(text, integer) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_release_pool_mailbox(text, text) TO rakazo_actor;
GRANT EXECUTE ON FUNCTION public.rakazo_mailbox_pool_left() TO rakazo_actor;
DO $grants$
DECLARE
  protected_table regclass;
BEGIN
  FOR protected_table IN
    SELECT c.oid::regclass FROM pg_catalog.pg_class c
    WHERE c.relnamespace='public'::regnamespace AND c.relrowsecurity
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polname='rakazo_actor_isolation')
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO rakazo_actor', protected_table);
  END LOOP;
END;
$grants$;
GRANT SELECT ON public.space_members, public.spaces, public.member TO rakazo_actor;
GRANT SELECT (id) ON public.organization TO rakazo_actor;
GRANT SELECT (id, "ownerUserId", "computerHost", "defaultModelProvider", "defaultModelId",
              "accountMonthlySpendCapUsd", "usageCreditsPerUsd", "usageGrossMargin", "senderSelfSetup", "sendingMailboxLimit")
  ON public.deployment_settings TO rakazo_actor;
GRANT SELECT ON public.recruiting_contact_lookup_facts TO rakazo_actor;
GRANT SELECT ON public.recruiting_companies TO rakazo_actor;
GRANT SELECT ON public.recruiting_pool_people, public.recruiting_pool_organizations TO rakazo_actor;
GRANT SELECT ON public.recruiting_sequence_receipts TO rakazo_actor;
COMMIT;

SET statement_timeout = 0;
-- Facts the restricted role cannot see under row-level security, because they span accounts
-- (plan step 11c). Each is a SECURITY DEFINER function that answers only for the account that
-- asks: when the request carries an actor identity (`app.user_id`/`app.space_id`), a call for any
-- other account returns nothing. They return booleans and totals, never another account's rows.

-- Whether an external-effect idempotency key is already held by a receipt of another account
-- (another Space, or a run of another user). Sender claims rely on it: a second account must not
-- take over an address the first one holds.
CREATE OR REPLACE FUNCTION public.rakazo_effect_key_held_elsewhere(p_key text, p_user text, p_space text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $held$
  SELECT EXISTS (
    SELECT 1 FROM public.external_effects e JOIN public.runs r ON r.id = e."runId"
    WHERE e."idempotencyKey" = p_key
      AND (e."spaceId" <> p_space OR r."spaceId" <> p_space OR r."userId" <> p_user)
  )
  WHERE p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    AND p_space = COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space)
$held$;

-- Whether a mailbox's past campaigns belong to this account alone: `owned` when one of this
-- account's campaigns on this server used it, `foreign` when any other account's did.
CREATE OR REPLACE FUNCTION public.rakazo_sender_campaign_ownership(p_email text, p_user text, p_space text, p_server text)
RETURNS TABLE ("owned" boolean, "foreign" boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $owned$
  SELECT
    COALESCE(bool_or(c."spaceId" = p_space AND c."runSpaceId" = p_space AND c."userId" = p_user AND c."serverId" = p_server), false),
    COALESCE(bool_or(c."spaceId" <> p_space OR c."runSpaceId" <> p_space OR c."userId" <> p_user), false)
  FROM (
    SELECT "spaceId", "spaceId" AS "runSpaceId", "userId", "mcpServerId" AS "serverId"
    FROM public.recruiting_role_campaigns WHERE lower(eaccount) = p_email
    UNION ALL
    -- One-off campaigns from before every email belonged to a role are still receipts.
    SELECT e."spaceId", r."spaceId", r."userId", e.request->>'serverId'
    FROM public.external_effects e JOIN public.runs r ON r.id = e."runId"
    WHERE e.kind = 'instantly_role_campaign' AND e.status = 'completed' AND lower(e.result->>'eaccount') = p_email
  ) c
  HAVING p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    AND p_space = COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space)
$owned$;

-- A person's spend this period in every Space they use, for the monthly account cap: the paid
-- ledger units plus each contact lookup's paid people at the contact-enrichment credit price.
CREATE OR REPLACE FUNCTION public.rakazo_account_spend(p_user text, p_since timestamp)
RETURNS TABLE ("ledgerUsd" double precision, "lookupsUsd" double precision)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $spend$
  SELECT
    (SELECT SUM(u."costUsd")::double precision FROM public.usage_records u
      WHERE u."userId" = p_user AND u."unit" IN ('tokens', 'credits', 'calls') AND u."createdAt" >= p_since),
    (SELECT SUM(public.usage_service_cost('fullenrich', 'credits', u."model",
        (public.usage_mcp_body(e."result")->'summary'->>'paid_lookups')::float8))::double precision
      FROM public.usage_records u
      JOIN public.external_effects e ON e."id" = substr(u."callId", 6)
      WHERE u."userId" = p_user AND u."unit" = 'calls' AND u."provider" = 'fullenrich'
        AND u."model" = 'native_find_emails' AND u."callId" LIKE 'call:%'
        AND u."createdAt" >= p_since
        AND jsonb_typeof(public.usage_mcp_body(e."result")->'summary'->'paid_lookups') = 'number')
  WHERE p_user = COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
$spend$;

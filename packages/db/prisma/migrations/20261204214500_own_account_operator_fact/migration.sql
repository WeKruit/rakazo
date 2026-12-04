SET statement_timeout = 0;

-- The actor can check its own verified operator status without reading auth profiles.
CREATE FUNCTION public.rakazo_account_operator(p_user text, p_domain text)
RETURNS TABLE (operator boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $account$
  SELECT u."emailVerified" IS TRUE
    AND right(lower(btrim(u.email)), length(p_domain) + 1) = '@' || p_domain
  FROM public."user" u
  WHERE u.id = p_user AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public."user"'::regclass), 'MEMBER')
  END
$account$;
REVOKE ALL ON FUNCTION public.rakazo_account_operator(text, text) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_account_operator(text, text) TO rakazo_actor;
  END IF;
END
$grants$;

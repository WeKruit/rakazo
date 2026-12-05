SET statement_timeout = 0;

-- The actor can check its own display name without reading auth profiles.
CREATE FUNCTION public.rakazo_account_display_name(p_user text)
RETURNS TABLE (name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $account$
  SELECT u.name
  FROM public."user" u
  WHERE u.id = p_user AND CASE
    WHEN nullif(current_setting('app.user_id', true), '') IS NOT NULL
      THEN current_setting('app.user_id', true) = p_user
    ELSE pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'public."user"'::regclass), 'MEMBER')
  END
$account$;
REVOKE ALL ON FUNCTION public.rakazo_account_display_name(text) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_account_display_name(text) TO rakazo_actor;
  END IF;
END
$grants$;

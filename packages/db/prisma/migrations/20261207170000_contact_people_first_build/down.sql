DROP FUNCTION IF EXISTS public.rakazo_queue_contact_people_build(text, text, boolean);
CREATE FUNCTION public.rakazo_queue_contact_people_build(p_user text, p_space text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $queue$
BEGIN
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  IF p_user <> COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    OR p_space <> COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space) THEN RETURN; END IF;
  PERFORM graphile_worker.add_job(
    identifier => 'recruiting_contacts.build',
    payload => json_build_object('userId', p_user, 'spaceId', p_space),
    queue_name => 'recruiting_contacts.build',
    run_at => now() + interval '5 seconds',
    max_attempts => 5,
    job_key => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    job_key_mode => 'preserve_run_at',
    priority => 10);
END;
$queue$;
REVOKE ALL ON FUNCTION public.rakazo_queue_contact_people_build(text, text) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_queue_contact_people_build(text, text) TO rakazo_actor;
  END IF;
END
$grants$;

-- An account whose Contacts read model was never built is waiting on a screen: its build runs
-- first (priority 0, now) instead of behind the deploy-time backfill of every account.
-- Each account gets its own job queue: one shared queue ran every account's build one at a
-- time (graphile-worker runs a named queue serially), so the backfill took hours.
DROP FUNCTION IF EXISTS public.rakazo_queue_contact_people_build(text, text);
CREATE FUNCTION public.rakazo_queue_contact_people_build(p_user text, p_space text, p_waiting boolean DEFAULT false)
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
    queue_name => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    run_at => CASE WHEN p_waiting THEN now() ELSE now() + interval '5 seconds' END,
    max_attempts => 5,
    job_key => 'recruiting_contacts.build:' || p_user || ':' || p_space,
    job_key_mode => CASE WHEN p_waiting THEN 'replace' ELSE 'preserve_run_at' END,
    priority => CASE WHEN p_waiting THEN 0 ELSE 10 END);
END;
$queue$;

REVOKE ALL ON FUNCTION public.rakazo_queue_contact_people_build(text, text, boolean) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT EXECUTE ON FUNCTION public.rakazo_queue_contact_people_build(text, text, boolean) TO rakazo_actor;
  END IF;
END
$grants$;

-- Builds still waiting on the old shared queue move to their account's queue.
DO $move$
BEGIN
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  EXECUTE $sql$
    SELECT count(*) FROM (
      SELECT graphile_worker.remove_job(j.key), public.rakazo_queue_contact_people_build(
        split_part(j.key, ':', 2), split_part(j.key, ':', 3))
      FROM graphile_worker.jobs j
      WHERE j.task_identifier = 'recruiting_contacts.build' AND j.locked_at IS NULL
        AND j.queue_name = 'recruiting_contacts.build'
    ) moved
  $sql$;
END
$move$;

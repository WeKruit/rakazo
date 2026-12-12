SET statement_timeout = 0;
-- The Contacts outbox must never make a writer wait. Its rows were unique per person, so a
-- change that recorded a person another open transaction had also recorded, or that a running
-- build had taken but not yet committed, waited for that transaction: on stage a send's status
-- update waited 120 s behind a slow build and was cancelled. Rows are now an append-only log (no
-- unique key, so an insert never conflicts with another transaction's row); one transaction still
-- records each person once, and the build reads the distinct people it takes.
ALTER TABLE recruiting_contact_people_pending DROP CONSTRAINT recruiting_contact_people_pending_pkey;
ALTER TABLE recruiting_contact_people_pending ADD COLUMN id BIGSERIAL PRIMARY KEY;
CREATE INDEX recruiting_contact_people_pending_owner_idx
  ON recruiting_contact_people_pending (user_id, space_id);

CREATE OR REPLACE FUNCTION public.rakazo_queue_contact_people_build(p_user text, p_space text,
  p_waiting boolean DEFAULT false, p_person_key text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog
AS $queue$
DECLARE
  recorded text := coalesce(current_setting('rakazo.contacts_pending', true), '');
  account text := p_user || ':' || p_space || ':';
  person text := COALESCE(p_person_key, '*');
BEGIN
  IF p_user <> COALESCE(NULLIF(current_setting('app.user_id', true), ''), p_user)
    OR p_space <> COALESCE(NULLIF(current_setting('app.space_id', true), ''), p_space) THEN RETURN; END IF;
  -- Once per person per transaction; a whole-account record covers every later one, and a
  -- transaction that touches very many people records the whole account instead.
  IF position(';' || account || '*;' IN ';' || recorded) = 0
    AND position(';' || account || person || ';' IN ';' || recorded) = 0 THEN
    IF length(recorded) > 100000 THEN person := '*'; END IF;
    INSERT INTO public.recruiting_contact_people_pending (user_id, space_id, person_key)
    VALUES (p_user, p_space, person);
    PERFORM set_config('rakazo.contacts_pending', recorded || account || person || ';', true);
  END IF;
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  -- One job per account per transaction; the outbox rows say what it rebuilds.
  IF position((p_user || ':' || p_space || ';') IN coalesce(current_setting('rakazo.contacts_queued', true), '')) > 0
    AND NOT p_waiting THEN RETURN; END IF;
  PERFORM set_config('rakazo.contacts_queued',
    coalesce(current_setting('rakazo.contacts_queued', true), '') || p_user || ':' || p_space || ';', true);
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

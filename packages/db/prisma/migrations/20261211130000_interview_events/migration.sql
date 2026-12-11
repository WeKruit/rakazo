SET statement_timeout = 0;

-- Each role's interviews as its last calendar read assembled them, one row per interview, so the
-- Interview page reads every role's interviews in one statement instead of assembling them per
-- request from the calendar, scheduling records and reply records (stage 12-11: 148 statements for
-- five roles). The read row per role says how that assembly went; it is written only when what the
-- page shows changed, so its trigger signal means "re-read".
CREATE TABLE recruiting_interview_reads (
  "roleId" text PRIMARY KEY REFERENCES recruiting_roles(id) ON DELETE CASCADE,
  "userId" text NOT NULL,
  "spaceId" text NOT NULL,
  "threadId" text NOT NULL,
  status text NOT NULL,
  digest text NOT NULL,
  -- The rest of the page's read for the role (connections, contacts, reply outcomes) and its
  -- interview plans, as the assembly returned them; the interviews themselves are rows below.
  correspondence jsonb NOT NULL,
  scheduling jsonb,
  "checkedAt" timestamp(3)
);

CREATE TABLE recruiting_interview_events (
  "roleId" text NOT NULL REFERENCES recruiting_interview_reads("roleId") ON DELETE CASCADE,
  "eventId" text NOT NULL,
  "userId" text NOT NULL,
  "spaceId" text NOT NULL,
  start timestamp(3) NOT NULL,
  event jsonb NOT NULL,
  PRIMARY KEY ("roleId", "eventId")
);
CREATE INDEX recruiting_interview_events_role_start ON recruiting_interview_events ("roleId", start);

ALTER TABLE recruiting_interview_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruiting_interview_events ENABLE ROW LEVEL SECURITY;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    CREATE POLICY rakazo_actor_isolation ON recruiting_interview_reads FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
    CREATE POLICY rakazo_actor_isolation ON recruiting_interview_events FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_interview_reads, recruiting_interview_events TO rakazo_actor;
  END IF;
END
$rls$;

CREATE TRIGGER recruiting_interview_reads_signal_change AFTER INSERT OR UPDATE OR DELETE ON recruiting_interview_reads
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

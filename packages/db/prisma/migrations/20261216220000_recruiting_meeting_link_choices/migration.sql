SET statement_timeout = 0;

-- How each recruiter's interview video links are made (docs/superpowers/plans/2026-12-16-meeting-link-provider.md).
CREATE TABLE "recruiting_meeting_link_choices" (
    "user_id" TEXT NOT NULL,
    "space_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recruiting_meeting_link_choices_pkey" PRIMARY KEY ("user_id","space_id")
);

CREATE INDEX "recruiting_meeting_link_choices_space_id_idx" ON "recruiting_meeting_link_choices"("space_id");

ALTER TABLE "recruiting_meeting_link_choices" ADD CONSTRAINT "recruiting_meeting_link_choices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_meeting_link_choices" ADD CONSTRAINT "recruiting_meeting_link_choices_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_meeting_link_choices ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_meeting_link_choices;
    CREATE POLICY rakazo_actor_isolation ON recruiting_meeting_link_choices FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_meeting_link_choices TO rakazo_actor;
  END IF;
END
$rls$;

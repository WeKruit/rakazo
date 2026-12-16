SET statement_timeout = 0;

-- Today items the recruiter cleared by hand (docs/superpowers/plans/2026-12-15-today-and-no-reply-reminders.md).
CREATE TABLE "recruiting_today_cleared" (
    "user_id" TEXT NOT NULL,
    "space_id" TEXT NOT NULL,
    "item_key" TEXT NOT NULL,
    "cleared_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_today_cleared_pkey" PRIMARY KEY ("user_id","space_id","item_key")
);

CREATE INDEX "recruiting_today_cleared_space_id_idx" ON "recruiting_today_cleared"("space_id");

ALTER TABLE "recruiting_today_cleared" ADD CONSTRAINT "recruiting_today_cleared_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_today_cleared" ADD CONSTRAINT "recruiting_today_cleared_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_today_cleared ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_today_cleared;
    CREATE POLICY rakazo_actor_isolation ON recruiting_today_cleared FOR ALL
    USING (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '') AND space_id = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_today_cleared TO rakazo_actor;
  END IF;
END
$rls$;

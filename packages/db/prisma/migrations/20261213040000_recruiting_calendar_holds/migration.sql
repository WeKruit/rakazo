SET statement_timeout = 0;

-- Private holds on the recruiter's calendar for interview times proposed to a candidate, from the
-- send of the reply that proposed them until that candidate's booking (or newer proposals).
CREATE TABLE "recruiting_calendar_holds" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "candidateEmail" TEXT NOT NULL,
    "calendarSourceId" TEXT NOT NULL,
    "replyEffectId" TEXT NOT NULL,
    "eventId" TEXT,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "recruiting_calendar_holds_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "recruiting_calendar_holds_role_idx" ON "recruiting_calendar_holds"("userId", "spaceId", "roleId", "status");
CREATE UNIQUE INDEX "recruiting_calendar_holds_reply_start_key" ON "recruiting_calendar_holds"("replyEffectId", "startAt");

ALTER TABLE "recruiting_calendar_holds" ADD CONSTRAINT "recruiting_calendar_holds_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_calendar_holds ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_calendar_holds;
    CREATE POLICY rakazo_actor_isolation ON recruiting_calendar_holds FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_calendar_holds TO rakazo_actor;
  END IF;
END
$rls$;

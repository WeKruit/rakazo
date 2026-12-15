SET statement_timeout = 0;

-- What came of each interview (round, outcome, feedback, next step), one row per role and calendar
-- event (docs/superpowers/plans/2026-12-15-interview-rounds-and-feedback.md).
CREATE TABLE "recruiting_interview_outcomes" (
    "roleId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "candidateKey" TEXT,
    "round" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "feedback" TEXT,
    "nextStep" TEXT,
    "recordedBy" TEXT NOT NULL,
    "sourceMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recruiting_interview_outcomes_pkey" PRIMARY KEY ("roleId", "eventId")
);

CREATE INDEX "recruiting_interview_outcomes_userId_spaceId_roleId_idx" ON "recruiting_interview_outcomes"("userId", "spaceId", "roleId");

ALTER TABLE "recruiting_interview_outcomes" ADD CONSTRAINT "recruiting_interview_outcomes_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_interview_outcomes ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_interview_outcomes;
    CREATE POLICY rakazo_actor_isolation ON recruiting_interview_outcomes FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_interview_outcomes TO rakazo_actor;
  END IF;
END
$rls$;

CREATE TRIGGER recruiting_interview_outcomes_signal_change AFTER INSERT OR UPDATE OR DELETE ON recruiting_interview_outcomes
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

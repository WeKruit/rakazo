SET statement_timeout = 0;

-- The recruiter's own star on a person (one role, or account-wide "keep warm") and contacts they
-- had outside product mail (docs/superpowers/plans/2026-12-15-keep-warm-and-client-handoff.md).
CREATE TABLE "recruiting_candidate_focus" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "roleId" TEXT,
    "candidateKey" TEXT NOT NULL,
    "reason" TEXT,
    "createdByBotId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recruiting_candidate_focus_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "recruiting_candidate_focus_owner_role_person_key" ON "recruiting_candidate_focus"("spaceId", "ownerUserId", "roleId", "candidateKey") NULLS NOT DISTINCT;
CREATE INDEX "recruiting_candidate_focus_spaceId_ownerUserId_candidateKey_idx" ON "recruiting_candidate_focus"("spaceId", "ownerUserId", "candidateKey");
CREATE INDEX "recruiting_candidate_focus_ownerUserId_idx" ON "recruiting_candidate_focus"("ownerUserId");
CREATE INDEX "recruiting_candidate_focus_roleId_idx" ON "recruiting_candidate_focus"("roleId");

ALTER TABLE "recruiting_candidate_focus" ADD CONSTRAINT "recruiting_candidate_focus_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_candidate_focus" ADD CONSTRAINT "recruiting_candidate_focus_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_candidate_focus" ADD CONSTRAINT "recruiting_candidate_focus_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "recruiting_contact_touches" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "roleId" TEXT,
    "candidateKey" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "happenedAt" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "nextStep" TEXT,
    "closedReminderIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdByBotId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_contact_touches_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "recruiting_contact_touches_spaceId_ownerUserId_candidateKey_happenedAt_idx" ON "recruiting_contact_touches"("spaceId", "ownerUserId", "candidateKey", "happenedAt");
CREATE INDEX "recruiting_contact_touches_ownerUserId_idx" ON "recruiting_contact_touches"("ownerUserId");
CREATE INDEX "recruiting_contact_touches_roleId_idx" ON "recruiting_contact_touches"("roleId");

ALTER TABLE "recruiting_contact_touches" ADD CONSTRAINT "recruiting_contact_touches_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_contact_touches" ADD CONSTRAINT "recruiting_contact_touches_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_contact_touches" ADD CONSTRAINT "recruiting_contact_touches_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "recruiting_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['recruiting_candidate_focus', 'recruiting_contact_touches'] LOOP
    IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
               WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('DROP POLICY IF EXISTS rakazo_actor_isolation ON %I', t);
      EXECUTE format($p$CREATE POLICY rakazo_actor_isolation ON %I FOR ALL
        USING ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
        WITH CHECK ("ownerUserId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))$p$, t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO rakazo_actor', t);
    END IF;
  END LOOP;
END
$rls$;

CREATE TRIGGER recruiting_candidate_focus_signal_change AFTER INSERT OR UPDATE OR DELETE ON recruiting_candidate_focus
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER recruiting_contact_touches_signal_change AFTER INSERT OR UPDATE OR DELETE ON recruiting_contact_touches
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

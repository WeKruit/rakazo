SET statement_timeout = 0;

-- Role context and company context (docs/superpowers/plans/2026-12-18-company-and-role-context.md).
-- One account's context for a client company (the section its roles are filed under): the same
-- facts as the shared recruiting_companies row, in this account's words, plus how to pitch it and
-- whether outreach keeps the name hidden (then the descriptor stands in for it).
CREATE TABLE "recruiting_client_companies" (
    "sectionId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "website" TEXT,
    "linkedinUrl" TEXT,
    "industry" TEXT,
    "description" TEXT,
    "pitch" TEXT,
    "hideName" BOOLEAN NOT NULL DEFAULT false,
    "descriptor" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruiting_client_companies_pkey" PRIMARY KEY ("sectionId")
);

CREATE INDEX "recruiting_client_companies_spaceId_userId_idx" ON "recruiting_client_companies"("spaceId", "userId");

ALTER TABLE "recruiting_client_companies" ADD CONSTRAINT "recruiting_client_companies_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "bot_sections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_client_companies" ADD CONSTRAINT "recruiting_client_companies_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "recruiting_client_companies" ADD CONSTRAINT "recruiting_client_companies_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE recruiting_client_companies ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_client_companies;
    CREATE POLICY rakazo_actor_isolation ON recruiting_client_companies FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_actor') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_client_companies TO rakazo_actor;
  END IF;
END
$rls$;

-- An edit from the page or the role agent refreshes every open page of the account.
CREATE TRIGGER "recruiting_client_companies_signal_change"
AFTER INSERT OR UPDATE OR DELETE ON "recruiting_client_companies"
FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

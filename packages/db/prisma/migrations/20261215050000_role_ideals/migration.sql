SET statement_timeout = 0;

-- A role version's soft preferences beyond its requirements: ideal people, companies and
-- industries (docs/superpowers/plans/2026-12-15-role-ideals-and-preferences.md). Existing versions
-- have none.
ALTER TABLE "recruiting_role_revisions" ADD COLUMN "ideals" JSONB NOT NULL DEFAULT '{}';

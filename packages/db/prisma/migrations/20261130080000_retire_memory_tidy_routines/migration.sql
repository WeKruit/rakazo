SET statement_timeout = 0;
-- The nightly memory tidy was retired (#2070): its skill is gone, so its routines stop.
-- Rows are kept (runs still point at them); a copy goes to a backup table first.
CREATE TABLE IF NOT EXISTS "backup_tidy_routines_20261130" AS
  SELECT * FROM "routines" WHERE "name" = 'Nightly memory tidy';

UPDATE "routines"
SET "active" = false, "nextRunAt" = NULL
WHERE "name" = 'Nightly memory tidy' AND "active";

-- Turns back on the tidy routines that were active before the migration, from the backup.
UPDATE "routines" AS r
SET "active" = true, "nextRunAt" = b."nextRunAt"
FROM "backup_tidy_routines_20261130" AS b
WHERE r."id" = b."id" AND b."active";

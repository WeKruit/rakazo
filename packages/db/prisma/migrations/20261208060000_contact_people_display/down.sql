-- Reverse of migration.sql.
ALTER TABLE recruiting_contact_people_builds DROP COLUMN IF EXISTS people;
ALTER TABLE recruiting_contact_people
  DROP COLUMN IF EXISTS roles,
  DROP COLUMN IF EXISTS note_key,
  DROP COLUMN IF EXISTS linkedin_url;

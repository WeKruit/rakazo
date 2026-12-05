SET statement_timeout = 0;
-- Find the owners of an observed delivery address without opening every saved profile
-- in its role. Rows without an address are irrelevant to identity reconciliation.
CREATE INDEX recruiting_saved_profiles_owner_address_idx ON recruiting_saved_profiles
("spaceId", "ownerUserId", md5(lower(btrim(profile->>'email'))))
WHERE profile->>'email' IS NOT NULL;

CREATE INDEX recruiting_occurrences_role_address_idx ON recruiting_candidate_occurrences
("roleId", md5(lower(btrim(email)))) WHERE email IS NOT NULL;

CREATE INDEX recruiting_crm_contacts_owner_address_idx ON recruiting_crm_contacts
("spaceId", "userId", md5(lower(btrim(email))))
WHERE "archivedAt" IS NULL AND email IS NOT NULL;

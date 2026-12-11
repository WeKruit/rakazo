-- Run standalone: CONCURRENTLY cannot execute inside a transaction block.
-- The mail counts look up each role candidate's saved profile email; only profiles with an email
-- are useful, so this small covering index answers them without visiting the profile heap.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "recruiting_saved_profiles_email_idx"
ON "recruiting_saved_profiles"("spaceId", "ownerUserId", "personKey") INCLUDE (email)
WHERE email IS NOT NULL;

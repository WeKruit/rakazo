SET statement_timeout = 0;

-- The original sending run identifies the recruiter who placed an existing address hold.
UPDATE external_effects e
SET "idempotencyKey" = 'outreach-contact-stop:[' || to_json(e."spaceId")::text || ',' ||
  to_json(r."userId")::text || ',' || to_json(lower(btrim(e.request->>'email')))::text || ']'
FROM runs r
WHERE r.id=e."runId" AND r."spaceId"=e."spaceId" AND e.kind='outreach_contact_stop'
  AND e."idempotencyKey"='outreach-contact-stop:' || e."spaceId" || ':' || lower(btrim(e.request->>'email'));

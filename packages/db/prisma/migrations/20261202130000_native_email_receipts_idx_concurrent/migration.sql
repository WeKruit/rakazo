-- The account directory reads completed email lookups in receipt order. Under actor RLS
-- a space-keyed partial index excludes unrelated runs before checking the route and its owner.
CREATE INDEX CONCURRENTLY "external_effects_native_email_receipts_idx"
ON external_effects ("spaceId", "createdAt" DESC, id DESC)
WHERE status = 'completed' AND usage_catalog_route(request)->>'toolName' = 'native_find_emails';

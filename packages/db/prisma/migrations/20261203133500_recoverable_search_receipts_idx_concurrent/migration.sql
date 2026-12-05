-- Run standalone so reads and writes can continue during the index build.
-- Recovery also revisits collected terminal receipts whose results still need delivery.
CREATE INDEX CONCURRENTLY "external_effects_recoverable_search_receipts"
  ON external_effects ("createdAt", id)
  WHERE status = 'completed' AND result ? 'recruitingSearchBinding'
    AND result #>> '{recruitingSearchBinding,creationKey}' = "idempotencyKey"
    AND (NOT result ? 'recruitingCollectionEffectId' OR result ? 'recruitingTerminalEffectId');

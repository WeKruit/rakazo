SET statement_timeout = 0;
-- A role's cards are shown only in its own conversation (the maintainer's decision 11-29). The
-- copies once shown in the conversation that gave the role its work close; each source card stays
-- open in the role's conversation.
UPDATE messages
SET "updatedAt" = now(), blocks = (
  SELECT jsonb_agg(
    CASE
      WHEN b->>'kind' = 'ask' AND b ? 'answerTarget' AND coalesce(b->>'status', '') NOT IN ('answered', 'expired')
        THEN jsonb_set(b, '{status}', '"expired"')
      ELSE b
    END
    ORDER BY ord
  )
  FROM jsonb_array_elements(blocks) WITH ORDINALITY AS t(b, ord)
)
WHERE "clientNonce" LIKE 'delegated-ask:%'
  AND jsonb_typeof(blocks) = 'array'
  AND blocks @> '[{"kind": "ask"}]';

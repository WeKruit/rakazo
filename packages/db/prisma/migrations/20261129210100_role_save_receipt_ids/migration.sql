SET statement_timeout = 0;
-- A completed role save keeps only its outcome and which role revision it saved; the role is
-- read from its own record. Rewrites older receipts that carried a full copy of the role.
UPDATE "external_effects"
SET "result" = jsonb_build_object(
  'status', "result"->'status',
  'changed', "result"->'changed',
  'source', COALESCE("result"->'source', 'null'::jsonb),
  'roleId', COALESCE("result"->'workspace'->'role'->'id', 'null'::jsonb),
  'roleRevisionId', COALESCE("result"->'workspace'->'revision'->'id', 'null'::jsonb)
)
WHERE "kind" = 'recruiting_role'
  AND "status" = 'completed'
  AND jsonb_typeof("result") = 'object'
  AND "result" ? 'workspace';

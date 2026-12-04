-- Reverse of migration.sql: puts a role copy back into each role save receipt, built from the
-- saved revision row and the role row as they are now. The exact earlier bytes come back only
-- from the backup taken before the migration ran.
UPDATE "external_effects" e
SET "result" = jsonb_build_object(
  'status', e."result"->'status',
  'changed', e."result"->'changed',
  'source', e."result"->'source',
  'workspace', CASE WHEN v.id IS NULL THEN 'null'::jsonb ELSE jsonb_build_object(
    'role', jsonb_build_object(
      'id', r.id, 'spaceId', r."spaceId", 'userId', r."userId",
      'sourceThreadId', r."sourceThreadId", 'title', r.title,
      'revision', v.revision, 'currentRevisionId', v.id
    ),
    'revision', jsonb_build_object(
      'id', v.id, 'roleId', v."roleId", 'revision', v.revision,
      'sourceRefs', v."sourceRefs", 'criteria', v.criteria, 'preferences', v.preferences,
      'definitionQuestions', v."definitionQuestions", 'brief', v.brief,
      'createdAt', to_char(v."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  ) END
)
FROM "external_effects" k
LEFT JOIN "recruiting_role_revisions" v ON v.id = k."result"->>'roleRevisionId'
LEFT JOIN "recruiting_roles" r ON r.id = v."roleId"
WHERE e.id = k.id
  AND e."kind" = 'recruiting_role'
  AND e."status" = 'completed'
  AND jsonb_typeof(e."result") = 'object'
  AND e."result" ? 'roleRevisionId';

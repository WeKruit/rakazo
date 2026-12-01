SET statement_timeout = 0;
-- A person's verdict and grade for a role are stored once, on their recruiting_candidates row
-- (plan step 16 class E, audit 11 D8 and D9). Back up recruiting_candidates before applying;
-- down.sql drops the columns again (receipts and messages are untouched, so nothing is lost).
ALTER TABLE "recruiting_candidates"
  ADD COLUMN IF NOT EXISTS "verdict" JSONB,
  ADD COLUMN IF NOT EXISTS "grade" TEXT,
  ADD COLUMN IF NOT EXISTS "gradedPageId" TEXT;

-- The first grade a search gave each person (P2): their earliest saved row with one of the four
-- grade words. Letter grades and other values are no grade.
WITH first AS (
  SELECT DISTINCT ON (o."roleId", o."candidateKey") o."roleId", o."candidateKey", o."pageId",
    CASE WHEN jsonb_typeof(o."matchFields"->'match_tier') = 'object'
      THEN o."matchFields"#>>'{match_tier,value}' ELSE o."matchFields"->>'match_tier' END AS grade
  FROM "recruiting_candidate_occurrences" o
  JOIN "recruiting_candidate_pages" page ON page."effectId" = o."pageId"
  WHERE (CASE WHEN jsonb_typeof(o."matchFields"->'match_tier') = 'object'
      THEN o."matchFields"#>>'{match_tier,value}' ELSE o."matchFields"->>'match_tier' END)
    IN ('Strong', 'Promising', 'Uncertain', 'Partial')
  ORDER BY o."roleId", o."candidateKey", page."observedAt", page."effectId" COLLATE "C", o."rowIndex"
)
UPDATE "recruiting_candidates" c SET "grade" = first.grade, "gradedPageId" = first."pageId"
FROM first
WHERE c."roleId" = first."roleId" AND c."candidateKey" = first."candidateKey" AND c."grade" IS NULL;

-- The recruiter's latest good example or not a fit per person, from the agent's saved feedback
-- and the panel's feedback messages, each only on the role owner's own records.
WITH verdicts AS (
  SELECT e.request->>'roleId' AS role, key.value AS person, e.request->>'fit' AS fit,
    e."createdAt" AS at, r."sourceMessageId" AS message
  FROM "external_effects" e
  JOIN "runs" r ON r.id = e."runId"
  JOIN "recruiting_roles" role ON role.id = e.request->>'roleId'
    AND role."userId" = r."userId" AND role."spaceId" = r."spaceId"
  CROSS JOIN LATERAL jsonb_array_elements_text(e.request->'candidateKeys') key
  WHERE e.kind = 'recruiting_feedback' AND e.status = 'completed'
    AND e.request->>'target' = 'candidate'
    AND e.request->>'fit' IN ('good_example', 'not_fit')
    AND e.result->>'status' IN ('recorded', 'already_recorded')
  UNION ALL
  SELECT b->'recruitingFeedback'->>'roleId', key.value, b->'recruitingFeedback'->>'choice',
    m."createdAt", m.id
  FROM "messages" m
  JOIN "threads" t ON t.id = m."threadId"
  CROSS JOIN LATERAL jsonb_array_elements(m.blocks) b
  JOIN "recruiting_roles" role ON role.id = b->'recruitingFeedback'->>'roleId'
    AND role."userId" = t."userId" AND role."spaceId" = t."spaceId"
  CROSS JOIN LATERAL jsonb_array_elements_text(b->'recruitingFeedback'->'candidateKeys') key
  WHERE m.role = 'user' AND m."botId" IS NULL
    AND m.blocks @> '[{"recruitingFeedback":{}}]'::jsonb
    AND b->'recruitingFeedback'->>'choice' IN ('good_example', 'not_fit')
), latest AS (
  SELECT DISTINCT ON (role, person) role, person, fit, at, message
  FROM verdicts ORDER BY role, person, at DESC
)
UPDATE "recruiting_candidates" c
SET "verdict" = jsonb_build_object('fit', latest.fit, 'messageId', latest.message,
  'at', to_char(latest.at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
FROM latest
WHERE c."roleId" = latest.role AND c."candidateKey" = latest.person AND c."verdict" IS NULL;

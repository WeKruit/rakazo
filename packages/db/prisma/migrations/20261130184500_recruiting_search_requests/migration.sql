SET statement_timeout = 0;

CREATE TABLE "recruiting_search_requests" (
  "roleId" TEXT NOT NULL REFERENCES "recruiting_roles" ("id") ON DELETE CASCADE,
  "sourceMessageId" TEXT NOT NULL,
  "sourceSeq" INTEGER NOT NULL,
  "target" INTEGER NOT NULL CHECK ("target" BETWEEN 1 AND 10000),
  "afterRound" INTEGER NOT NULL CHECK ("afterRound" >= 0),
  "stoppedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("roleId", "sourceMessageId")
);
CREATE INDEX "recruiting_search_requests_roleId_sourceSeq_idx"
ON "recruiting_search_requests" ("roleId", "sourceSeq");

-- Older rounds recorded the requested number on the effect. Recover boundaries only
-- when the effect names a real recruiter message in this role. Replays of one
-- message recover one request, including when the target equals a different message's.
INSERT INTO "recruiting_search_requests"
  ("roleId", "sourceMessageId", "sourceSeq", "target", "afterRound", "createdAt")
SELECT DISTINCT ON (r."roleId", m.id)
  r."roleId", CASE WHEN starts_with(m."clientNonce", 'start-role:sdk-source:') THEN substr(m."clientNonce", length('start-role:sdk-source:') + 1) ELSE m.id END,
  m.seq, (e.request->>'asked')::integer, r.round - 1, r."createdAt"
FROM recruiting_calibration_rounds r
JOIN external_effects e ON e.id = r."effectId" AND e.kind = 'recruiting_research'
JOIN runs n ON n.id = e."runId"
JOIN recruiting_roles role ON role.id = r."roleId" AND role."sourceThreadId" = n."threadId"
JOIN messages m ON m.id = n."sourceMessageId" AND m."threadId" = n."threadId"
WHERE e.request->>'operation' = 'calibration_round'
  AND e.request->>'asked' ~ '^[1-9][0-9]{0,3}$|^10000$'
  AND m.role = 'user' AND m."botId" IS NULL
ORDER BY r."roleId", m.id, r.round
ON CONFLICT DO NOTHING;

CREATE TRIGGER recruiting_search_requests_signal_change
AFTER INSERT OR UPDATE OR DELETE ON recruiting_search_requests
FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

DO $$
BEGIN
  IF to_regprocedure('public.rakazo_actor_member()') IS NOT NULL THEN
ALTER TABLE recruiting_search_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rakazo_actor_isolation ON recruiting_search_requests;
CREATE POLICY rakazo_actor_isolation ON recruiting_search_requests FOR ALL
USING (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_search_requests."roleId"))
WITH CHECK (EXISTS (SELECT 1 FROM recruiting_roles r WHERE r.id = recruiting_search_requests."roleId")
  AND EXISTS (SELECT 1 FROM messages m WHERE m.id = recruiting_search_requests."sourceMessageId" AND m.role='user' AND m."botId" IS NULL));
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
      GRANT SELECT ("accountMonthlySpendCapUsd") ON public.deployment_settings TO rakazo_actor;
      GRANT SELECT, INSERT, UPDATE, DELETE ON recruiting_search_requests TO rakazo_actor;
    END IF;
  END IF;
END $$;

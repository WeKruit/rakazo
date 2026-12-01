SET statement_timeout = 0;

ALTER TABLE "recruiting_assessments" ADD COLUMN "exaEvidence" JSONB;

CREATE TRIGGER "recruiting_assessments_signal_change"
  AFTER INSERT OR UPDATE OF "exaEvidence" ON "recruiting_assessments"
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

CREATE INDEX "external_effects_uncollected_recruiting_search"
  ON external_effects ("createdAt", id)
  WHERE status = 'completed' AND result ? 'recruitingSearchBinding'
    AND result #>> '{recruitingSearchBinding,creationKey}' = "idempotencyKey"
    AND NOT result ? 'recruitingCollectionEffectId';

CREATE INDEX "external_effects_pending_recruiting_dispatch"
  ON external_effects ("updatedAt", id)
  WHERE status IN ('executing','uncertain') AND result ? 'pendingRecruitingSearch'
    AND NOT result ? 'recruitingDispatchCheckedAt';

CREATE INDEX "external_effects_rejected_calibration_round"
  ON external_effects ((result->>'roundEffectId'))
  WHERE kind='recruiting_feedback' AND status='completed'
    AND request @> '{"target":"round","operation":"reject","intent":{"basis":"direct"}}'::jsonb
    AND result->>'status' IN ('recorded','already_recorded');

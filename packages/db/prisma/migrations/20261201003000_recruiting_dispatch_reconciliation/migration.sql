SET statement_timeout = 0;

CREATE INDEX "external_effects_recruiting_dispatch_recovery"
  ON external_effects ("updatedAt", id)
  WHERE (status IN ('executing','uncertain') AND result ? 'pendingRecruitingSearch')
     OR (status IN ('executing','failed') AND result ? 'retryableRecruitingDiscovery');

DROP INDEX "external_effects_pending_recruiting_dispatch";

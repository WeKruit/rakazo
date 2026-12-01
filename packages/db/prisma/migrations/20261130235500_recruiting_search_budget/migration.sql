SET statement_timeout = 0;

ALTER TABLE external_effects ADD COLUMN "recruitingReservedUsd" double precision
  CHECK ("recruitingReservedUsd" >= 0 AND "recruitingReservedUsd" < 'Infinity'::double precision);
CREATE INDEX external_effects_reserved_recruiting_run_idx ON external_effects ("runId")
  WHERE "recruitingReservedUsd" IS NOT NULL;

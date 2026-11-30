SET statement_timeout = 0;
CREATE INDEX "runs_status_updatedAt_id_idx" ON "runs"("status", "updatedAt", "id");

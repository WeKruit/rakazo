SET statement_timeout = 0;
-- Operator alerts (packages/adapters/src/operations/operator-alerts.ts): where they are emailed,
-- and each alert's state while its condition holds. Only the worker's privileged role uses them.
ALTER TABLE "deployment_settings" ADD COLUMN "operatorAlertEmail" TEXT;

CREATE TABLE "operator_alerts" (
    "key" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "pendingSince" TIMESTAMP(3) NOT NULL,
    "firingSince" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "operator_alerts_pkey" PRIMARY KEY ("key")
);
ALTER TABLE "operator_alerts" ENABLE ROW LEVEL SECURITY;

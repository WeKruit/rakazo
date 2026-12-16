SET statement_timeout = 0;

-- Deployment-only queue. No grants to the space-scoped runtime.
CREATE TABLE "signup_requests" (
  "id" TEXT PRIMARY KEY,
  "email" TEXT NOT NULL UNIQUE CHECK ("email" = lower(btrim("email"))),
  "name" TEXT NOT NULL,
  "company" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','approved','declined')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  "reviewerId" TEXT,
  "noticeClaimedAt" TIMESTAMP(3),
  "notifiedAt" TIMESTAMP(3),
  CHECK (("status" = 'pending') = ("reviewedAt" IS NULL))
);
CREATE INDEX "signup_requests_status_createdAt_id_idx" ON "signup_requests"("status","createdAt","id");
ALTER TABLE "signup_requests" ENABLE ROW LEVEL SECURITY;

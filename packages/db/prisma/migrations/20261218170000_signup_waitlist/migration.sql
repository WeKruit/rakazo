SET statement_timeout = 0;
-- Signup waitlist: someone whose address is not on the signup allowlist is recorded here, and
-- staff approve them. Deployment-wide like deployment_settings; read only by the owner database
-- identity (auth and the staff admin view), so no grant to rakazo_actor.
CREATE TABLE "signup_waitlist" (
    "email" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMP(3),
    "approvedByUserId" TEXT,
    CONSTRAINT "signup_waitlist_pkey" PRIMARY KEY ("email"),
    CONSTRAINT "signup_waitlist_email_lower_check" CHECK ("email" = lower("email"))
);
CREATE INDEX "signup_waitlist_approvedAt_requestedAt_idx" ON "signup_waitlist"("approvedAt", "requestedAt");

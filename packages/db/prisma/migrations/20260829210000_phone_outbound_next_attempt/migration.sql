SET statement_timeout = 0;
ALTER TABLE "phone_outbound" ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMP(3);

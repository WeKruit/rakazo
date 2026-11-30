SET statement_timeout = 0;
ALTER TABLE "bots" ADD COLUMN IF NOT EXISTS "webhookSecretId" TEXT;

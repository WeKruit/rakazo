SET statement_timeout = 0;
ALTER TABLE "bots" ADD COLUMN IF NOT EXISTS "modelProvider" TEXT;
ALTER TABLE "bots" ADD COLUMN IF NOT EXISTS "modelId" TEXT;
ALTER TABLE "bots" ADD COLUMN IF NOT EXISTS "thinkingLevel" TEXT;

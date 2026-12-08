SET statement_timeout = 0;

-- Replies arrive as mail-service notices; the scheduled read of every mailbox becomes a rare
-- safety net (null: notices and requests only, for a copy sharing another deployment's mail).
ALTER TABLE "deployment_settings" ADD COLUMN "replySafetyNetMinutes" INTEGER DEFAULT 360;

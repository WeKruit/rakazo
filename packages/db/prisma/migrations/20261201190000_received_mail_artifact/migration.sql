SET statement_timeout = 0;
ALTER TABLE artifacts ADD COLUMN "receivedMailSource" jsonb;
CREATE UNIQUE INDEX artifacts_received_mail_part ON artifacts ("spaceId","userId","receivedMailSource") WHERE "receivedMailSource" IS NOT NULL;

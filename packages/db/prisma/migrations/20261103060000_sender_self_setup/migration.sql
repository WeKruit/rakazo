SET statement_timeout = 0;
ALTER TABLE deployment_settings ADD COLUMN "senderSelfSetup" boolean NOT NULL DEFAULT false;

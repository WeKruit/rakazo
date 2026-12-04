SET statement_timeout = 0;
ALTER TABLE "deployment_settings"
ADD COLUMN "signupPolicyInitialized" BOOLEAN NOT NULL DEFAULT false;

SET statement_timeout = 0;
ALTER TABLE "user_model_credentials"
ADD COLUMN "supportsImages" BOOLEAN NOT NULL DEFAULT false;

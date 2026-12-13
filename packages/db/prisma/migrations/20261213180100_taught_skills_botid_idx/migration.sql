SET statement_timeout = 0;

-- The bot delete checks this foreign key; its only "botId" index was partial.
CREATE INDEX IF NOT EXISTS "taught_skills_botId_idx" ON "taught_skills"("botId");

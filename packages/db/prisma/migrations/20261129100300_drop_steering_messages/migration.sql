SET statement_timeout = 0;
-- Messages reach an agent through its session inputs; nothing writes steering rows any more.
DROP TABLE IF EXISTS "steering_messages";

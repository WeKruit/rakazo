SET statement_timeout = 0;

-- A new account starts with three sending addresses on our domains (maintainer, 12-13).
UPDATE "account_plans" SET "mailboxLimit" = 3, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = 'free' AND "mailboxLimit" = 1;

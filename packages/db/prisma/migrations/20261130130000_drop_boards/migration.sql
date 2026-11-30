SET statement_timeout = 0;
-- The ticket board was retired: nothing reads or writes the board, its tickets or their comments.
DROP TABLE IF EXISTS "ticket_comments";
DROP TABLE IF EXISTS "tickets";
DROP TABLE IF EXISTS "boards";

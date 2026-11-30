SET statement_timeout = 0;
ALTER TABLE "recruiting_inbox_index_progress" ADD COLUMN "mailbox_cursors" JSONB;

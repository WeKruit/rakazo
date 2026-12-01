SET statement_timeout = 0;

ALTER TABLE recruiting_search_requests ADD COLUMN "needsCreditReplay" boolean NOT NULL DEFAULT true;
ALTER TABLE recruiting_search_requests ALTER COLUMN "needsCreditReplay" SET DEFAULT false;

ALTER TABLE recruiting_candidates ADD COLUMN "creditedRequestId" text;
ALTER TABLE recruiting_candidates ADD CONSTRAINT "recruiting_candidates_roleId_creditedRequestId_fkey"
  FOREIGN KEY ("roleId", "creditedRequestId") REFERENCES recruiting_search_requests("roleId", "sourceMessageId")
  ON DELETE NO ACTION ON UPDATE CASCADE;
CREATE INDEX "recruiting_candidates_roleId_creditedRequestId_idx" ON recruiting_candidates ("roleId", "creditedRequestId");

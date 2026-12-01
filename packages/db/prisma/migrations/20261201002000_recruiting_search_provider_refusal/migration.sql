SET statement_timeout = 0;
ALTER TABLE recruiting_search_requests
  ADD COLUMN "providerRefusal" text,
  ADD COLUMN "providerRefusedThroughSeq" integer;

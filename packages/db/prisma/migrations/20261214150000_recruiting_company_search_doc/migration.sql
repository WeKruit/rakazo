SET statement_timeout = 0;

-- The words of a company's industry and page summary, so a search for an industry also finds
-- people who worked at companies in it (recruiter 2026-12-14). Small table: a plain index build.
ALTER TABLE recruiting_companies
  ADD COLUMN search_doc tsvector GENERATED ALWAYS AS (
    to_tsvector('english'::regconfig, coalesce("industry", '') || ' ' || coalesce("description", ''))
  ) STORED;
CREATE INDEX "recruiting_companies_search_doc_idx" ON "recruiting_companies" USING GIN ("search_doc");

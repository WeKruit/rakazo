# Contact search fixture setup

**Goal** Measure the existing search over all 30,000 synthetic contacts in a newly migrated local database.

**Scope** Change only packages/db/src/recruiting-search-performance.postgres.test.ts. Keep the schema, triggers, rebuild, search and time limits intact. Follow PostgreSQL's guidance on [planner statistics](https://www.postgresql.org/docs/16/sql-analyze.html) and [measuring execution plans](https://www.postgresql.org/docs/16/using-explain.html).

1. Use the original timeout trace to separate seed time from search time. Check the trigger's identity lookup in the empty database. Queuing a whole-account rebuild alone still exceeded the deadline.
2. Insert rows 1 through 1,000, analyze the source table, then insert 1,001 through 30,000 in the same transaction. Assert both the inserted and built counts. Keep all three search checks and the original rollback.
3. Run the unchanged test entry point in a fresh migrated database. Separately count trigger calls via EXPLAIN ANALYZE, compare lookup plans, and verify that a wrong query fails the result assertion.

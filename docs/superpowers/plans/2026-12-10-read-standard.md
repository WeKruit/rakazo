# Data-access standard with enforced checks

Goal: the recurring page and tool problems (slow reads, refused reads, numbers that disagree, fields that
never show) are closed once at the shared read interface, and a check fails when new code breaks a rule.
Before this, every page and tool had its own read; a fix to one page did not stop the next page from
making the same mistake.

Sources: architecture fitness functions (Ford, Parsons, Kua, *Building Evolutionary Architectures*: a rule
is kept by an automated check, not a review comment); Django `assertNumQueries` and Rails
`strict_loading`/Bullet (a query budget per request, failing in tests and reported in production);
PostgREST (one transaction per request); "make illegal states unrepresentable" (a required input is a
type, not a runtime check).

## Rules and their checks

| # | Rule | Check | State |
|---|------|-------|-------|
| D1 | A read that needs a conversation target cannot be called without one. | Contract type (`targeted()` in `packages/contracts/src/rpc.ts`); `tsc` fails. | #2193 |
| D2 | One request's reads share one transaction; every RPC has a statement budget. | `apps/api/src/read-budgets.ts`: default budget plus listed exceptions with their measured size. Over budget: `db.budget.exceeded` in `http.request.completed` (stage and prod, read by the gap board loop) and a failed request when `RAKAZO_ENFORCE_READ_RULES=1` (tests, e2e). | #2194 transaction; budget: this plan |
| D3 | A page read never waits on an outside service; provider data is synced into tables. | The connector boundary notes a provider call made inside an RPC. A procedure not on the listed exceptions gets `read.provider_call` logged, and fails under `RAKAZO_ENFORCE_READ_RULES=1`. The exception list is the remaining debt and only shrinks. | this plan |
| D4 | State shown on a page is stored when it changes (read model), not derived from `external_effects` JSON per read. | `check:standard` refuses an added line in a non-migration `.ts` file under `packages/db` or `packages/adapters` that reads `external_effects` JSON fields (`->`/`->>`), unless the PR states `Standard-Exception: read-model`. | this plan |
| D5 | One count per fact: every page, tool and notice reads the same server function for a role's counts (P5, "one count by server"). | A postgres test reads the counts of one fixture role through each surface (Kruit tool result, role progress, Results, Home) and requires them equal; a new surface joins the test. | to do |
| D6 | Every source field reaches the reader that shows it; surfaces read the one candidate query. | Typed per-source field maps with a test that fails when a source field has nowhere to go (long-search thread, #2179); extended to every candidate surface. | with long-search |
| D7 | A data change refreshes only what depends on it. | Change frames carry role and table (#2195); web readers declare their dependencies (long-search). | #2195 server |

## Steps

1. D2 + D3 runtime checks in one PR: budget table, provider-call notice at the connector boundary, enforcement
   flag on in the e2e harness. The initial exception lists are today's measured stage values, so the checks
   start green and every later regression fails.
2. D4 in `scripts/check-dev-standard.mjs` with its test.
3. Write D1–D7 into AGENTS.md "Development standard" (one short item) and one LESSONS line.
4. D5 surfaces-agree test with the one count function; D6 extension with the long-search thread.
5. Shrink the D2/D3 exception lists as plan steps 2, 5 and 6 land, with stage numbers before/after.

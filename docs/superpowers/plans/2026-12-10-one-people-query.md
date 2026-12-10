# One people query for a role

## Why

The people of a role are read seven ways. Each read covers a different set of people, and each returns a list of rows:

| Read | Who it covers | Counts it returns |
|---|---|---|
| Results page (`listRecruitingCandidates`) | every saved row: candidates, stage test contacts, CRM contacts, pending, ineligible | total, finds, shortlisted |
| `recruiting_candidates list` | the same rows; the qualification is worked out per page row | total; the companies on a complete brief read |
| `directory` | the CRM contacts view | none |
| `request_state` | the request's verified people, plus pending | verified, pending (by grade and shown-in-chat since 602b213a) |
| `subset` | a population the model chose | the model's own matches |
| `round` / `latest_report` | one chat list or report | that list only |
| judge records (simulated-customer) | listCandidates + calibrationRound + chat links, assembled by the test | whatever the test computed |

A question that crosses two reads has no answer in any tool result: "how many of the 67 in Results are verified, pending or test contacts", "how many distinct people has the chat shown", "how many are Strong". The role, Kruit and the judge then count names themselves and get it wrong. Round Q (12-10) examples:
- "Strong (27)" written over 28 names;
- 4 Results rows the role could not name, because no read it has includes the test contacts;
- Kruit could not say how many distinct people the chat had shown;
- the judge called 74 distinct people "repeated".

The read code carries 17 comments of the form "after failure X, added field Y". The cause is a missing interface, not a missing field.

The per-person state already has one rule, `currentCandidateQualification`, and one role-wide projection, `roleRequestFacts`. The list applies that rule only to the 30 rows on a page, so it cannot filter or count by state across the whole role.

## Practice adopted

- Anthropic, "Writing effective tools for AI agents": consolidate overlapping tools, return high-signal results, and let the tool do filtering and aggregation rather than the model. It also recommends a `response_format` with concise and detailed modes.
- Search APIs (Elasticsearch aggregations, GitHub search `total_count`, faceted search) return facet counts over the whole filtered population with every page.

## Change

1. **db** `rolePeople(db, actor, roleId)`: one projection over every saved row of the role. For each row it gives:
   - `kind`: candidate, test contact or CRM contact;
   - `state`: verified, pending or ineligible (from `currentCandidateQualification` via `roleRequestFacts`);
   - `grade`;
   - `shownInList`;
   - `countedForRequest`;
   - `linkedinKey`.
2. The **same query** serves the Results page, the `list` operation and `request_state`:
   - Filters: `state`, `kind`, `grade`, `shown` (yes/no), `counted`, plus the existing query, sort and paging.
   - Every call returns `counts` over the whole role: by kind, by state, by grade, shown in chat, not shown, counted, and distinct LinkedIn profiles. The page's rows come with them.
3. `request_state` becomes the same query with no rows: the request's target, remaining, stopped and searching, plus `counts`. Its `verifiedNotShownInChat` is the same query filtered to verified and not shown.
4. The `round` and `latest_report` reads keep only what is unique to them (one list's message and report). Their people facts come from the query.
5. The Results page header shows `counts` from the same query.
6. The judge records call the same query (through the page's RPC). The test-side assembly (the `linkedInChat` count, the notPostedInChat mapping) is removed.
7. Remove the rest:
   - the per-op aggregates bolted on after failures (`matchingPopulation`, `verifiedByGrade`/`shownInChat` in request_state, the `alreadySeen` sentences);
   - their tests;
   - the skill sentences that name the old fields, all in the same PR (P10).

## Tests

- db: one unit test on `rolePeople` counts (mixed kinds and states), red first.
- Postgres: extend the existing recruiting list postgres test with filters and counts over two pages.
- Eval: big-ask round (6 journeys) before → after. The judge reads `counts`.

## Not in scope

The `directory` CRM view (a different source: the bound CRM). Mail, interview and inbox reads.

## Built (step 1)

- `packages/db/src/recruiting-role-people.ts`: `readRolePeople` is authorized by role ownership and reads the Results index base. `countRolePeople` and `selectRolePeople` work on its result.
- `readRecruitingCandidatePage` (adapters) runs it for every read that the Results page and the agents' `list` share:
  - the filters become the exact-key set;
  - the page carries `people`, its counts.
  - The db list stays one projection, so its unit tests keep that property.
- `request_state` carries the same `people`. The two counts added to it earlier (`verifiedByGrade`, `shownInChat`) are removed.
- Filters: the tool's `list` exposes `state`, `shownInChat` and `counted`. `kind` is available only on the RPC; it was left off the tool to keep the tool text budget.
- The judge records carry `people` from the page read. The test-side chat-link count is removed.

## Next (step 2)

- The `roles` operation status (`savedPeople`, `grades`, `progress`) and the `round` / `latest_report` people facts still have their own counts. Move them onto `people`.
- Notices carrying live state wait for the user's decision (12-09 "notices carry no counts").
- The Results header numbers.

## Notices carry the live role state (user decision 12-10 08:47)

A run started by a notice (job result or server wake) in a role chat starts with the role's state in
run_facts, read at that moment by `readRoleState` (adapters candidate-page.ts): the same request
facts and people counts request_state returns. Person runs keep reading request_state themselves.

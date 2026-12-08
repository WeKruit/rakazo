# One data-access interface: pages, sync and layout

Date: 2026-12-07. Status: plan; step 1 implemented (CRM full copy).

## Why

Prod Postgres (one Small instance for both the CRM and the product) restarted about three minutes
after each of the last two deploys, and recruiters saw 500s for ~4 minutes. pg_stat_statements
after the 09:15 restart ranked the load:

| # | Read | Calls | Mean | Cause |
|---|------|-------|------|-------|
| 1 | CRM `crm_list_candidates`, org-wide copy | 222 | 5.0 s | each 50-row OFFSET page recomputes all 169,789 people, `work_mem 128MB` |
| 2 | Contacts list (`listRecruitingContactsInTransaction`) | — | 9.3 s | every page rebuilds every person, `count(*) OVER ()`, OFFSET; web/mobile drain all pages |
| 3 | `directory_people` | 143 | 0.3 s | to audit |
| 4 | CRM candidates for one role | 33 | 0.6 s | label filter, OFFSET |
| 5 | `external_effects` / `runs` lists | 90 | 0.19 s | to audit |

These are one class of cause, not five bugs: every list in both repositories pages by OFFSET,
computes a total on every page, and some callers drain whole lists. The CRM sync also stores
every seen id in its resume cursor (170k ids rewritten on every page).

## Industry practice adopted

- **Opaque page token** — Google AIP-158 (https://google.aip.dev/158): `page_size`,
  `page_token` in, `next_page_token` out; empty only at the end; the token is opaque, carries no
  authorization, and every other argument must stay the same between pages; `total_size` is
  optional and may be an estimate.
- **Keyset ("seek") pages** — Use The Index Luke (https://use-the-index-luke.com/no-offset),
  Stripe `starting_after` / `has_more`, limit 1–100 (https://docs.stripe.com/api/pagination):
  the next page starts after the last row's sort key plus a unique id, served by an index on
  (scope, sort key, id). Cost per page is constant; rows do not drift between pages.
- **Prisma's own cursor pagination** for Prisma reads (`cursor`, `skip: 1`, `take`), a row-value
  comparison `(sort, id) > ($1, $2)` for raw SQL. No new library.
- **Incremental sync by high-water mark** — Airbyte incremental syncs
  (https://docs.airbyte.com/platform/connector-development/config-based/understanding-the-yaml-file/incremental-syncs):
  read only rows with `(updated_at, id)` past the saved mark, upsert idempotently, save the mark
  in the same transaction as the writes; deletions come from a periodic reconcile, not from
  remembering every id seen.

## The interface

1. **Contract** (`packages/contracts`): one `PageInput { limit?, cursor? }` and
   `Page<T> { items, nextCursor: string | null, total?: number }`. The cursor is an opaque
   server token (sort key, id, hash of the other arguments); a token whose arguments changed is
   refused. `total` is returned only by reads whose screen shows it, from a separate count.
   The current `RecruitingOffsetCursorSchema` (a digit string) is replaced, not kept beside it.
2. **Server helper** (`packages/db`): one module that turns `(orderBy, cursor, limit)` into the
   Prisma cursor or the raw-SQL row comparison, reads `limit + 1` rows to know whether a next
   page exists, and encodes/decodes the token. Every list read uses it; OFFSET and
   `count(*) OVER ()` go away.
3. **Clients**: long lists (Contacts, CRM, Inbox) load the next page on scroll instead of
   draining (`collectContactPages` and friends are removed for them). Short settings lists may
   still read all pages through the same token.
4. **CRM RPCs** (headhunter-agent): the same shape on the PostgREST side — `p_after` in,
   `next_after` out, page by `(organization_id, id)`; no total on keyset pages.
5. **Sync**: the CRM → product copy pages by id; the archive check compares each page's id range
   with the local copy, so the resume cursor holds only the last id. Step 2 adds an
   `(updated_at, id)` high-water mark so an hourly pass reads only changes, and the daily pass
   is the reconcile.
6. **Indexes and memory**: each keyset has a matching index; the CRM function's
   `SET work_mem 128MB` is dropped once its pages are bounded.

## Contacts read model (step 3, revised 12-07 14:30)

Measured on staging (account with 29,437 people, 26,246 of them from the CRM): sort by name
1.5–1.9 s per page warm; sort by last contacted 6.6 s in the database (cold cache) and a
timed-out request through the API. Keyset alone cannot fix this: the page query merges every
role candidate, CRM contact, CRM lead, CRM message and product mail into one row per person and
only then sorts, so the cost is the whole account on every page whatever the paging.

Industry practice is a read model (CQRS projection / incrementally maintained summary table):
Martin Fowler, "CQRS" (https://martinfowler.com/bliki/CQRS.html); PostgreSQL docs on summary
tables vs. materialized views (a materialized view refreshes whole, so a per-row projection
is used for large, frequently changing data).

- Table `recruiting_contact_people` (one row per account + person key): name key, name, title,
  company, location, email, skills, status, role ids, shortlisted, added/contacted/replied dates.
  Indexes on (user, space, sort column, person key) for each sort the screen offers.
  `recruiting_contact_person_roles` keeps each person's contacted/replied dates per role, so a
  role-filtered list sorts and filters by that role's outreach as before.
- Writer: one per-account rebuild (`buildRecruitingContactPeople`, background job
  `recruiting_contacts.build`) with today's `peopleSql` (the code that defines a person stays
  single-source). The existing change trigger `rakazo_signal_recruiting_change()` queues it
  through graphile-worker's documented `add_job` from SQL with a job key, once per transaction,
  so a burst of writes is one rebuild a few seconds later. Per-person dirty marks were dropped:
  the person key of a CRM row depends on receipts and claimed keys of the whole account.
- Reads: one indexed read of that table under row security returns the page with everything
  it shows (display fields, role entries, note key); the unfiltered total is stored with the
  build, a filtered total is one count. (12-08: re-merging the page's people live cost 0.7–15 s
  per page under row security, so the projection carries the display columns too.) Numbered pages (offset + total) stay: the screen shows page
  numbers and both are cheap on the indexed table.
- Reconcile: a read that finds no build, or one older than a day, queues a rebuild; tables
  without a change trigger (CRM role links, chat archive) heal that way. A finished build
  signals open screens to read again.
- Rollout: staging rebuild and compare against today's query for every sort (same keys and
  order), then measure pages as the request role.

## Steps (each: measure before, change, measure after on staging)

1. CRM full copy by id — done on branch: staging page 1.5 s → 0.15 s, prod page 6.2 s (before).
2. Product sync reads that page (`recruiting-crm-sync.ts` contacts step) and drops the `seen` list.
3. Contract + server helper + Contacts list on keyset; web/mobile scroll paging.
4. CRM per-role read, `directory_people`, `external_effects`/`runs`, Inbox: onto the helper.
5. Incremental CRM sync by `(updated_at, id)`.
6. Drop the CRM function's `work_mem` override; re-rank with pg_stat_statements.

Prod CRM migrations and the edge-function deploy need the maintainer's approval (never `--prune`).

## Layout

The data layer is `packages/db/src`: 178 files in one folder, `recruiting.ts` 8,306 lines;
`packages/contracts/src/recruiting.ts` is 3,003 lines and `packages/adapters/src/recruiting-reads.ts`
4,800. The folder layout is owned by the separate file-organization work; this plan only adds
`packages/db/src/pagination.ts` and the page contract, and follows whatever paths that work sets.

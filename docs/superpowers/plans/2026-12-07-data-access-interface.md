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

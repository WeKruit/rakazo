# Admin candidate browsing

Staff need to find one person or browse the whole existing shared profile pool.
The operator check remains on every admin RPC. Account CRM data stays in its workspace.
No new account, agent privileges, migration, enrichment, export or send path.

- [ ] In `talent-pool-admin.postgres.test.ts`, give different organizations overlapping names and the same person multiple links. Check exact company/school membership, total, pagination, location and LinkedIn lookup. Extend the existing admin input and the single listing predicate in `talent-pool-admin.ts`. Match the organization's ID and link kind through EXISTS. Keep free text independent.
- [ ] In `AllContacts.test.tsx`, open an admin row whose key collides with a customer contact. Check the host's detail, chat and display cache stay empty. Reuse the existing table, numbered pager and profile UI with view-local state. Clear it on scope change. Reuse TanStack's per-client isolation and abort signal as in `shared.tsx` (https://tanstack.com/query/v5/docs/framework/react/guides/query-cancellation).
- [ ] In `usage-costs.spec.ts`, exercise direct non-staff navigation, scoped browsing, profile open and return. Keep the Labels assessment blind. Keep the regular Kruit dock, account detail panel and role sidebar off the staff page.
- [ ] Give People its own read-only Kruit session. Use the existing `PiCompletionRuntime` with empty tools and history to translate the question and active filters into the strict subset of the Contacts contract. Use the deployment model only. The model receives no rows and cannot issue SQL, open a thread or execute actions. The existing operator-checked People table fetches every result page. Never trust the model for counts.
- [ ] Exercise non-operator refusal, rejected output, follow-ups and late results after an account switch. Use the existing `router.test.ts` and `AllContacts.test.tsx`. Verify an unsupported turn leaves the table unchanged. Before release, validate a second-language refinement, count reconciliation, reset and a refused send against a disposable staff fixture with the configured model.
- [ ] Verify the focused web and Postgres suites with synthetic rows. Check the server still refuses all non-staff reads and inspect the staff journey before release.

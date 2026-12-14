# Company table for the talent pool

Recruiter decision 2026-12-14: companies get their own table, linked many-to-many to people's jobs,
so a nice-to-have such as "preferably worked in industry X" can be matched and judged.

Facts checked on stage: saved profiles hold 410k jobs, 0.1% with an industry, and no company
identifier, because the parser dropped it. Exa's person entities give each job
`company.id` (`https://exa.ai/library/organization/<id>`, a stable company identifier in the
Exa API spec). A `/contents` read of that id returns the company page: an industry sentence, its
LinkedIn page and the entity description.

1. **Table and links (this PR).**
   - `recruiting_companies`: uuid primary key, unique `sourceId` (the people search's id).
   - `recruiting_profile_companies`: links each saved profile job to its company. A trigger on every
     profile write keeps the links current, whichever path saved the profile.
   - The parser keeps the company id.
   - Company rows are public (actor SELECT only). Links follow their profile's row-level security.
2. **Company reads.** A background job reads each company once on first sight (one `/contents` call,
   about $0.001 each). It stores the page's description and LinkedIn link, and the job's people are
   untouched.
3. **Use.**
   - The account-pool search also matches the descriptions of a person's companies.
   - The judge receives each job's company description with the profile.
4. **Backfill (one time).**
   - Recover company ids from retained search results.
   - Coresignal fills industry and description for the existing ~50k companies.
5. **Stage/prod sync.** Companies sync freely. The talent pool is split into public profile facts
   (syncable) and per-account ownership (never synced).

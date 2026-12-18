# Companies in the navigation, company context and role context

Recruiter ask (2026-12-18): the left navigation groups roles under their company (expand a company
to see its roles); each company has a company context page and each role a role context page. The
role context holds the ideal candidate profile (shown with the same candidate UI and profile record
we already use), visa sponsorship, location, salary range and skills needed. Every field is read and
written through one operation shared by the page and the agent.

## What already exists (reuse, don't rebuild)

- A role's company is its **client**: `delegate_work new_role` files the role under a `bot_sections`
  row named after the hiring company (`role-start.ts`), and the role menu moves or renames it.
  The navigation already prints the client name under each role.
- The role's **job brief panel** (`?brief=1`, `RecruitingSummary.tsx`) shows must-haves,
  nice-to-haves, ideals, free-form role details (brief fields) and search filters. Page edits go
  through `saveRolePageEdit` → `mergeRecruitingRoleUpdate`, the same merge as the agent's
  `recruiting_role update`, and post the edit as the recruiter's line in the role chat.
- **Ideal people** are saved on the revision (`ideals.people`: link, name, reasons); the Sourcing map
  skill saves their profile through `recruiting_profiles`, so a saved profile exists to display.
- **Company facts** have one shape: `recruiting_companies` (name, website, LinkedIn, industry,
  description), shared public facts written by triggers; `CompanyLogo`/`OrgBadge` draw them.

## Design

1. **Navigation** (`RecruitingNavigation.tsx`): the role list becomes companies (clients) with a
   disclosure each; roles without a client sit under "No company". The company of the open role is
   expanded. Each expanded company lists "Company context" then its roles; the open role keeps its
   own pages and gains "Job brief" (the role context panel). Pattern: Linear teams / Slack sections
   (disclosure groups with nested local navigation, NN/g "local navigation").
2. **Role context = the job brief panel**, linked from the open role as "Job brief". Section "Role
   details" shows visa sponsorship, location, salary range and skills needed as editable rows. They
   are the role's existing brief fields (`salary_range`, `location`, `visa_sponsorship`,
   `skills_needed`), so no new storage: the page writes them with `recruiting.editRoleFacts` →
   `editRecruitingRoleFacts` → `saveRolePageEdit`, the agent with `recruiting_role update` (its `brief.fields`);
   both go through `mergeRecruitingRoleUpdate` and the same revision. The values are the recruiter's
   words; empty means "not stated". Must-have vs nice-to-have stays the recruiter's call (P4).
   Ideal people render with the candidate row UI (photo, headline, current job) from their saved
   profile, falling back to the link when none is saved yet.
3. **Company context**: account-scoped table `recruiting_client_companies` keyed by the client
   section (website, LinkedIn, industry, description, how to pitch, hide the name in outreach and how
   to describe it while unnamed), the same field names as
   `recruiting_companies`; the read fills an empty industry/description from the shared
   `recruiting_companies` row with the same LinkedIn URL. One db function
   `editRecruitingClientCompany` is called by `recruiting.editClientCompany` (page) and by
   `recruiting_role` operation `client` (role agent, for its own role's company). The role read
   returns its company context so drafts and pitches use it. Kruit main chat keeps no write tools
   (user 12-15) and forwards to the role.

## Not in this change

Email template/timing, company-info search with a flag, per-role reply rules: other thread. Mobile
keeps its flat role list for now (native navigation follows once the web pattern is accepted).

## Tests

- db: role details set/clear as brief fields cited by the page edit and client company
  edit (scope: another account's section is refused) in the existing role-update/postgres tests.
- web: navigation groups by client and expands the open role's company (existing
  `RecruitingNavigation.test.tsx`).
- Stage: page edit and chat edit of role details and company context show the same values; nav
  screenshot.

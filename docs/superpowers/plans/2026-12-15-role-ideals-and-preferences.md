# Role ideals (people, companies, industries) and one preferences view

Date: 2026-12-15. Asked by the maintainer in the project thread "Add ideal profiles and companies to roles".

## Goal

A recruiter can say "this LinkedIn profile is my ideal", "I like people from Stripe or Ramp" or
"fintech background" for a role. Those are soft preferences: saved on the role next to the hard
requirements, shown on the role page and in one Settings view with every other preference (the
account's and each role's), editable there or by asking the role agent, and both go through the
same write. They never exclude a person and never enter the count (P5); the search and the judge
read them as the recruiter's words (P1, P4).

## What exists (read before building)

- `recruiting_role_revisions` holds `criteria` (hard | preferred), `preferences` (free text lines)
  and `brief` (search filters include / exclude / prefer). Ideal people and employers were only
  skill text ("Sourcing map" in `packages/core/src/recruiting-defaults.ts`).
- Agent writes a role through `recruiting_role` `update`, merged by `mergeRecruitingRoleUpdate`
  and saved by `reviseRoleInTransaction`. The page's requirement edit (`editRecruitingCriteria`)
  posts the change as the recruiter's message in the role chat and saves through the same
  `reviseRoleInTransaction`.
- Account-wide and per-role standing preferences are memory files
  (`preferences/recruiting-collaboration.md` user scope, `preferences.md` group scope), loaded
  into every run, listed by `listStandingChoices` and shown read-only in Settings → General
  "Standing choices". Settings → Memory edits the account file through `rpc.memory.update`, the
  same store the agent's memory tool writes.
- Profiles are read from Exa contents (`readProfileRows`, existing per-person cost).

How others do it: ChatGPT and Claude show saved memories in one Settings list, each editable and
removable; Juicebox shows "criteria added from memory" on the search with its source; LinkedIn
Hiring Assistant keeps recruiter preferences confirmed in chat and applied to later projects
(see /mnt/project-files/audit/memory-scopes-20261125.md). We follow that: one list, scoped rows,
edit in place, same record the agent uses.

## Design

1. **Record.** New column `recruiting_role_revisions.ideals` (JSON, default empty):
   `{ people: [{ id, linkedinUrl, name, reasons[] }], companies: [{ id, name }], industries: [{ id, name }] }`.
   Part of `RoleDefinition`; a revise that omits it keeps the saved value.
2. **One write.** `recruiting_role` `update` takes `ideals` (the whole set, like `preferences`);
   `mergeRecruitingRoleUpdate` carries it. The page calls `recruiting.editIdeals`, which records the
   change as the recruiter's message (as the requirement edit does) and saves through
   `mergeRecruitingRoleUpdate` + `reviseRoleInTransaction`. The role agent sees the message and the
   new revision.
3. **Ideal profile.** When a saved revision adds an ideal person, a background job reads their
   public profile (Exa contents, the existing read), saves it to the account's saved profiles (not
   the role's Results) and wakes the role with the fact that it was read. The role agent states
   the concrete reasons (skill "Sourcing map") and saves them with `update ideals`; Sourcer carries
   the reasons and the link into the next search request. Exa's find-similar endpoint would be new
   spend and is not used.
4. **Display.** Role page requirements area: "Ideal" section under the must-haves (people with
   reasons, companies, industries), add/remove inline. Settings: "Preferences" replaces the
   read-only file blobs in Standing choices with one list grouped "All roles" then each role:
   account preference lines and role preference lines (memory files, edited in place through
   `rpc.memory.update`), and each role's soft requirements and ideals (linking to the role page
   section).
5. **Big companies.** Not code: the maintainer chose an account preference; it is a line in their
   account preferences file, which every run already loads.

## Verification

- Unit: merge keeps/replaces ideals; revise without ideals keeps them (real branching).
- Postgres: editIdeals saves a revision and posts the recruiter message.
- Journey `role-ideal-profile` (simulated customer): recruiter gives an ideal LinkedIn URL and an
  ideal company; role page shows both; role states reasons; next search request names them.
- Web e2e screenshot of the role page section and Settings Preferences.

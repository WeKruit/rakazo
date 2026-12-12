# Interview page from one stored table

Goal: the account Interview page (and a role's Interview tab) answers from stored rows in a
handful of statements, instead of assembling every role's interviews per request from the live
calendar, scheduling-plan effects and reply effects (stage 12-11: 148 statements for 5 roles).

Industry pattern: a read model kept by the writer and refreshed in the background
(stale-while-revalidate, as #2192 does for the role inbox and #2189 for campaign interest).

## Data

`recruiting_interview_events`: one row per interview event a role shows.
- key (roleId, eventId); spaceId, userId, threadId for RLS and scope
- the event as the page shows it: kind, roleAssociation, candidateKey, title, start, end,
  timeZone, attendees, attendeeResponses, status, location, url
- observedAt

`recruiting_interview_reads`: one row per role, the last assembly.
- roleId (key), spaceId, userId, status (ready / empty / failed / unsupported / not_checked),
  partial, checkedAt, revision (the role revision it was read for)

RLS: `rakazo_actor_isolation` like the other recruiting read models; both tables join the
recruiting change trigger so a saved refresh reaches open pages as a `recruiting.changed` frame
with its table.

## Write

The existing interview assembly (`refreshRecruitingCorrespondence`, view interview) stays the one
place that decides which events belong to a role. After a complete assembly it replaces that
role's rows and its read row in one transaction (delete + insert, guarded by the role still
being the conversation's live role at that revision).

## Read

`readSavedInterviews(prisma, actor, roleIds)`: one statement returning every listed role's
read row and events. The account Interview page and the role tab use it:
- a role with a saved read shows it at once;
- a role whose read is older than 60 s, or missing, gets a background refresh (one per role at a
  time in the process); the refresh saves rows, the trigger notifies, the page re-reads;
- a role never read shows "checking" until the first refresh lands (the page already handles
  loading per role).

Plans and reply outcomes stay as they are in this step (they are already shared per request,
#2206); a second step moves them into the same read.

## Steps

1. Migration + Prisma models + RLS lists + trigger.
2. `packages/db/src/recruiting-interviews.ts`: save (replace) and read-all.
3. Save after the interview assembly; background refresh with per-role dedupe and 60 s freshness.
4. Account view interview reads saved rows for all roles first; live assembly only in the
   background.
5. Tests: postgres test for save/read/RLS; unit test for freshness/dedupe.
6. Stage: statements and time for the Interview page before/after.

SET statement_timeout = 0;

-- The Sent emails people list fills from a background read that starts on the next send write,
-- reply or quarter-hour check. Emails sent before this table existed would wait for none of
-- those, so each existing role's emails are read once now, a couple of seconds apart.
DO $first_sync$
BEGIN
  IF to_regnamespace('graphile_worker') IS NULL THEN RETURN; END IF;
  EXECUTE $sql$
    SELECT count(*) FROM (
      SELECT graphile_worker.add_job(
        identifier => 'recruiting_outreach.sync',
        payload => json_build_object('userId', c."userId", 'spaceId', c."spaceId", 'roleCampaignId', c.id),
        run_at => now() + make_interval(secs => 2 * (row_number() OVER (ORDER BY c."createdAt" DESC))),
        max_attempts => 3,
        job_key => 'recruiting_outreach.sync:' || c.id,
        job_key_mode => 'preserve_run_at',
        priority => 10)
      FROM public.recruiting_role_campaigns c
    ) queued
  $sql$;
END
$first_sync$;

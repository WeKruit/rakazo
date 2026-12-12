-- A role campaign's saved observation is rewritten every time its campaign is read (Sequence page,
-- Home, the role's campaign read), with a new observation time even when nothing else changed.
-- Each rewrite signalled recruiting.changed and queued a Contacts rebuild, and the open page
-- re-read on that signal, wrote again and re-read again: about one round of five reads a second
-- for as long as a role's Sent emails page stayed open (12-12 branch play). Updates now signal
-- only when what a reader shows changed, ignoring the row's update time and the observation's
-- own timestamps. Inserts and deletes signal as before.

-- The row as readers see it: without updatedAt and the observation timestamps.
CREATE FUNCTION rakazo_role_campaign_shown(c recruiting_role_campaigns) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT (to_jsonb(c) - 'updatedAt') || jsonb_build_object('state',
    CASE WHEN jsonb_typeof(c.state->'__rakazoSequenceObservation') = 'object'
      THEN jsonb_set(c.state, '{__rakazoSequenceObservation}',
        (c.state->'__rakazoSequenceObservation') - 'observedAt' - 'statsObservedAt')
      ELSE c.state END)
$$;

DROP TRIGGER "recruiting_role_campaigns_signal_change" ON "recruiting_role_campaigns";
CREATE TRIGGER "recruiting_role_campaigns_signal_change" AFTER INSERT OR DELETE ON "recruiting_role_campaigns"
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_role_campaigns_signal_update" AFTER UPDATE ON "recruiting_role_campaigns"
  FOR EACH ROW WHEN (rakazo_role_campaign_shown(OLD) IS DISTINCT FROM rakazo_role_campaign_shown(NEW))
  EXECUTE FUNCTION rakazo_signal_recruiting_change();

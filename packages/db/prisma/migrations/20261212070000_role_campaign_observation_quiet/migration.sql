-- A role campaign's saved observation is a display cache that every Sequence page read refreshes
-- with a new observedAt. Announcing that refresh as a recruiting change re-ran the page's reads,
-- which saved the observation again: about one read of every role read per second while the page
-- stayed open (send-at-night play 12-12). Only a change to what was observed is announced now.
DROP TRIGGER IF EXISTS "recruiting_role_campaigns_signal_change" ON "recruiting_role_campaigns";
CREATE TRIGGER "recruiting_role_campaigns_signal_change" AFTER INSERT OR DELETE ON "recruiting_role_campaigns"
  FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();
CREATE TRIGGER "recruiting_role_campaigns_signal_update" AFTER UPDATE ON "recruiting_role_campaigns"
  FOR EACH ROW WHEN (
    (to_jsonb(OLD) #- '{state,__rakazoSequenceObservation,observedAt}' #- '{state,__rakazoSequenceObservation,statsObservedAt}')
    IS DISTINCT FROM
    (to_jsonb(NEW) #- '{state,__rakazoSequenceObservation,observedAt}' #- '{state,__rakazoSequenceObservation,statsObservedAt}')
  )
  EXECUTE FUNCTION rakazo_signal_recruiting_change();

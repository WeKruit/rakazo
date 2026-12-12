DROP TRIGGER IF EXISTS "recruiting_role_campaigns_signal_update" ON "recruiting_role_campaigns";
DROP TRIGGER IF EXISTS "recruiting_role_campaigns_signal_change" ON "recruiting_role_campaigns";
CREATE TRIGGER "recruiting_role_campaigns_signal_change" AFTER INSERT OR UPDATE OR DELETE ON "recruiting_role_campaigns" FOR EACH ROW EXECUTE FUNCTION rakazo_signal_recruiting_change();

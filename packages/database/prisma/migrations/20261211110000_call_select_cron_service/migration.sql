-- The webhook ingest runs as CRON_SERVICE, and Postgres applies the SELECT
-- policy to the RETURNING clause of every INSERT and UPDATE. With only the
-- insert and update arms in place, a delivery either died on the insert
-- ("new row violates row-level security policy for table Call") or, where the
-- row already existed, on the update. This arm lets the ingest read back what
-- it just wrote. It is scoped to the service account, so no staff user gains
-- anything from it.
DROP POLICY IF EXISTS call_select_cron_service ON "Call";

CREATE POLICY call_select_cron_service ON "Call"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );

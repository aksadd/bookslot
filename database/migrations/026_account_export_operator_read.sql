-- The migration role can inspect export capabilities during incident review; application and worker roles remain scoped.
CREATE POLICY account_export_owner ON account_export_grants
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_export_grants'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_export_grants'));

-- 0124: least-privilege per-app analytics SQL roles for Observatory /api/analytics/slice.
-- Grants SELECT only on the 4 allowlisted analytics.* tables with per-app RLS policies;
-- zero privileges on network.*, platform.*, marketing.*, public.*, or analytics.trajectory_deks.
do $$
declare
  a text;
  obs_role text;
  analytics_role text;
begin
  for a in select id from platform.apps order by id loop
    analytics_role := 'network_observatory_analytics_' || a;
    if not exists (select 1 from pg_roles where rolname = analytics_role) then
      execute format('create role %I nologin nosuperuser nocreatedb nocreaterole nobypassrls', analytics_role);
    end if;

    execute format('revoke all on schema public from %I', analytics_role);
    execute format('revoke all on schema network from %I', analytics_role);
    execute format('revoke all on schema platform from %I', analytics_role);
    execute format('revoke all on schema analytics from %I', analytics_role);
    execute format('revoke all on all tables in schema analytics from %I', analytics_role);

    execute format('grant usage on schema analytics to %I', analytics_role);
    execute format('grant select on analytics.trajectory_manifests, analytics.site_events, analytics.funnel_daily, analytics.outreach_hourly to %I', analytics_role);

    execute format('drop policy if exists %I on analytics.trajectory_manifests', 'analytics_only_' || a);
    execute format('create policy %I on analytics.trajectory_manifests for select to %I using (app_id in (%L, ''shared''))', 'analytics_only_' || a, analytics_role, a);
    execute format('drop policy if exists %I on analytics.site_events', 'analytics_only_' || a);
    execute format('create policy %I on analytics.site_events for select to %I using (app_id = %L)', 'analytics_only_' || a, analytics_role, a);
    execute format('drop policy if exists %I on analytics.funnel_daily', 'analytics_only_' || a);
    execute format('create policy %I on analytics.funnel_daily for select to %I using (app_id = %L)', 'analytics_only_' || a, analytics_role, a);
    execute format('drop policy if exists %I on analytics.outreach_hourly', 'analytics_only_' || a);
    execute format('create policy %I on analytics.outreach_hourly for select to %I using (app_id in (%L, ''all''))', 'analytics_only_' || a, analytics_role, a);

    obs_role := 'network_observatory_' || a;
    if exists (select 1 from pg_roles where rolname = obs_role) then
      execute format('grant %I to %I', analytics_role, obs_role);
    end if;
    if a = 'ntwrk' and exists (select 1 from pg_roles where rolname = 'network_observatory') then
      execute format('grant %I to network_observatory', analytics_role);
    end if;
  end loop;
end $$;

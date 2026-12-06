revoke all on analytics.trajectory_deks from public;
revoke all on platform.signup_attribution from public;

do $$
declare
  a text;
  role_name text;
begin
  alter table analytics.trajectory_deks enable row level security;
  alter table analytics.trajectory_deks force row level security;
  alter table platform.signup_attribution enable row level security;
  alter table platform.signup_attribution force row level security;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    drop policy if exists service_all on analytics.trajectory_deks;
    create policy service_all on analytics.trajectory_deks for all to network_service using (true) with check (true);
    drop policy if exists service_all on platform.signup_attribution;
    create policy service_all on platform.signup_attribution for all to network_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    drop policy if exists platform_all on analytics.trajectory_deks;
    create policy platform_all on analytics.trajectory_deks for all to platform_service using (true) with check (true);
    drop policy if exists platform_all on platform.signup_attribution;
    create policy platform_all on platform.signup_attribution for all to platform_service using (true) with check (true);
  end if;

  for a in select id from platform.apps order by id loop
    role_name := 'network_observatory_' || a;
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on analytics.trajectory_deks from %I', role_name);
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'network_observatory') then
    revoke all on analytics.trajectory_deks from network_observatory;
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_cross_app') then
    revoke all on analytics.trajectory_deks from network_observatory_cross_app;
  end if;
end $$;

-- ---------------------------------------------------------------- 1. Durable trajectory DEK tombstones
-- Ensures once a person is crypto-shredded via PgTrajectoryKeyRing.shredPerson(),
-- no process or delayed worker can resurrect a fresh key_version=1 DEK.
-- Stores only SHA-256 hash of person_id (zero raw PII or personal UUID retention).
create table if not exists analytics.trajectory_dek_tombstones (
  person_id_hash text primary key check (char_length(person_id_hash) = 64),
  shredded_at    timestamptz not null default now()
);

revoke all on analytics.trajectory_dek_tombstones from public;
alter table analytics.trajectory_dek_tombstones enable row level security;
alter table analytics.trajectory_dek_tombstones force row level security;

do $$
declare
  role_name text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, delete on analytics.trajectory_dek_tombstones to network_service;
    drop policy if exists service_all on analytics.trajectory_dek_tombstones;
    create policy service_all on analytics.trajectory_dek_tombstones
      for all to network_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, delete on analytics.trajectory_dek_tombstones to platform_service;
    revoke truncate on analytics.trajectory_dek_tombstones from platform_service;
    drop policy if exists platform_all on analytics.trajectory_dek_tombstones;
    create policy platform_all on analytics.trajectory_dek_tombstones
      for all to platform_service using (true) with check (true);
  end if;

  foreach role_name in array array[
    'network_observatory',
    'network_observatory_ntwrk',
    'network_observatory_slop',
    'network_observatory_peon',
    'network_observatory_friends',
    'network_observatory_cross_app',
    'network_analytics'
  ] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on analytics.trajectory_dek_tombstones from %I', role_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------- 2. Idempotent RLS GUC fix for 0128 + marketing FORCE RLS hardening
do $$
declare
  tbl text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service')
    and to_regclass('platform.peon_external_referrals') is not null then
    drop policy if exists peon_external_referrals_peon_only on platform.peon_external_referrals;
    create policy peon_external_referrals_peon_only on platform.peon_external_referrals
      for all to network_service
      using (
        app_id = 'peon'
        and coalesce(
          nullif(current_setting('app.current_app', true), ''),
          nullif(current_setting('app.app_id', true), '')
        ) = 'peon'
        and coalesce(nullif(current_setting('app.current_app', true), ''), 'peon') = 'peon'
        and coalesce(nullif(current_setting('app.app_id', true), ''), 'peon') = 'peon'
      )
      with check (
        app_id = 'peon'
        and coalesce(
          nullif(current_setting('app.current_app', true), ''),
          nullif(current_setting('app.app_id', true), '')
        ) = 'peon'
        and coalesce(nullif(current_setting('app.current_app', true), ''), 'peon') = 'peon'
        and coalesce(nullif(current_setting('app.app_id', true), ''), 'peon') = 'peon'
      );
  end if;

  if exists (select 1 from pg_namespace where nspname = 'marketing') then
    for tbl in
      select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'marketing' and c.relkind in ('r', 'p')
      order by c.relname
    loop
      execute format('revoke all on marketing.%I from public', tbl);
      execute format('alter table marketing.%I enable row level security', tbl);
      execute format('alter table marketing.%I force row level security', tbl);
      if exists (select 1 from pg_roles where rolname = 'network_service') then
        execute format('drop policy if exists service_all on marketing.%I', tbl);
        execute format('create policy service_all on marketing.%I for all to network_service using (true) with check (true)', tbl);
      end if;
      if exists (select 1 from pg_roles where rolname = 'platform_service') then
        execute format('drop policy if exists platform_all on marketing.%I', tbl);
        execute format('create policy platform_all on marketing.%I for all to platform_service using (true) with check (true)', tbl);
      end if;
    end loop;

    if exists (select 1 from pg_roles where rolname = 'network_prospect_replay_reader')
      and to_regclass('marketing.pending_platform_stops') is not null then
      drop policy if exists replay_reader_select on marketing.pending_platform_stops;
      create policy replay_reader_select on marketing.pending_platform_stops
        for select to network_prospect_replay_reader using (true);
    end if;
  end if;
end $$;

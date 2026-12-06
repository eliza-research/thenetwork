create schema if not exists marketing;

create table if not exists marketing.pending_platform_stops (
  phone_hash    text primary key check (phone_hash ~ '^[0-9a-f]{64}$'),
  reason        text not null check (reason in ('marketing_stop', 'marketing_minor_stop', 'operator_stop', 'rfc8058_unsubscribe')),
  requested_at  timestamptz not null,
  retry_at      timestamptz not null
);
create index if not exists marketing_pending_platform_stops_order_idx
  on marketing.pending_platform_stops (retry_at, phone_hash);

revoke all on marketing.pending_platform_stops from public;
do $$
declare
  tbl text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant usage on schema marketing to network_service;
    grant select, insert, update, delete on marketing.pending_platform_stops to network_service;
  end if;
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant usage on schema marketing to platform_service;
    grant select (phone_hash), delete on marketing.pending_platform_stops to platform_service;
    if to_regclass('marketing.humans') is not null then
      grant select, update on marketing.humans to platform_service;
    end if;
  end if;

  for tbl in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'marketing' and c.relkind in ('r', 'p')
    order by c.relname
  loop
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
end $$;

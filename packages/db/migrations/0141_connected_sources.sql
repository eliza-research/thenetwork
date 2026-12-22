-- 0141: connected personal sources (Google Gmail + Calendar + expandable v2 providers)
-- Scoped at person_id so one verified account controls source connections and sync mode
-- (manual_once, continuous_proposals, scheduling_freebusy) across all enabled lanes.

create table if not exists platform.connected_sources (
  id                  uuid primary key,
  person_id           uuid not null references platform.people (id) on delete cascade,
  provider            text not null check (provider in ('google', 'github', 'spotify', 'strava', 'discord', 'linkedin')),
  cloud_connection_id text,
  scopes              text[] not null default '{}',
  sync_mode           text not null default 'manual_once'
                      check (sync_mode in ('manual_once', 'continuous_proposals', 'scheduling_freebusy')),
  status              text not null default 'pending'
                      check (status in ('pending', 'connected', 'revoked', 'error')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  last_synced_at      timestamptz,
  revoked_at          timestamptz,
  unique (person_id, provider)
);

create index if not exists idx_connected_sources_person_active
  on platform.connected_sources (person_id, provider)
  where status = 'connected' and revoked_at is null;

create index if not exists idx_connected_sources_continuous
  on platform.connected_sources (provider, last_synced_at)
  where status = 'connected' and revoked_at is null and sync_mode = 'continuous_proposals';

revoke all on platform.connected_sources from public;
alter table platform.connected_sources enable row level security;
alter table platform.connected_sources force row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.connected_sources to platform_service;
    revoke truncate on platform.connected_sources from platform_service;
    drop policy if exists connected_sources_platform_service on platform.connected_sources;
    create policy connected_sources_platform_service on platform.connected_sources
      for all to platform_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on platform.connected_sources to network_service;
    drop policy if exists connected_sources_network_service on platform.connected_sources;
    create policy connected_sources_network_service on platform.connected_sources
      for all to network_service using (true) with check (true);
  end if;
end $$;

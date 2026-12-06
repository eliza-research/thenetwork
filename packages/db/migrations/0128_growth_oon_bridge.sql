-- 0128: persisted external fallback sessions, prospect contact_hash matching, and firewalled Peon referrals.

create table if not exists network.external_fallback_sessions (
  app_id         text not null default network.current_app_id() references platform.apps (id),
  member_id      text not null,
  city           text not null,
  domain         text not null,
  kind           text not null,
  candidate_tags text[] not null default '{}',
  category       text,
  shown_ids      text[] not null default '{}',
  last_shown     jsonb not null default '[]'::jsonb,
  session_offset integer not null default 0 check (session_offset >= 0),
  updated_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  primary key (app_id, member_id),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists idx_external_fallback_sessions_expiry
  on network.external_fallback_sessions (expires_at);

revoke all on network.external_fallback_sessions from public;
alter table network.external_fallback_sessions enable row level security;
alter table network.external_fallback_sessions force row level security;

alter table platform.external_prospects
  add column if not exists contact_hash text;

create index if not exists external_prospects_contact_hash
  on platform.external_prospects (contact_hash)
  where contact_hash is not null;

alter table platform.external_event_rsvps
  add column if not exists contact_hash text;

create index if not exists external_event_rsvps_contact_hash
  on platform.external_event_rsvps (contact_hash)
  where contact_hash is not null;

create table if not exists platform.peon_external_referrals (
  id                    text primary key,
  app_id                text not null default 'peon' check (app_id = 'peon') references platform.apps (id),
  city                  text not null references platform.cities (id),
  referrer_member_id    text,
  contact_hash          text,
  phone_hash            text,
  source_platform       text not null default 'referral',
  converted_member_id   text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check (contact_hash is not null or phone_hash is not null)
);

create index if not exists idx_peon_external_referrals_phone
  on platform.peon_external_referrals (phone_hash)
  where phone_hash is not null and converted_member_id is null;

create index if not exists idx_peon_external_referrals_contact
  on platform.peon_external_referrals (contact_hash)
  where contact_hash is not null and converted_member_id is null;

revoke all on platform.peon_external_referrals from public;
alter table platform.peon_external_referrals enable row level security;
alter table platform.peon_external_referrals force row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on network.external_fallback_sessions to network_service;
    drop policy if exists external_fallback_sessions_service_app on network.external_fallback_sessions;
    create policy external_fallback_sessions_service_app on network.external_fallback_sessions
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());

    grant select, insert, update, delete on platform.peon_external_referrals to network_service;
    drop policy if exists peon_external_referrals_peon_only on platform.peon_external_referrals;
    create policy peon_external_referrals_peon_only on platform.peon_external_referrals
      for all to network_service
      using (app_id = 'peon' and current_setting('app.current_app', true) = 'peon')
      with check (app_id = 'peon' and current_setting('app.current_app', true) = 'peon');
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.peon_external_referrals to platform_service;
    revoke truncate on platform.peon_external_referrals from platform_service;
    drop policy if exists peon_external_referrals_platform_service on platform.peon_external_referrals;
    create policy peon_external_referrals_platform_service on platform.peon_external_referrals
      for all to platform_service using (true) with check (true);
  end if;
end $$;

create or replace function network.erase_external_fallback_sessions() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    delete from network.external_fallback_sessions where app_id = old.app_id and member_id = old.member_id;
    return old;
  elsif new.state = 'removed' then
    delete from network.external_fallback_sessions where app_id = old.app_id and member_id = old.member_id;
  end if;
  return new;
end $$;

revoke all on function network.erase_external_fallback_sessions() from public;
drop trigger if exists erase_external_fallback_sessions on platform.memberships;
create trigger erase_external_fallback_sessions
  after update of state or delete on platform.memberships
  for each row execute function network.erase_external_fallback_sessions();

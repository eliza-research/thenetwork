-- 0119: external recommendation cache, quarantine list, and closed-loop member feedback.

create table if not exists platform.external_rec_cache (
  cache_key        text primary key,
  city             text not null,
  domain           text not null,
  provider         text not null,
  audience_ceiling text not null check (audience_ceiling in ('all_ages', 'adult_18', 'adult_21')),
  items            jsonb not null,
  fetched_at       timestamptz not null,
  expires_at       timestamptz not null
);

create index if not exists idx_external_rec_cache_expiry
  on platform.external_rec_cache (expires_at);

revoke all on platform.external_rec_cache from public;
alter table platform.external_rec_cache enable row level security;
alter table platform.external_rec_cache force row level security;

create table if not exists platform.external_rec_quarantine (
  key            text primary key,
  kind           text not null check (kind in ('rec_id', 'simhash', 'domain')),
  reason         text not null,
  quarantined_at timestamptz not null default now()
);

revoke all on platform.external_rec_quarantine from public;
alter table platform.external_rec_quarantine enable row level security;
alter table platform.external_rec_quarantine force row level security;

create table if not exists network.external_rec_feedback (
  id         bigserial primary key,
  app_id     text not null default network.current_app_id() references platform.apps (id),
  member_id  text not null,
  rec_id     text not null,
  provider   text not null,
  domain     text not null,
  city       text not null,
  tags       text[] not null default '{}',
  action     text not null check (action in ('shown', 'clicked', 'liked', 'saved', 'went', 'dismissed', 'reported_scam')),
  created_at timestamptz not null default now(),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists idx_external_rec_feedback_member
  on network.external_rec_feedback (app_id, member_id, created_at desc);
create index if not exists idx_external_rec_feedback_city_domain
  on network.external_rec_feedback (app_id, city, domain, action, created_at desc);

revoke all on network.external_rec_feedback from public;
alter table network.external_rec_feedback enable row level security;
alter table network.external_rec_feedback force row level security;

do $$
declare
  app_row record;
  obs_role text;
begin
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.external_rec_cache to platform_service;
    revoke truncate on platform.external_rec_cache from platform_service;
    drop policy if exists external_rec_cache_platform_service on platform.external_rec_cache;
    create policy external_rec_cache_platform_service on platform.external_rec_cache
      for all to platform_service using (true) with check (true);

    grant select, insert, update, delete on platform.external_rec_quarantine to platform_service;
    revoke truncate on platform.external_rec_quarantine from platform_service;
    drop policy if exists external_rec_quarantine_platform_service on platform.external_rec_quarantine;
    create policy external_rec_quarantine_platform_service on platform.external_rec_quarantine
      for all to platform_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on platform.external_rec_cache to network_service;
    drop policy if exists external_rec_cache_network_service on platform.external_rec_cache;
    create policy external_rec_cache_network_service on platform.external_rec_cache
      for all to network_service using (true) with check (true);

    grant select, insert, update, delete on platform.external_rec_quarantine to network_service;
    drop policy if exists external_rec_quarantine_network_service on platform.external_rec_quarantine;
    create policy external_rec_quarantine_network_service on platform.external_rec_quarantine
      for all to network_service using (true) with check (true);

    grant select, insert, update, delete on network.external_rec_feedback to network_service;
    grant usage, select on sequence network.external_rec_feedback_id_seq to network_service;
    drop policy if exists external_rec_feedback_service_app on network.external_rec_feedback;
    create policy external_rec_feedback_service_app on network.external_rec_feedback
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory') then
    grant select on network.external_rec_feedback to network_observatory;
    drop policy if exists external_rec_feedback_observatory_ntwrk on network.external_rec_feedback;
    create policy external_rec_feedback_observatory_ntwrk on network.external_rec_feedback
      for select to network_observatory
      using (app_id = 'ntwrk');
  end if;

  for app_row in select id from platform.apps order by id loop
    obs_role := 'network_observatory_' || app_row.id;
    if exists (select 1 from pg_roles where rolname = obs_role) then
      execute format('grant select on network.external_rec_feedback to %I', obs_role);
      execute format('drop policy if exists %I on network.external_rec_feedback', 'external_rec_feedback_obs_' || app_row.id);
      execute format(
        'create policy %I on network.external_rec_feedback for select to %I using (app_id = %L)',
        'external_rec_feedback_obs_' || app_row.id,
        obs_role,
        app_row.id
      );
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_cross_app') then
    grant select on network.external_rec_feedback to network_observatory_cross_app;
    drop policy if exists external_rec_feedback_observatory_cross_app on network.external_rec_feedback;
    create policy external_rec_feedback_observatory_cross_app on network.external_rec_feedback
      for select to network_observatory_cross_app using (true);
  end if;
end $$;

create or replace function network.erase_external_rec_feedback() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    delete from network.external_rec_feedback where app_id = old.app_id and member_id = old.member_id;
    return old;
  elsif new.state = 'removed' then
    delete from network.external_rec_feedback where app_id = old.app_id and member_id = old.member_id;
  end if;
  return new;
end $$;

revoke all on function network.erase_external_rec_feedback() from public;
drop trigger if exists erase_external_rec_feedback on platform.memberships;
create trigger erase_external_rec_feedback
  after update of state or delete on platform.memberships
  for each row execute function network.erase_external_rec_feedback();

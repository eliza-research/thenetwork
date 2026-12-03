-- 0117: member work modes, structured entity tags, and Peon gig drafts/outcomes.

create table if not exists platform.member_work_modes (
  person_id      uuid primary key references platform.people (id) on delete cascade,
  jobs_seeking   boolean not null default true,
  jobs_offering  boolean not null default false,
  gigs_seeking   boolean not null default false,
  gigs_offering  boolean not null default false,
  cofounder_open boolean not null default false,
  updated_at     timestamptz not null default now()
);

revoke all on platform.member_work_modes from public;
alter table platform.member_work_modes enable row level security;
alter table platform.member_work_modes force row level security;

create table if not exists network.entity_tags (
  app_id              text not null default network.current_app_id() references platform.apps (id),
  member_id           text not null,
  entity_type         text not null check (entity_type in ('member', 'intent', 'exchange_item', 'gig')),
  entity_id           text not null,
  tag_id              text not null,
  facet               text not null,
  polarity            text not null check (polarity in ('has', 'wants', 'avoids', 'offers', 'seeks')),
  filter_mode         text not null check (filter_mode in ('hard', 'soft', 'info')),
  privacy_scope       text not null check (privacy_scope in ('matchable', 'shareable', 'agent_private')),
  provenance          text not null check (provenance in ('explicit_user', 'connected_source', 'inferred_chat', 'vouched')),
  confidence_pm       smallint not null check (confidence_pm between 0 and 1000),
  confirmed_by_member boolean not null default false,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  primary key (app_id, entity_type, entity_id, tag_id, polarity),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists idx_entity_tags_app_member
  on network.entity_tags (app_id, member_id);
create index if not exists idx_entity_tags_lookup
  on network.entity_tags (app_id, tag_id, entity_id)
  where privacy_scope <> 'agent_private';

revoke all on network.entity_tags from public;
alter table network.entity_tags enable row level security;
alter table network.entity_tags force row level security;

create table if not exists network.peon_gig_drafts (
  app_id    text not null default network.current_app_id() check (app_id = 'peon') references platform.apps (id),
  member_id text not null,
  reference text not null check (reference ~ '^gig_[a-p]{16}$'),
  terms     jsonb not null,
  staged_at timestamptz not null,
  primary key (app_id, member_id),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists idx_peon_gig_drafts_expiry
  on network.peon_gig_drafts (app_id, staged_at);

revoke all on network.peon_gig_drafts from public;
alter table network.peon_gig_drafts enable row level security;
alter table network.peon_gig_drafts force row level security;

create table if not exists network.peon_gig_outcomes (
  id             uuid primary key,
  app_id         text not null default network.current_app_id() check (app_id = 'peon') references platform.apps (id),
  opportunity_id text not null,
  poster_id      text not null,
  worker_id      text not null,
  completed      boolean,
  on_time        boolean,
  scam_flagged   boolean not null default false,
  recorded_at    timestamptz not null default now(),
  foreign key (app_id, poster_id) references network.members (app_id, id) on delete cascade,
  foreign key (app_id, worker_id) references network.members (app_id, id) on delete cascade,
  foreign key (app_id, opportunity_id) references network.opportunities (app_id, id) on delete cascade
);

create index if not exists idx_peon_gig_outcomes_worker
  on network.peon_gig_outcomes (app_id, worker_id, recorded_at desc);
create index if not exists idx_peon_gig_outcomes_poster
  on network.peon_gig_outcomes (app_id, poster_id, recorded_at desc);

revoke all on network.peon_gig_outcomes from public;
alter table network.peon_gig_outcomes enable row level security;
alter table network.peon_gig_outcomes force row level security;

do $$
declare
  app_row record;
  obs_role text;
begin
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, update, delete on platform.member_work_modes to platform_service;
    revoke truncate on platform.member_work_modes from platform_service;
    drop policy if exists member_work_modes_platform_service on platform.member_work_modes;
    create policy member_work_modes_platform_service on platform.member_work_modes
      for all to platform_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on platform.member_work_modes to network_service;
    drop policy if exists member_work_modes_network_service on platform.member_work_modes;
    create policy member_work_modes_network_service on platform.member_work_modes
      for all to network_service using (true) with check (true);

    grant select, insert, update, delete on network.entity_tags to network_service;
    drop policy if exists entity_tags_service_app on network.entity_tags;
    create policy entity_tags_service_app on network.entity_tags
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());

    grant select, insert, update, delete on network.peon_gig_drafts to network_service;
    drop policy if exists peon_gig_drafts_service_app on network.peon_gig_drafts;
    create policy peon_gig_drafts_service_app on network.peon_gig_drafts
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());

    grant select, insert, update, delete on network.peon_gig_outcomes to network_service;
    drop policy if exists peon_gig_outcomes_service_app on network.peon_gig_outcomes;
    create policy peon_gig_outcomes_service_app on network.peon_gig_outcomes
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory') then
    grant usage on schema platform to network_observatory;
    grant select on platform.member_work_modes to network_observatory;
    drop policy if exists member_work_modes_observatory_ntwrk on platform.member_work_modes;
    create policy member_work_modes_observatory_ntwrk on platform.member_work_modes
      for select to network_observatory
      using (exists (select 1 from network.members m where m.person_id = platform.member_work_modes.person_id and m.app_id = 'ntwrk'));

    grant select on network.entity_tags to network_observatory;
    drop policy if exists entity_tags_observatory_ntwrk on network.entity_tags;
    create policy entity_tags_observatory_ntwrk on network.entity_tags
      for select to network_observatory
      using (app_id = 'ntwrk' and privacy_scope <> 'agent_private');
  end if;

  for app_row in select id from platform.apps order by id loop
    obs_role := 'network_observatory_' || app_row.id;
    if exists (select 1 from pg_roles where rolname = obs_role) then
      if app_row.id in ('peon', 'ntwrk') then
        execute format('grant usage on schema platform to %I', obs_role);
        execute format('grant select on platform.member_work_modes to %I', obs_role);
        execute format('drop policy if exists %I on platform.member_work_modes', 'member_work_modes_obs_' || app_row.id);
        execute format(
          'create policy %I on platform.member_work_modes for select to %I using (exists (select 1 from network.members m where m.person_id = platform.member_work_modes.person_id and m.app_id = %L))',
          'member_work_modes_obs_' || app_row.id,
          obs_role,
          app_row.id
        );
      else
        execute format('revoke select on platform.member_work_modes from %I', obs_role);
        execute format('drop policy if exists %I on platform.member_work_modes', 'member_work_modes_obs_' || app_row.id);
      end if;

      execute format('grant select on network.entity_tags to %I', obs_role);
      execute format('drop policy if exists %I on network.entity_tags', 'entity_tags_obs_' || app_row.id);
      execute format(
        'create policy %I on network.entity_tags for select to %I using (app_id = %L and privacy_scope <> ''agent_private'')',
        'entity_tags_obs_' || app_row.id,
        obs_role,
        app_row.id
      );
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_peon') then
    grant select on network.peon_gig_outcomes to network_observatory_peon;
    drop policy if exists peon_gig_outcomes_obs_peon on network.peon_gig_outcomes;
    create policy peon_gig_outcomes_obs_peon on network.peon_gig_outcomes
      for select to network_observatory_peon
      using (app_id = 'peon');
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_cross_app') then
    grant usage on schema platform to network_observatory_cross_app;
    grant select on platform.member_work_modes to network_observatory_cross_app;
    drop policy if exists member_work_modes_observatory_cross_app on platform.member_work_modes;
    create policy member_work_modes_observatory_cross_app on platform.member_work_modes
      for select to network_observatory_cross_app using (true);

    grant select on network.entity_tags to network_observatory_cross_app;
    drop policy if exists entity_tags_observatory_cross_app on network.entity_tags;
    create policy entity_tags_observatory_cross_app on network.entity_tags
      for select to network_observatory_cross_app
      using (privacy_scope <> 'agent_private');

    grant select on network.peon_gig_outcomes to network_observatory_cross_app;
    drop policy if exists peon_gig_outcomes_observatory_cross_app on network.peon_gig_outcomes;
    create policy peon_gig_outcomes_observatory_cross_app on network.peon_gig_outcomes
      for select to network_observatory_cross_app using (true);
  end if;
end $$;

create or replace function network.erase_entity_tags_and_gigs() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    delete from network.entity_tags where app_id = old.app_id and member_id = old.member_id;
    delete from network.peon_gig_drafts where app_id = old.app_id and member_id = old.member_id;
    delete from network.peon_gig_outcomes
      where app_id = old.app_id and (poster_id = old.member_id or worker_id = old.member_id) and scam_flagged = false;
    return old;
  elsif new.state = 'removed' then
    delete from network.entity_tags where app_id = old.app_id and member_id = old.member_id;
    delete from network.peon_gig_drafts where app_id = old.app_id and member_id = old.member_id;
    delete from network.peon_gig_outcomes
      where app_id = old.app_id and (poster_id = old.member_id or worker_id = old.member_id) and scam_flagged = false;
  end if;
  return new;
end $$;

revoke all on function network.erase_entity_tags_and_gigs() from public;
drop trigger if exists erase_entity_tags_and_gigs on platform.memberships;
create trigger erase_entity_tags_and_gigs
  after update of state or delete on platform.memberships
  for each row execute function network.erase_entity_tags_and_gigs();

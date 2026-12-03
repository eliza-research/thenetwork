-- 0118: local exchange items on ntwrk and opportunity exchange item links.

create table if not exists network.exchange_items (
  id                           uuid primary key,
  ref                          text not null unique check (ref ~ '^EX-[A-P]{12}$'),
  app_id                       text not null default network.current_app_id() check (app_id = 'ntwrk') references platform.apps (id),
  member_id                    text not null,
  side                         text not null check (side in ('offering', 'seeking')),
  category                     text not null check (category in ('housing', 'items', 'services', 'rentals', 'community_adult')),
  sub_category                 text not null,
  mode                         text not null check (mode in ('free', 'swap', 'paid_in_person', 'split_cost', 'iso')),
  title                        text not null,
  summary                      text not null,
  city                         text not null,
  neighborhood                 text,
  price_cents                  int check (price_cents is null or price_cents >= 0),
  tags                         text[] not null default '{}',
  shared_roommate_gender_pref  text,
  status                       text not null check (status in ('draft', 'active', 'paused', 'matched', 'fulfilled', 'closed', 'expired', 'removed_safety')),
  renewal_count                smallint not null default 0 check (renewal_count between 0 and 2),
  expires_at                   timestamptz not null,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now(),
  constraint exchange_items_free_swap_zero_price
    check ((mode not in ('free', 'swap')) or (price_cents is null or price_cents = 0)),
  constraint exchange_items_gender_pref_shared_only
    check (shared_roommate_gender_pref is null or sub_category in ('housing_room_shared', 'housing_roommate_search')),
  foreign key (app_id, member_id) references network.members (app_id, id) on delete cascade
);

create index if not exists idx_exchange_items_active
  on network.exchange_items (app_id, city, category, side, status)
  where status = 'active';
create index if not exists idx_exchange_items_member
  on network.exchange_items (app_id, member_id);
create index if not exists idx_exchange_items_tags
  on network.exchange_items using gin (tags);

revoke all on network.exchange_items from public;
alter table network.exchange_items enable row level security;
alter table network.exchange_items force row level security;

alter table network.opportunities
  add column if not exists exchange_item_ids uuid[] not null default '{}';

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, update, delete on network.exchange_items to network_service;
    drop policy if exists exchange_items_service_app on network.exchange_items;
    create policy exchange_items_service_app on network.exchange_items
      for all to network_service
      using (app_id = network.current_app_id())
      with check (app_id = network.current_app_id());
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory') then
    grant select on network.exchange_items to network_observatory;
    drop policy if exists exchange_items_observatory_ntwrk on network.exchange_items;
    create policy exchange_items_observatory_ntwrk on network.exchange_items
      for select to network_observatory
      using (app_id = 'ntwrk');
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_ntwrk') then
    grant select on network.exchange_items to network_observatory_ntwrk;
    drop policy if exists exchange_items_obs_ntwrk on network.exchange_items;
    create policy exchange_items_obs_ntwrk on network.exchange_items
      for select to network_observatory_ntwrk
      using (app_id = 'ntwrk');
  end if;

  if exists (select 1 from pg_roles where rolname = 'network_observatory_cross_app') then
    grant select on network.exchange_items to network_observatory_cross_app;
    drop policy if exists exchange_items_observatory_cross_app on network.exchange_items;
    create policy exchange_items_observatory_cross_app on network.exchange_items
      for select to network_observatory_cross_app using (true);
  end if;
end $$;

create or replace function network.erase_exchange_items() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    delete from network.exchange_items where app_id = old.app_id and member_id = old.member_id;
    return old;
  elsif new.state = 'removed' then
    delete from network.exchange_items where app_id = old.app_id and member_id = old.member_id;
  end if;
  return new;
end $$;

revoke all on function network.erase_exchange_items() from public;
drop trigger if exists erase_exchange_items on platform.memberships;
create trigger erase_exchange_items
  after update of state or delete on platform.memberships
  for each row execute function network.erase_exchange_items();

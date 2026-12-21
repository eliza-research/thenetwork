-- Allow monthly gatherings for any configured app and city (preserving ntwrk/nyc defaults
-- and all window, capacity, status, revision, and RLS safety invariants).
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'network.monthly_gatherings'::regclass
      and contype = 'c'
      and (
        pg_get_constraintdef(oid) ~* '\mapp_id\M\s*=\s*''ntwrk'''
        or pg_get_constraintdef(oid) ~* '\mcity\M\s*=\s*''nyc'''
        or pg_get_constraintdef(oid) ~* 'America/New_York'
      )
  loop
    execute format('alter table network.monthly_gatherings drop constraint if exists %I', c.conname);
  end loop;

  alter table network.monthly_gatherings
    add constraint monthly_gatherings_app_id_check
    check (app_id in ('ntwrk', 'friendship', 'love', 'career'));

  alter table network.monthly_gatherings
    add constraint monthly_gatherings_city_check
    check (city ~ '^[a-z][a-z0-9_-]{1,31}$');

  for c in
    select conname
    from pg_constraint
    where conrelid = 'network.monthly_gathering_invitation_reviews'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ~* '\mapp_id\M\s*=\s*''ntwrk'''
  loop
    execute format('alter table network.monthly_gathering_invitation_reviews drop constraint if exists %I', c.conname);
  end loop;

  alter table network.monthly_gathering_invitation_reviews
    add constraint monthly_gathering_invitation_reviews_app_id_check
    check (app_id in ('ntwrk', 'friendship', 'love', 'career'));

  for c in
    select conname
    from pg_constraint
    where conrelid = 'network.monthly_gathering_grouping_reviews'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ~* '\mapp_id\M\s*=\s*''ntwrk'''
  loop
    execute format('alter table network.monthly_gathering_grouping_reviews drop constraint if exists %I', c.conname);
  end loop;

  alter table network.monthly_gathering_grouping_reviews
    add constraint monthly_gathering_grouping_reviews_app_id_check
    check (app_id in ('ntwrk', 'friendship', 'love', 'career'));
end $$;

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

  -- Restore a timezone-aware month/window CHECK constraint so every launch city enforces
  -- its exact local month boundaries and any future city falls within the valid Earth TZ envelope.
  alter table network.monthly_gatherings
    drop constraint if exists monthly_gatherings_month_window_check;

  alter table network.monthly_gatherings
    add constraint monthly_gatherings_month_window_check
    check (
      case city
        when 'nyc' then
          month = to_char(starts_at at time zone 'America/New_York', 'YYYY-MM')
          and month = to_char((ends_at - interval '1 millisecond') at time zone 'America/New_York', 'YYYY-MM')
        when 'miami' then
          month = to_char(starts_at at time zone 'America/New_York', 'YYYY-MM')
          and month = to_char((ends_at - interval '1 millisecond') at time zone 'America/New_York', 'YYYY-MM')
        when 'chicago' then
          month = to_char(starts_at at time zone 'America/Chicago', 'YYYY-MM')
          and month = to_char((ends_at - interval '1 millisecond') at time zone 'America/Chicago', 'YYYY-MM')
        when 'sf' then
          month = to_char(starts_at at time zone 'America/Los_Angeles', 'YYYY-MM')
          and month = to_char((ends_at - interval '1 millisecond') at time zone 'America/Los_Angeles', 'YYYY-MM')
        when 'la' then
          month = to_char(starts_at at time zone 'America/Los_Angeles', 'YYYY-MM')
          and month = to_char((ends_at - interval '1 millisecond') at time zone 'America/Los_Angeles', 'YYYY-MM')
        else
          starts_at >= ((to_date(month || '-01', 'YYYY-MM-DD')::timestamp at time zone 'UTC') - interval '14 hours')
          and (ends_at - interval '1 millisecond') < (((to_date(month || '-01', 'YYYY-MM-DD') + interval '1 month')::timestamp at time zone 'UTC') + interval '14 hours')
      end
    );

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

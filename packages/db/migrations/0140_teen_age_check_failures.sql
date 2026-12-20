create index if not exists facets_failed_staff_age on network.facets (app_id, member_id)
  where source = 'staff' and status = 'confirmed' and 'verify:age:fail' = any(tags);

create table platform.age_check_carryovers (
  person_id uuid not null references platform.people(id) on delete cascade,
  app_id text not null references platform.apps(id),
  primary key (person_id, app_id)
);
revoke all on platform.age_check_carryovers from public;
grant select, insert, delete on platform.age_check_carryovers to network_service;
grant select (person_id), delete on platform.age_check_carryovers to platform_service;
alter table platform.age_check_carryovers enable row level security;
alter table platform.age_check_carryovers force row level security;
create policy age_check_origin on platform.age_check_carryovers to network_service
  using (app_id = current_setting('app.app_id', true))
  with check (app_id = current_setting('app.app_id', true));
create policy age_check_erasure on platform.age_check_carryovers to platform_service
  using (exists (
    select 1 from platform.people p where p.id = age_check_carryovers.person_id and p.deleted_at is not null
  ));

create view platform.teen_age_failures with (security_barrier=true) as
  with failed as (
    select f.app_id, f.member_id, origin.person_id
    from network.facets f
    join network.members origin on origin.app_id = f.app_id and origin.id = f.member_id
    where f.source = 'staff' and f.status = 'confirmed' and 'verify:age:fail' = any(f.tags)
  )
  select app_id, member_id from failed where app_id in ('ntwrk', 'friendship')
  union
  select target.app_id, target.id from (
    select person_id from failed
    union all
    select person_id from platform.age_check_carryovers
  ) restricted
  join network.members target on target.person_id = restricted.person_id
  where target.app_id in ('ntwrk', 'friendship');
revoke all on platform.teen_age_failures from public;

create view platform.teen_age_failures_for_app with (security_barrier=true) as
  select app_id, member_id from platform.teen_age_failures
  where app_id = current_setting('app.app_id', true) or current_setting('is_superuser') = 'on';
revoke all on platform.teen_age_failures_for_app from public;
grant select on platform.teen_age_failures_for_app to network_service;

do $$
declare
  projection text;
  definition text;
  is_service boolean;
  as_of text;
begin
  foreach projection in array array['matching_ages', 'matching_ages_friendship', 'matching_ages_ntwrk'] loop
    is_service := projection = 'matching_ages';
    as_of := case when is_service then
      'coalesce(nullif(current_setting(''app.age_as_of'', true), '''')::timestamptz, transaction_timestamp())'
      else 'transaction_timestamp()' end;
    definition := rtrim(pg_get_viewdef(format('platform.%I', projection)::regclass), ';');
    execute format('create or replace view platform.%I with (%s=true) as
      select ages.*, exists(select 1 from platform.%I failed
        where failed.app_id = ages.app_id and failed.member_id = ages.member_id) as age_check_failed,
        exists(select 1 from network.facets checked
          where checked.app_id = ages.app_id and checked.member_id = ages.member_id
            and checked.id = ages.member_id || '':verify:age''
            and checked.source = ''staff'' and checked.status = ''confirmed'' and checked.provenance = ''vouched''
            and ''verify:age:pass'' = any(checked.tags)
            and checked.valid_from <= %s and (checked.valid_to is null or checked.valid_to >= %s)) as age_check_passed
      from (%s) ages', projection,
      case when is_service then 'security_invoker' else 'security_barrier' end,
      case when is_service then 'teen_age_failures_for_app' else 'teen_age_failures' end,
      as_of, as_of, definition);
  end loop;
end $$;

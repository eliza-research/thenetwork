-- 0145: extend cross-app age_check_failed / age_check_passed projection to all apps (including love and career).

create or replace view platform.teen_age_failures with (security_barrier=true) as
  with failed as (
    select f.app_id, f.member_id, origin.person_id
    from network.facets f
    join network.members origin on origin.app_id = f.app_id and origin.id = f.member_id
    where f.source = 'staff' and f.status = 'confirmed' and 'verify:age:fail' = any(f.tags)
  )
  select app_id, member_id from failed
  union
  select target.app_id, target.id from (
    select person_id from failed
    union all
    select person_id from platform.age_check_carryovers
  ) restricted
  join network.members target on target.person_id = restricted.person_id;

do $$
declare
  projection text;
  definition text;
begin
  foreach projection in array array['matching_ages_love', 'matching_ages_career'] loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'platform' and table_name = projection and column_name = 'age_check_failed'
    ) then
      continue;
    end if;
    definition := rtrim(pg_get_viewdef(format('platform.%I', projection)::regclass), ';');
    execute format('create or replace view platform.%I with (security_barrier=true) as
      select ages.*, exists(select 1 from platform.teen_age_failures failed
        where failed.app_id = ages.app_id and failed.member_id = ages.member_id) as age_check_failed,
        exists(select 1 from network.facets checked
          where checked.app_id = ages.app_id and checked.member_id = ages.member_id
            and checked.id = ages.member_id || '':verify:age''
            and checked.source = ''staff'' and checked.status = ''confirmed'' and checked.provenance = ''vouched''
            and ''verify:age:pass'' = any(checked.tags)
            and checked.valid_from <= transaction_timestamp()
            and (checked.valid_to is null or checked.valid_to >= transaction_timestamp())) as age_check_passed
      from (%s) ages', projection, definition);
  end loop;
end $$;

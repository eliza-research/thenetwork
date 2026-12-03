alter table platform.teen_pair_avoid add column origin_opportunity_id text;

create or replace view platform.teen_pair_avoid_members with (security_invoker=true) as
  select f.app_id, f.id as from_id, t.id as to_id, x.at, x.origin_opportunity_id
  from platform.teen_pair_avoid x
  join platform.people pa on pa.phone_hash = x.phone_hash_a
  join platform.people pb on pb.phone_hash = x.phone_hash_b
  join network.members f on f.person_id = pa.id
  join network.members t on t.person_id = pb.id and t.app_id = f.app_id;

grant update (origin_opportunity_id) on platform.teen_pair_avoid to platform_service;

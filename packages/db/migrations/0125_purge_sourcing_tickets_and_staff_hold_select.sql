-- 0124:
-- 1. Update platform.purge_bound_external_prospects to delete matching external_sourcing_tickets
--    (by prospect_id or prospect_dedupe_hash) BEFORE deleting platform.external_prospects, so
--    ON DELETE SET NULL on prospect_id never orphans sourcing tickets on erasure/STOP/underage.
-- 2. Grant platform_service select on (person_id, app_id, released_apps) of
--    platform.staff_safety_holds so Accounts.hasActiveSafetyHoldOrQuarantine ignores global holds
--    already lifted across every app.

create or replace function platform.purge_bound_external_prospects(
  p_phone_hash text,
  p_reason text,
  p_received_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = pg_catalog
set app.current_app = 'slop'
set app.app_id = 'slop'
as $$
declare
  v_prospect_ids text[];
  v_dedupe_hashes text[];
begin
  if not coalesce(
    (p_reason = 'stopped' and p_received_at is not null)
    or (p_reason in ('deletion_requested', 'underage') and p_received_at is null), false
  ) then
    raise exception 'Invalid bound prospect purge' using errcode = '22023';
  end if;
  if p_phone_hash is null or p_phone_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('network:external-prospect-retention', 0));

  select
    coalesce(array_agg(id), '{}'::text[]),
    coalesce(array_agg(distinct dedupe_hash), '{}'::text[])
  into v_prospect_ids, v_dedupe_hashes
  from platform.external_prospects
  where phone_hash = p_phone_hash
    and (p_received_at is null or created_at <= p_received_at);

  if cardinality(v_prospect_ids) > 0 or cardinality(v_dedupe_hashes) > 0 then
    delete from platform.external_sourcing_tickets
    where (cardinality(v_prospect_ids) > 0 and prospect_id = any(v_prospect_ids))
       or (cardinality(v_dedupe_hashes) > 0 and prospect_dedupe_hash = any(v_dedupe_hashes));
  end if;

  with removed as (
    delete from platform.external_prospects
    where phone_hash = p_phone_hash
      and (p_received_at is null or created_at <= p_received_at)
    returning city, dedupe_hash
  )
  insert into platform.external_prospect_suppressions as kept
    (city, dedupe_hash, phone_hash, reason, suppress_until, permanent)
  select distinct on (dedupe_hash) city, dedupe_hash, p_phone_hash, p_reason, null, true
  from removed
  order by dedupe_hash, city
  on conflict (dedupe_hash) do update set
    phone_hash = excluded.phone_hash,
    reason = case when kept.permanent then kept.reason else excluded.reason end,
    permanent = true,
    suppress_until = null;
end;
$$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select (person_id, app_id, released_apps) on platform.staff_safety_holds to platform_service;
  end if;
end $$;

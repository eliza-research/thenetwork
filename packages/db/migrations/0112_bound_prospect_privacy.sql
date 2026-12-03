create function platform.purge_bound_external_prospects(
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
begin
  if not coalesce(
    (p_reason = 'stopped' and p_received_at is not null)
    or (p_reason = 'deletion_requested' and p_received_at is null), false
  ) then
    raise exception 'Invalid bound prospect purge' using errcode = '22023';
  end if;
  if p_phone_hash is null or p_phone_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('network:external-prospect-retention', 0));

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

revoke all on function platform.purge_bound_external_prospects(text, text, timestamptz) from public;
grant execute on function platform.purge_bound_external_prospects(text, text, timestamptz) to platform_service;

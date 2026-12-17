-- Run after 0134_concept_ids, including on databases that applied the
-- pre-merge 0134_retire_marketing. Recheck any pending opt-outs and refresh
-- the session constraint and suppression function with canonical app IDs.
do $$
begin
  if to_regclass('marketing.pending_platform_stops') is not null then
    if row_security_active('marketing.pending_platform_stops') then
      raise exception 'The migration role must be able to see all pending opt-outs';
    end if;
    with pending as (
      delete from marketing.pending_platform_stops
      returning phone_hash, reason, requested_at
    )
    insert into platform.suppression (phone_hash, reason, at)
    select phone_hash, reason, requested_at from pending
    on conflict (phone_hash) do nothing;
  end if;
end $$;

alter table corp.video_sessions drop constraint if exists video_sessions_app_id_check;
-- Keep the original owners of prior sessions, including those restored from repository snapshots.
alter table corp.video_sessions add constraint video_sessions_app_id_check
  check (app_id in ('ntwrk', 'love', 'career', 'friendship', 'shared', 'marketing'));

-- A retired queue's opt-outs must also prevent external prospect outreach.
create or replace function platform.is_suppressed_phone_hash(p_hash text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, platform
set app.current_app = 'love'
set app.app_id = 'love'
as $$
begin
  if p_hash is null or btrim(p_hash) = '' then
    return false;
  end if;

  if exists (select 1 from platform.suppression where phone_hash = p_hash)
     or exists (
       select 1 from platform.external_prospect_suppressions
       where phone_hash = p_hash and (permanent or suppress_until > now())
     ) then
    return true;
  end if;

  -- Historical contact records can carry additional opt-outs and bans.
  if to_regclass('marketing.humans') is not null and exists (
    select 1 from information_schema.columns
    where table_schema = 'marketing' and table_name = 'humans' and column_name = 'phone_hash'
  ) then
    if exists (select 1 from marketing.humans where phone_hash = p_hash and (stopped or banned)) then
      return true;
    end if;
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'marketing' and table_name = 'humans' and column_name = 'platform_phone_hash'
    ) then
      return exists (
        select 1 from marketing.humans where platform_phone_hash = p_hash and (stopped or banned)
      );
    end if;
  end if;
  return false;
end;
$$;

revoke all on function platform.is_suppressed_phone_hash(text) from public;
grant execute on function platform.is_suppressed_phone_hash(text) to platform_service, network_service;

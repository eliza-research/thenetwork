-- 0143: replace function-header `SET app.current_app` / `SET app.app_id` on
-- platform.is_suppressed_phone_hash and platform.purge_bound_external_prospects
-- with exception-safe body-scoped pg_catalog.set_config(...) save/restore.
-- PostgreSQL 15+ blocks custom-GUC function headers for non-superuser migration
-- owners (such as Neon's neondb_owner), while body-scoped set_config preserves
-- identical love-only RLS access and restores caller app scope on return and error.

create or replace function platform.is_suppressed_phone_hash(p_hash text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, platform
as $$
declare
  v_prev_current_app text := pg_catalog.current_setting('app.current_app', true);
  v_prev_app_id text := pg_catalog.current_setting('app.app_id', true);
  v_res boolean := false;
begin
  perform pg_catalog.set_config('app.current_app', 'love', true);
  perform pg_catalog.set_config('app.app_id', 'love', true);
  begin
    if p_hash is null or btrim(p_hash) = '' then
      v_res := false;
    elsif exists (select 1 from platform.suppression where phone_hash = p_hash)
       or exists (
         select 1 from platform.external_prospect_suppressions
         where phone_hash = p_hash and (permanent or suppress_until > now())
       ) then
      v_res := true;
    elsif to_regclass('marketing.humans') is not null and exists (
      select 1 from information_schema.columns
      where table_schema = 'marketing' and table_name = 'humans' and column_name = 'phone_hash'
    ) then
      if exists (select 1 from marketing.humans where phone_hash = p_hash and (stopped or banned)) then
        v_res := true;
      elsif exists (
        select 1 from information_schema.columns
        where table_schema = 'marketing' and table_name = 'humans' and column_name = 'platform_phone_hash'
      ) then
        v_res := exists (
          select 1 from marketing.humans where platform_phone_hash = p_hash and (stopped or banned)
        );
      end if;
    end if;
  exception when others then
    perform pg_catalog.set_config('app.current_app', coalesce(v_prev_current_app, ''), true);
    perform pg_catalog.set_config('app.app_id', coalesce(v_prev_app_id, ''), true);
    raise;
  end;
  perform pg_catalog.set_config('app.current_app', coalesce(v_prev_current_app, ''), true);
  perform pg_catalog.set_config('app.app_id', coalesce(v_prev_app_id, ''), true);
  return v_res;
end;
$$;

revoke all on function platform.is_suppressed_phone_hash(text) from public;
grant execute on function platform.is_suppressed_phone_hash(text) to platform_service, network_service;

create or replace function platform.purge_bound_external_prospects(
  p_phone_hash text,
  p_reason text,
  p_received_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_prev_current_app text := pg_catalog.current_setting('app.current_app', true);
  v_prev_app_id text := pg_catalog.current_setting('app.app_id', true);
  v_prospect_ids text[];
  v_dedupe_hashes text[];
begin
  perform pg_catalog.set_config('app.current_app', 'love', true);
  perform pg_catalog.set_config('app.app_id', 'love', true);
  begin
    if not coalesce(
      (p_reason = 'stopped' and p_received_at is not null)
      or (p_reason in ('deletion_requested', 'underage') and p_received_at is null), false
    ) then
      raise exception 'Invalid bound prospect purge' using errcode = '22023';
    end if;
    if p_phone_hash is null or p_phone_hash !~ '^[0-9a-f]{64}$' then
      perform pg_catalog.set_config('app.current_app', coalesce(v_prev_current_app, ''), true);
      perform pg_catalog.set_config('app.app_id', coalesce(v_prev_app_id, ''), true);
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
  exception when others then
    perform pg_catalog.set_config('app.current_app', coalesce(v_prev_current_app, ''), true);
    perform pg_catalog.set_config('app.app_id', coalesce(v_prev_app_id, ''), true);
    raise;
  end;
  perform pg_catalog.set_config('app.current_app', coalesce(v_prev_current_app, ''), true);
  perform pg_catalog.set_config('app.app_id', coalesce(v_prev_app_id, ''), true);
end;
$$;

revoke all on function platform.purge_bound_external_prospects(text, text, timestamptz) from public;
grant execute on function platform.purge_bound_external_prospects(text, text, timestamptz) to platform_service;

-- 0131: Per-MAU cohort attribution, expanded cost kinds, and rolling 30-day per-MAU COGS view (issue #1680).
--  - Extends network.cost_ledger with anonymized cohort_id, tier, and age_band columns (no raw PII).
--  - Expands kind check constraint with video_avatar, meeting_bot, gpu_cluster, channel_rcs, and ts_human_escalation.
--  - Adds network.cost_ledger_rolling_30d_per_mau (security_invoker = true so FORCE RLS on network.cost_ledger applies)
--    separating adult vs minor cohorts with the 1.35x minor safety/frontier load multiplier.
-- Runs once (public.__migrations); every step is also safe to run again.

alter table network.cost_ledger
  add column if not exists cohort_id text not null default 'unassigned',
  add column if not exists tier text not null default 'unknown',
  add column if not exists age_band text not null default 'unknown';

do $$
declare
  c record;
begin
  -- Drop any existing check constraint on network.cost_ledger referencing kind, cohort_id, tier, or age_band
  for c in
    select conname
    from pg_constraint
    where conrelid = 'network.cost_ledger'::regclass
      and contype = 'c'
      and (
        pg_get_constraintdef(oid) ~* '\bkind\b'
        or conname in (
          'cost_ledger_kind_check',
          'cost_ledger_cohort_id_check',
          'cost_ledger_tier_check',
          'cost_ledger_age_band_check'
        )
      )
  loop
    execute format('alter table network.cost_ledger drop constraint if exists %I', c.conname);
  end loop;
end $$;

alter table network.cost_ledger
  add constraint cost_ledger_kind_check check (
    kind in (
      'llm',
      'photo_rating',
      'otp_verify',
      'blooio_line',
      'sms_fallback',
      'video_avatar',
      'meeting_bot',
      'gpu_cluster',
      'channel_rcs',
      'ts_human_escalation',
      'other'
    )
  ),
  add constraint cost_ledger_cohort_id_check check (
    length(cohort_id) between 1 and 64
    and cohort_id !~ '@'
    and cohort_id !~ '^\+[0-9]{7,}'
  ),
  add constraint cost_ledger_tier_check check (
    tier in ('free', 'paid', 'vip', 'enterprise', 'unknown')
  ),
  add constraint cost_ledger_age_band_check check (
    age_band in ('adult', 'minor', 'unknown')
  );

create index if not exists cost_ledger_app_cohort_day
  on network.cost_ledger (app_id, age_band, cohort_id, day desc);

create index if not exists cost_ledger_day_kind_age_band
  on network.cost_ledger (day desc, kind, age_band);

create or replace view network.cost_ledger_rolling_30d_per_mau
with (security_invoker = true) as
with distinct_days as (
  select distinct day as as_of_day
  from network.cost_ledger
),
cohort_windows as (
  select
    d.as_of_day,
    c.app_id,
    c.cohort_id,
    c.tier,
    c.age_band,
    sum(c.cost_usd)::numeric(18, 6) as total_cost_30d_usd,
    count(*)::int as event_count_30d,
    greatest(
      1,
      coalesce(
        max(
          case
            when (c.detail->>'activeMau') ~ '^[0-9]+$' then (c.detail->>'activeMau')::int
            else null
          end
        ),
        1
      )
    )::int as active_mau,
    case when c.age_band = 'minor' then 1.35::numeric(6, 2) else 1.00::numeric(6, 2) end as minor_load_multiplier
  from distinct_days d
  join network.cost_ledger c
    on c.day between (d.as_of_day - 29) and d.as_of_day
  group by d.as_of_day, c.app_id, c.cohort_id, c.tier, c.age_band
)
select
  as_of_day,
  app_id,
  cohort_id,
  tier,
  age_band,
  event_count_30d,
  active_mau,
  total_cost_30d_usd,
  minor_load_multiplier,
  round(total_cost_30d_usd / active_mau, 6) as cost_per_mau_30d_usd,
  round((total_cost_30d_usd * minor_load_multiplier) / active_mau, 6) as effective_cost_per_mau_30d_usd
from cohort_windows;

revoke all on network.cost_ledger_rolling_30d_per_mau from public;
do $$
declare
  r text;
begin
  for r in select rolname from pg_roles where rolname like 'network\_observatory%' loop
    execute format('revoke all on network.cost_ledger_rolling_30d_per_mau from %I', r);
  end loop;
end $$;
grant select on network.cost_ledger_rolling_30d_per_mau to network_service;



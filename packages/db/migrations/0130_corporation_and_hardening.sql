-- 0130: Autonomous corporation production tables, durable trajectory DEK tombstones,
-- idempotent RLS GUC fallback fix for 0128 peon_external_referrals, and safe marketing FORCE RLS hardening.

-- ---------------------------------------------------------------- 1. Durable trajectory DEK tombstones
-- Ensures once a person is crypto-shredded via PgTrajectoryKeyRing.shredPerson(),
-- no process or delayed worker can resurrect a fresh key_version=1 DEK.
-- Stores only SHA-256 hash of person_id (zero raw PII or personal UUID retention).
create table if not exists analytics.trajectory_dek_tombstones (
  person_id_hash text primary key check (char_length(person_id_hash) = 64),
  shredded_at    timestamptz not null default now()
);

revoke all on analytics.trajectory_dek_tombstones from public;
alter table analytics.trajectory_dek_tombstones enable row level security;
alter table analytics.trajectory_dek_tombstones force row level security;

do $$
declare
  role_name text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant select, insert, delete on analytics.trajectory_dek_tombstones to network_service;
    drop policy if exists service_all on analytics.trajectory_dek_tombstones;
    create policy service_all on analytics.trajectory_dek_tombstones
      for all to network_service using (true) with check (true);
  end if;

  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant select, insert, delete on analytics.trajectory_dek_tombstones to platform_service;
    revoke truncate on analytics.trajectory_dek_tombstones from platform_service;
    drop policy if exists platform_all on analytics.trajectory_dek_tombstones;
    create policy platform_all on analytics.trajectory_dek_tombstones
      for all to platform_service using (true) with check (true);
  end if;

  foreach role_name in array array[
    'network_observatory',
    'network_observatory_ntwrk',
    'network_observatory_slop',
    'network_observatory_peon',
    'network_observatory_friends',
    'network_observatory_cross_app',
    'network_analytics'
  ] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on analytics.trajectory_dek_tombstones from %I', role_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------- 2. Autonomous corporation schema & tables
create schema if not exists corp;

create table if not exists corp.treasury_ledger (
  id                  text primary key,
  city                text not null default 'global',
  app_id              text not null default 'shared' check (app_id in ('ntwrk', 'slop', 'peon', 'friends', 'shared')),
  entry_type          text not null check (entry_type in (
                        'revenue', 'sponsor_deposit', 'cost_debit', 'compute_payout',
                        'mission_payout', 'reserve_transfer', 'member_distribution', 'refund'
                      )),
  amount_cents        bigint not null,
  balance_after_cents bigint not null check (balance_after_cents >= 0),
  currency            text not null default 'USD' check (currency in ('USD', 'USDC')),
  idempotency_key     text unique,
  reference_id        text,
  metadata            jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now()
);
create index if not exists corp_treasury_ledger_city_created_idx
  on corp.treasury_ledger (city, created_at desc);

create table if not exists corp.ownership_units (
  id              text primary key,
  holder_id       text not null,
  holder_kind     text not null check (holder_kind in ('member', 'contributor', 'treasury', 'foundation')),
  units           bigint not null check (units > 0),
  vested_units    bigint not null default 0 check (vested_units >= 0 and vested_units <= units),
  minor_excluded  boolean not null default true check (minor_excluded = true),
  reason          text not null,
  granted_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists corp_ownership_units_holder_idx
  on corp.ownership_units (holder_kind, holder_id);

create table if not exists corp.member_assembly_votes (
  id              text primary key,
  proposal_id     text not null,
  voter_id        text not null,
  choice          text not null check (choice in ('for', 'against', 'abstain')),
  weight_units    bigint not null default 1 check (weight_units >= 1),
  minor_excluded  boolean not null default true check (minor_excluded = true),
  cast_at         timestamptz not null default now(),
  unique (proposal_id, voter_id)
);
create index if not exists corp_member_assembly_votes_proposal_idx
  on corp.member_assembly_votes (proposal_id, cast_at desc);

create table if not exists corp.sponsorship_deals (
  id                  text primary key,
  sponsor_name        text not null,
  city                text not null,
  app_id              text not null check (app_id in ('ntwrk', 'slop', 'peon', 'friends', 'shared')),
  status              text not null default 'draft' check (status in (
                        'draft', 'under_review', 'approved', 'active', 'paused', 'completed', 'rejected', 'cancelled'
                      )),
  budget_cents        bigint not null check (budget_cents > 0),
  spent_cents         bigint not null default 0 check (spent_cents >= 0 and spent_cents <= budget_cents),
  disclosure_required boolean not null default true check (disclosure_required = true),
  minor_excluded      boolean not null default true check (minor_excluded = true),
  starts_at           timestamptz,
  ends_at             timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists corp_sponsorship_deals_city_status_idx
  on corp.sponsorship_deals (city, status);

create table if not exists corp.demand_offers (
  id              text primary key,
  city            text not null,
  app_id          text not null check (app_id in ('ntwrk', 'slop', 'friends')),
  desire_lane     text not null,
  k_size          integer not null check (k_size >= 25),
  epsilon_scaled  integer not null check (epsilon_scaled > 0 and epsilon_scaled <= 200),
  minor_excluded  boolean not null default true check (minor_excluded = true),
  offer_cents     bigint not null check (offer_cents >= 0),
  status          text not null default 'open' check (status in ('open', 'matched', 'fulfilled', 'expired', 'revoked')),
  top_tags        text[] not null default '{}',
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null
);
create index if not exists corp_demand_offers_city_status_idx
  on corp.demand_offers (city, app_id, status);

create table if not exists corp.compute_batches (
  id                              text primary key,
  contributor_id                  text not null,
  provider_kind                   text not null check (provider_kind in ('byok_ollama_mlx', 'vllm_cluster', 'cloud_gpu', 'self_hosted')),
  model_name                      text not null,
  token_count                     bigint not null check (token_count > 0),
  toploc_digest                   text not null,
  verified                        boolean not null default false,
  payout_cents                    bigint not null default 0 check (payout_cents >= 0),
  minor_safety_routing_prohibited boolean not null default true check (minor_safety_routing_prohibited = true),
  minor_excluded                  boolean not null default true check (minor_excluded = true),
  status                          text not null default 'submitted' check (status in ('submitted', 'verified', 'rejected', 'paid')),
  created_at                      timestamptz not null default now(),
  verified_at                     timestamptz
);
create index if not exists corp_compute_batches_contributor_status_idx
  on corp.compute_batches (contributor_id, status, created_at desc);

create table if not exists corp.missions (
  id                      text primary key,
  title                   text not null,
  city                    text not null,
  status                  text not null default 'draft' check (status in ('draft', 'active', 'paused', 'completed', 'revoked')),
  tier1_payout_cents      integer not null default 0 check (tier1_payout_cents = 0),
  d7_vest_payout_cents    integer not null default 0 check (d7_vest_payout_cents >= 0),
  d14_vest_payout_cents   integer not null default 0 check (d14_vest_payout_cents >= 0),
  daily_boost_cap_cents   integer not null default 3000 check (daily_boost_cap_cents >= 0),
  ftc_disclosure_required boolean not null default true check (ftc_disclosure_required = true),
  minor_excluded          boolean not null default true check (minor_excluded = true),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create index if not exists corp_missions_city_status_idx
  on corp.missions (city, status);

create table if not exists corp.video_sessions (
  id                  text primary key,
  provider            text not null check (provider in ('simli', 'livekit', 'daily', 'custom')),
  city                text not null,
  app_id              text not null check (app_id in ('ntwrk', 'slop', 'peon', 'friends', 'marketing')),
  status              text not null default 'created' check (status in ('created', 'active', 'ended', 'failed', 'cancelled')),
  duration_seconds    integer not null default 0 check (duration_seconds >= 0),
  cost_cents          integer not null default 0 check (cost_cents >= 0),
  ai_disclosure_shown boolean not null default true check (ai_disclosure_shown = true),
  minor_excluded      boolean not null default true check (minor_excluded = true),
  created_at          timestamptz not null default now(),
  ended_at            timestamptz
);
create index if not exists corp_video_sessions_city_status_idx
  on corp.video_sessions (city, status, created_at desc);

create table if not exists corp.evolution_proposals (
  id                      text primary key,
  title                   text not null,
  proposer_id             text not null,
  proposal_kind           text not null check (proposal_kind in ('parameter', 'policy', 'budget', 'model_routing', 'governance')),
  status                  text not null default 'draft' check (status in ('draft', 'voting', 'approved', 'rejected', 'applied', 'rolled_back')),
  invariant_check_passed  boolean not null default false,
  touches_minor_safety    boolean not null default false check (touches_minor_safety = false),
  minor_excluded          boolean not null default true check (minor_excluded = true),
  spec_ref                text,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create index if not exists corp_evolution_proposals_status_idx
  on corp.evolution_proposals (status, created_at desc);

create table if not exists corp.flywheel_exports (
  id              text primary key,
  city            text not null default 'global',
  app_id          text not null default 'shared' check (app_id in ('ntwrk', 'slop', 'peon', 'friends', 'shared')),
  dataset_kind    text not null check (dataset_kind in ('sft', 'dpo', 'eval', 'ranking')),
  k_size          integer not null check (k_size >= 25),
  epsilon_scaled  integer not null check (epsilon_scaled > 0 and epsilon_scaled <= 200),
  row_count       integer not null check (row_count >= 0),
  pii_scrubbed    boolean not null default true check (pii_scrubbed = true),
  minor_excluded  boolean not null default true check (minor_excluded = true),
  object_key      text not null,
  created_at      timestamptz not null default now()
);
create index if not exists corp_flywheel_exports_kind_created_idx
  on corp.flywheel_exports (dataset_kind, created_at desc);

create table if not exists corp.cost_per_mau_daily (
  day                 date not null,
  app_id              text not null check (app_id in ('ntwrk', 'slop', 'peon', 'friends', 'shared')),
  city                text not null default 'global',
  cost_category       text not null check (cost_category in (
                        'llm', 'review_judge', 'video_avatar', 'compute',
                        'messaging_sms', 'messaging_whatsapp', 'messaging_imessage',
                        'messaging_email', 'messaging_telegram', 'total'
                      )),
  active_mau          integer not null check (active_mau >= 1),
  total_cost_micros   bigint not null default 0 check (total_cost_micros >= 0),
  cost_per_mau_micros bigint not null default 0 check (cost_per_mau_micros >= 0),
  throttle_mode       text not null default 'normal' check (throttle_mode in ('normal', 'conserve', 'critical')),
  updated_at          timestamptz not null default now(),
  primary key (day, app_id, city, cost_category)
);

-- Enable & force RLS on every corp.* table and lock down public privileges.
revoke all on schema corp from public;

do $$
declare
  tbl text;
  corp_tables text[] := array[
    'treasury_ledger',
    'ownership_units',
    'member_assembly_votes',
    'sponsorship_deals',
    'demand_offers',
    'compute_batches',
    'missions',
    'video_sessions',
    'evolution_proposals',
    'flywheel_exports',
    'cost_per_mau_daily'
  ];
begin
  if exists (select 1 from pg_roles where rolname = 'network_service') then
    grant usage on schema corp to network_service;
  end if;
  if exists (select 1 from pg_roles where rolname = 'platform_service') then
    grant usage on schema corp to platform_service;
  end if;

  foreach tbl in array corp_tables loop
    execute format('revoke all on corp.%I from public', tbl);
    execute format('alter table corp.%I enable row level security', tbl);
    execute format('alter table corp.%I force row level security', tbl);

    if exists (select 1 from pg_roles where rolname = 'network_service') then
      execute format('grant select, insert, update, delete on corp.%I to network_service', tbl);
      execute format('drop policy if exists service_all on corp.%I', tbl);
      execute format('create policy service_all on corp.%I for all to network_service using (true) with check (true)', tbl);
    end if;

    if exists (select 1 from pg_roles where rolname = 'platform_service') then
      execute format('grant select, insert, update, delete on corp.%I to platform_service', tbl);
      execute format('revoke truncate on corp.%I from platform_service', tbl);
      execute format('drop policy if exists platform_all on corp.%I', tbl);
      execute format('create policy platform_all on corp.%I for all to platform_service using (true) with check (true)', tbl);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------- 3. Idempotent RLS GUC fix for 0128 + marketing FORCE RLS hardening
do $$
declare
  tbl text;
begin
  if exists (select 1 from pg_roles where rolname = 'network_service')
    and to_regclass('platform.peon_external_referrals') is not null then
    drop policy if exists peon_external_referrals_peon_only on platform.peon_external_referrals;
    create policy peon_external_referrals_peon_only on platform.peon_external_referrals
      for all to network_service
      using (
        app_id = 'peon'
        and coalesce(
          nullif(current_setting('app.current_app', true), ''),
          nullif(current_setting('app.app_id', true), '')
        ) = 'peon'
        and coalesce(nullif(current_setting('app.current_app', true), ''), 'peon') = 'peon'
        and coalesce(nullif(current_setting('app.app_id', true), ''), 'peon') = 'peon'
      )
      with check (
        app_id = 'peon'
        and coalesce(
          nullif(current_setting('app.current_app', true), ''),
          nullif(current_setting('app.app_id', true), '')
        ) = 'peon'
        and coalesce(nullif(current_setting('app.current_app', true), ''), 'peon') = 'peon'
        and coalesce(nullif(current_setting('app.app_id', true), ''), 'peon') = 'peon'
      );
  end if;

  if exists (select 1 from pg_namespace where nspname = 'marketing') then
    for tbl in
      select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'marketing' and c.relkind in ('r', 'p')
      order by c.relname
    loop
      execute format('revoke all on marketing.%I from public', tbl);
      execute format('alter table marketing.%I enable row level security', tbl);
      execute format('alter table marketing.%I force row level security', tbl);
      if exists (select 1 from pg_roles where rolname = 'network_service') then
        execute format('drop policy if exists service_all on marketing.%I', tbl);
        execute format('create policy service_all on marketing.%I for all to network_service using (true) with check (true)', tbl);
      end if;
      if exists (select 1 from pg_roles where rolname = 'platform_service') then
        execute format('drop policy if exists platform_all on marketing.%I', tbl);
        execute format('create policy platform_all on marketing.%I for all to platform_service using (true) with check (true)', tbl);
      end if;
    end loop;

    if exists (select 1 from pg_roles where rolname = 'network_prospect_replay_reader')
      and to_regclass('marketing.pending_platform_stops') is not null then
      drop policy if exists replay_reader_select on marketing.pending_platform_stops;
      create policy replay_reader_select on marketing.pending_platform_stops
        for select to network_prospect_replay_reader using (true);
    end if;
  end if;
end $$;
